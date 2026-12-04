import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { AUDIT_MODULE, READING_SOURCE_AUDIT_ACTION } from '../../audit/audit.constants';
import { AuditService } from '../../audit/audit.service';
import { isDuplicateKeyError } from '../../common/utils/db-error.util';
import { AlertQueryDto } from './dto/integration-monitoring.dto';
import { IntegrationAlert, IntegrationAlertOrigin, IntegrationAlertSeverity, IntegrationAlertStatus, IntegrationAlertType } from './entities/integration-alert.entity';
import { alertDedupeKey, MONITOR_MESSAGE, SEVERITY_RANK, SWEEP_ALERT_TYPES } from './integration-monitoring.constants';
import { likeContainsPattern } from '../../common/utils/search-text.util';

export interface RaiseAlertInput {
  type: IntegrationAlertType;
  origin: IntegrationAlertOrigin;
  /** The reading source or integration source it is about; null for a system-wide alert. */
  sourceId: number | null;
  severity: IntegrationAlertSeverity;
  title: string;
  message: string;
  /** Names and numbers only — never a credential, a URL with a secret or a payload. */
  details?: Record<string, unknown>;
}

export interface RaiseOutcome {
  alert: IntegrationAlert;
  /** A new row was opened (the first time, or again after a resolution). */
  created: boolean;
  /** The condition got worse (a higher severity); an acknowledged alert is re-opened. */
  escalated: boolean;
}

const ORIGIN_KEY: Record<IntegrationAlertOrigin, 'reading' | 'integration' | 'system'> = {
  [IntegrationAlertOrigin.READING_SOURCE]: 'reading',
  [IntegrationAlertOrigin.INTEGRATION_SOURCE]: 'integration',
  [IntegrationAlertOrigin.SYSTEM]: 'system',
};

const clip = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/**
 * The alerts of the meter integration: raise (idempotently, by dedupe key), refresh, escalate, auto-resolve when the condition clears, acknowledge and resolve by a person.
 *
 * One LIVE alert per condition is a DATABASE guarantee (`UNIQUE (dedupe_key, open_marker)`; the marker is 1 while open or acknowledged and NULL once resolved), so two sweeps — on two
 * API instances, or one racing a manual run — can never open the same alert twice: the loser of the race reads the winner's row and refreshes it.
 */
@Injectable()
export class IntegrationAlertService {
  constructor(
    @InjectRepository(IntegrationAlert) private readonly alerts: Repository<IntegrationAlert>,
    private readonly audit: AuditService,
  ) {}

  dedupeKeyOf(input: Pick<RaiseAlertInput, 'type' | 'origin' | 'sourceId'>): string {
    return alertDedupeKey(input.type, ORIGIN_KEY[input.origin], input.sourceId);
  }

  /** Opens the alert for a condition, or refreshes the one already open for it. Safe to call on every sweep. */
  async raise(input: RaiseAlertInput, now: Date = new Date()): Promise<RaiseOutcome> {
    const key = this.dedupeKeyOf(input);
    const title = clip(input.title, 160);
    const message = clip(input.message, 1000);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const existing = await this.alerts.findOne({ where: { dedupeKey: key, openMarker: 1 } });
      if (existing) return this.refresh(existing, { ...input, title, message }, now);
      try {
        const created = await this.alerts.save(
          this.alerts.create({
            alertType: input.type,
            severity: input.severity,
            origin: input.origin,
            sourceId: input.sourceId,
            dedupeKey: key,
            openMarker: 1,
            title,
            message,
            details: input.details ?? null,
            status: IntegrationAlertStatus.OPEN,
            firstSeenAt: now,
            lastSeenAt: now,
            occurrences: 1,
            notifiedAt: null,
            notifyCount: 0,
            autoResolved: false,
          }),
        );
        return { alert: created, created: true, escalated: false };
      } catch (error) {
        // Another sweep opened it at the same moment (the unique key): read its row and refresh it on the next pass.
        if (!isDuplicateKeyError(error)) throw error;
      }
    }
    throw new ConflictException('The alert could not be opened because it kept changing; the next check will try again.');
  }

  private async refresh(existing: IntegrationAlert, input: RaiseAlertInput, now: Date): Promise<RaiseOutcome> {
    const escalated = SEVERITY_RANK[input.severity] > SEVERITY_RANK[existing.severity];
    const wasAcknowledged = existing.status === IntegrationAlertStatus.ACKNOWLEDGED;
    existing.lastSeenAt = now;
    existing.occurrences += 1;
    existing.severity = input.severity;
    existing.title = input.title;
    existing.message = input.message;
    existing.details = input.details ?? null;
    const reopened = escalated && wasAcknowledged;
    if (reopened) {
      // It got worse after somebody said they were on it: it must be seen again.
      existing.status = IntegrationAlertStatus.OPEN;
      existing.acknowledgedById = null;
      existing.acknowledgedAt = null;
      existing.acknowledgementNote = null;
    }
    const saved = await this.alerts.save(existing);
    if (reopened) {
      await this.audit.record({
        moduleName: AUDIT_MODULE.READING_SOURCE,
        entityId: saved.id,
        action: READING_SOURCE_AUDIT_ACTION.ALERT_REOPEN,
        newValue: { alertType: saved.alertType, severity: saved.severity, reason: 'The condition got worse after the alert was acknowledged.' },
      });
    }
    return { alert: saved, created: false, escalated };
  }

  /** Closes, as cleared, every sweep-owned alert that is still open or acknowledged although its condition no longer holds. Returns how many were closed. */
  async autoResolveCleared(liveKeys: ReadonlySet<string>, now: Date = new Date()): Promise<number> {
    const open = await this.alerts.find({ where: { openMarker: 1, alertType: In([...SWEEP_ALERT_TYPES]) }, select: ['id', 'dedupeKey'] });
    const stale = open.filter((alert) => !liveKeys.has(alert.dedupeKey)).map((alert) => alert.id);
    if (stale.length === 0) return 0;
    const result = await this.alerts
      .createQueryBuilder()
      .update()
      .set({ status: IntegrationAlertStatus.RESOLVED, openMarker: null, resolvedAt: now, autoResolved: true, resolutionNote: 'The condition cleared on its own.' })
      .where('id IN (:...ids)', { ids: stale })
      .andWhere('open_marker = 1')
      .execute();
    return result.affected ?? 0;
  }

  async acknowledge(id: number, note: string | undefined, actorId?: number): Promise<IntegrationAlert> {
    const alert = await this.load(id);
    if (alert.status === IntegrationAlertStatus.RESOLVED) throw new ConflictException(MONITOR_MESSAGE.ALERT_ALREADY_RESOLVED);
    if (alert.status === IntegrationAlertStatus.ACKNOWLEDGED) throw new ConflictException(MONITOR_MESSAGE.ALERT_ALREADY_ACKNOWLEDGED);
    alert.status = IntegrationAlertStatus.ACKNOWLEDGED;
    alert.acknowledgedById = actorId ?? null;
    alert.acknowledgedAt = new Date();
    alert.acknowledgementNote = note?.trim() ? clip(note.trim(), 500) : null;
    const saved = await this.alerts.save(alert);
    await this.audit.record({
      moduleName: AUDIT_MODULE.READING_SOURCE,
      entityId: saved.id,
      action: READING_SOURCE_AUDIT_ACTION.ALERT_ACKNOWLEDGE,
      oldValue: { status: IntegrationAlertStatus.OPEN },
      newValue: { status: saved.status, alertType: saved.alertType, sourceId: saved.sourceId, note: saved.acknowledgementNote },
      performedBy: actorId,
    });
    return saved;
  }

  async resolve(id: number, note: string, actorId?: number): Promise<IntegrationAlert> {
    const text = (note ?? '').trim();
    if (text.length < 5) throw new BadRequestException(MONITOR_MESSAGE.NOTE_TOO_SHORT);
    const alert = await this.load(id);
    if (alert.status === IntegrationAlertStatus.RESOLVED) throw new ConflictException(MONITOR_MESSAGE.ALERT_ALREADY_RESOLVED);
    const before = alert.status;
    alert.status = IntegrationAlertStatus.RESOLVED;
    alert.openMarker = null;
    alert.resolvedById = actorId ?? null;
    alert.resolvedAt = new Date();
    alert.resolutionNote = clip(text, 500);
    alert.autoResolved = false;
    const saved = await this.alerts.save(alert);
    await this.audit.record({
      moduleName: AUDIT_MODULE.READING_SOURCE,
      entityId: saved.id,
      action: READING_SOURCE_AUDIT_ACTION.ALERT_RESOLVE,
      oldValue: { status: before },
      newValue: { status: saved.status, alertType: saved.alertType, sourceId: saved.sourceId, note: saved.resolutionNote },
      performedBy: actorId,
    });
    return saved;
  }

  async load(id: number): Promise<IntegrationAlert> {
    const alert = await this.alerts.findOne({ where: { id } });
    if (!alert) throw new NotFoundException(MONITOR_MESSAGE.ALERT_NOT_FOUND);
    return alert;
  }

  // ───────────────────────────────────────── e-mail bookkeeping ─────────────────────────────────

  /**
   * Claims the right to e-mail an alert: true for exactly ONE caller even when two sweeps race (a single conditional UPDATE decides). `olderThan` makes it a reminder: it only
   * claims an alert whose last e-mail is older than that; without it only an alert never mailed before can be claimed.
   */
  async claimNotification(id: number, now: Date, olderThan?: Date): Promise<boolean> {
    const query = this.alerts
      .createQueryBuilder()
      .update()
      .set({ notifiedAt: now, notifyCount: () => 'notify_count + 1' })
      .where('id = :id', { id })
      .andWhere('open_marker = 1')
      .andWhere("status = 'open'");
    if (olderThan) query.andWhere('(notified_at IS NULL OR notified_at < :olderThan)', { olderThan });
    else query.andWhere('notified_at IS NULL');
    const result = await query.execute();
    return (result.affected ?? 0) === 1;
  }

  /** Claims an e-mail for an alert that just got worse, whatever was mailed before. */
  async claimEscalationNotification(id: number, now: Date): Promise<boolean> {
    const result = await this.alerts
      .createQueryBuilder()
      .update()
      .set({ notifiedAt: now, notifyCount: () => 'notify_count + 1' })
      .where('id = :id', { id })
      .andWhere('open_marker = 1')
      .andWhere("status = 'open'")
      .execute();
    return (result.affected ?? 0) === 1;
  }

  // ───────────────────────────────────────── reading ────────────────────────────────────────────

  async list(query: AlertQueryDto) {
    const qb = this.alerts.createQueryBuilder('a');
    const status = query.status ?? 'active';
    if (status === 'active') qb.where('a.status IN (:...statuses)', { statuses: [IntegrationAlertStatus.OPEN, IntegrationAlertStatus.ACKNOWLEDGED] });
    else if (status !== 'all') qb.where('a.status = :status', { status });
    else qb.where('1 = 1');
    if (query.severity) qb.andWhere('a.severity = :severity', { severity: query.severity });
    if (query.type) qb.andWhere('a.alertType = :type', { type: query.type });
    if (query.sourceId) qb.andWhere('a.sourceId = :sourceId', { sourceId: query.sourceId });
    if (query.search) qb.andWhere('(a.title LIKE :search OR a.message LIKE :search)', { search: likeContainsPattern(query.search) });
    const total = await qb.getCount();
    const page = Math.max(1, query.page);
    const items = await qb
      .orderBy("FIELD(a.status, 'open', 'acknowledged', 'resolved')", 'ASC')
      .addOrderBy("FIELD(a.severity, 'critical', 'high', 'medium', 'low')", 'ASC')
      .addOrderBy('a.lastSeenAt', 'DESC')
      .skip((page - 1) * query.limit)
      .take(query.limit)
      .getMany();
    return { items, total, page, limit: query.limit };
  }

  /** What the badge and the dashboard show: the live alerts by severity and by type, and how many nobody has acknowledged. */
  async summary() {
    const live = await this.alerts.find({
      where: { openMarker: 1 },
      select: ['id', 'alertType', 'severity', 'status', 'firstSeenAt'],
    });
    const bySeverity: Record<string, number> = { critical: 0, high: 0, medium: 0, low: 0 };
    const byType: Record<string, number> = {};
    let unacknowledged = 0;
    let oldest: Date | null = null;
    for (const alert of live) {
      bySeverity[alert.severity] = (bySeverity[alert.severity] ?? 0) + 1;
      byType[alert.alertType] = (byType[alert.alertType] ?? 0) + 1;
      if (alert.status === IntegrationAlertStatus.OPEN) unacknowledged += 1;
      if (!oldest || alert.firstSeenAt < oldest) oldest = alert.firstSeenAt;
    }
    return { active: live.length, unacknowledged, bySeverity, byType, oldestOpenSince: oldest };
  }
}
