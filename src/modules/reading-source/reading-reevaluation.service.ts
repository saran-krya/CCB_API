import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { AUDIT_MODULE, READING_RECOVERY_AUDIT_ACTION } from '../../audit/audit.constants';
import { AuditService } from '../../audit/audit.service';
import { todayInBusinessZone } from '../../common/utils/business-date.util';
import { replacedOnOrBefore, unitOnDate } from '../meter/meter-mapping.rules';
import { findBilledReadings } from '../meter/meter-reading-billing';
import { MeterHierarchyResolverService, ResolvedMeterHierarchy } from '../sftp/meter-hierarchy-resolver.service';
import { MeterReading, ReadingAnomalyCode, ReadingApprovalStatus, ReadingValidationStatus } from '../sftp/entities/meter-reading.entity';
import { ReadingCheckContextService } from '../sftp/reading-check-context.service';
import { evaluateReadingChecks, FINDING_WEIGHTS, HistoricReading, ReadingCheckFinding } from '../sftp/reading-checks';
import { assessRisk } from '../sftp/reading-risk';
import { ANOMALY_MESSAGE_MAX_LENGTH, clampText, formatReadingValue } from '../sftp/reading-values.util';
import { AnomalySeverity } from '../sftp/validation.service';
import { MeterReadingFinding } from '../reading-ingestion/entities/meter-reading-finding.entity';
import { ReadingConflict } from '../reading-ingestion/entities/reading-conflict.entity';
import { ReadingSource } from '../reading-ingestion/entities/reading-source.entity';
import { currentMeterKeyStrategy, MeterKeyStrategy } from '../reading-ingestion/mapping/mapping.types';
import { outOfScopeMessage } from '../reading-ingestion/reading-ingestion-core.service';
import { MeterKeyResolverService } from './meter-key-resolver.service';
import { sourceScopeOf } from './reading-source-pipeline.service';

/** The anomaly codes the row-level validation makes (the cell itself is wrong): a re-evaluation never touches them — it can link a reading, it cannot fix its data. */
const ROW_LEVEL_CODES: ReadonlySet<string> = new Set([
  ReadingAnomalyCode.MISSING_METER_ID,
  ReadingAnomalyCode.MISSING_READING_VALUE,
  ReadingAnomalyCode.NON_NUMERIC_READING_VALUE,
  ReadingAnomalyCode.NEGATIVE_READING_VALUE,
  ReadingAnomalyCode.MISSING_READING_DATE,
  ReadingAnomalyCode.MISSING_UNIT,
]);

/** What was asked of a reprocess. */
export interface ReevaluateOptions {
  /** Why (the reprocess reason or "meter event #5 verified"): kept in the audit trail and as the reading's relink note. */
  reason: string;
  actorId?: number | null;
  /** A dry run computes exactly what a real run would do and writes NOTHING (the work is done in a transaction that is rolled back). */
  dryRun?: boolean;
  /** Re-link a reading to a meter / unit it could not be linked to (a reprocess after a mapping or an assignment was corrected). Off for a plain re-check of the findings. */
  relink: boolean;
  /** Refresh the findings and the risk but NEVER approve (a reviewer's corrected reading is approved as a separate, deliberate step). */
  keepPending?: boolean;
  /** The audit verb for a re-check that does not relink (default RECHECK). */
  auditAction?: string;
}

export type ReevaluateAction =
  /** The reading is now linked to a meter and / or unit it was not linked to. */
  | 'relinked'
  /** Linked as before; the findings / risk / approval were recomputed and changed. */
  | 'reevaluated'
  /** Nothing would change. */
  | 'unchanged'
  /** The reading's meter and day already have a reading with the SAME value: this one was set aside as its duplicate (rejected, never deleted). */
  | 'duplicate_set_aside'
  /** The reading's meter and day already have a reading with a DIFFERENT value: the value was quarantined as a conflict for review (the reading is set aside). */
  | 'conflict_quarantined'
  /** Not touched, with the reason (not pending, ambiguous identifier …). */
  | 'skipped';

export interface ReevaluateOutcome {
  readingId: number;
  action: ReevaluateAction;
  message: string;
  before: { subMeterId: number | null; unitId: number | null; anomalyCode: string | null; approvalStatus: string };
  after: { subMeterId: number | null; unitId: number | null; anomalyCode: string | null; approvalStatus: string; riskLevel: string | null };
}

/** Thrown inside the transaction of a dry run to roll it back. */
class DryRunRollback extends Error {
  constructor(readonly outcomes: ReevaluateOutcome[]) {
    super('dry run');
  }
}

interface LockedReading {
  id: number;
  meterId: string;
  readingDate: string;
  readingValue: string | null;
  unit: string | null;
  anomalyCode: ReadingAnomalyCode | null;
  anomalySeverity: AnomalySeverity | null;
  validationStatus: ReadingValidationStatus;
  approvalStatus: ReadingApprovalStatus;
  subMeterId: number | null;
  unitId: number | null;
  propertyId: number | null;
  communityId: number | null;
  sourceId: number | null;
}

const sameValue = (a: string | null, b: string | null): boolean => a !== null && b !== null && Number(a).toFixed(4) === Number(b).toFixed(4);

/**
 * Re-evaluates STORED readings against the world as it is now: the identifier mappings and their validity dates, the meter's assignment history, its verified register events, the
 * bills issued since, the risk limits. It is the one engine behind three things:
 *   - ORPHAN RECOVERY — a reading stored unlinked (no meter, or a meter that measured no unit that day) is linked once the mapping or the assignment was corrected;
 *   - MAPPING CORRECTION — after a replaced meter's new device was mapped, its readings are linked from the replacement date;
 *   - EVENT VERIFICATION — a verified reset / roll-over no longer leaves the reading after it flagged "counter went backwards".
 *
 * What it will and will not do:
 *   - only PENDING readings are touched. An approved reading is accepted data (and may be billed), a rejected one is a reviewer's decision: neither is ever rewritten here;
 *   - the raw payload is never touched, and every change is audited with the reading's state before and after;
 *   - it never creates a second reading: when the meter and day it would link the reading to already have one, the reading is set aside as a duplicate (same value) or its value
 *     is quarantined as a conflict (different value) — decision D8, never an overwrite;
 *   - it never guesses: an identifier that matches more than one CCB meter is left alone;
 *   - it is idempotent — a second run finds nothing to change — and safe to run concurrently (the rows are locked in id order and each UPDATE only matches a still-pending row).
 */
@Injectable()
export class ReadingReevaluationService {
  private readonly logger = new Logger(ReadingReevaluationService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly keys: MeterKeyResolverService,
    private readonly hierarchy: MeterHierarchyResolverService,
    private readonly checks: ReadingCheckContextService,
    private readonly audit: AuditService,
    @InjectRepository(ReadingSource) private readonly sources: Repository<ReadingSource>,
  ) {}

  /** Re-evaluates the readings in ONE transaction of its own (chunks of at most `CHUNK` ids), or only reports what it would do (`dryRun`). */
  async reevaluate(readingIds: number[], options: ReevaluateOptions): Promise<ReevaluateOutcome[]> {
    const ids = [...new Set(readingIds)].sort((a, b) => a - b);
    const outcomes: ReevaluateOutcome[] = [];
    const CHUNK = 200;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      if (options.dryRun) {
        try {
          await this.dataSource.transaction(async (manager) => {
            throw new DryRunRollback(await this.reevaluateInside(manager, chunk, options));
          });
        } catch (err) {
          if (err instanceof DryRunRollback) outcomes.push(...err.outcomes);
          else throw err;
        }
      } else {
        outcomes.push(...(await this.dataSource.transaction((manager) => this.reevaluateInside(manager, chunk, options))));
      }
    }
    return outcomes;
  }

  /** The same work inside the CALLER's transaction (a meter event's verification commits its own change and the re-evaluation it causes together). */
  async reevaluateInside(manager: EntityManager, readingIds: number[], options: ReevaluateOptions): Promise<ReevaluateOutcome[]> {
    const ids = [...new Set(readingIds)].sort((a, b) => a - b);
    if (ids.length === 0) return [];
    const readings = await this.lockReadings(manager, ids);
    const outcomes: ReevaluateOutcome[] = [];

    const [settings, riskSettings] = await Promise.all([this.checks.loadSettings(), this.checks.loadRiskSettings()]);
    const today = todayInBusinessZone();

    // the identifiers of each source, resolved once per source for all of its readings
    const pending = readings.filter((r) => r.approvalStatus === ReadingApprovalStatus.PENDING);
    const bySource = new Map<number | null, LockedReading[]>();
    for (const r of pending) bySource.set(r.sourceId, [...(bySource.get(r.sourceId) ?? []), r]);
    const sourceRows = new Map<number, ReadingSource>();
    const sourceIds = [...bySource.keys()].filter((s): s is number => s !== null);
    if (sourceIds.length > 0) for (const s of await this.sources.find({ where: { id: In(sourceIds) } })) sourceRows.set(s.id, s);

    type Resolved = { code: string | null; ambiguous: boolean };
    const resolved = new Map<number, Resolved>();
    for (const [sourceId, group] of bySource) {
      const source = sourceId === null ? null : (sourceRows.get(sourceId) ?? null);
      // a source saved before the generic business code was removed may still say `business_code`: that is the sub meter code
      const strategy: MeterKeyStrategy = currentMeterKeyStrategy((source?.mapping as { meterKey?: { strategy?: string } } | null)?.meterKey?.strategy) ?? 'sub_meter_code';
      const rawKeys = group.map((r) => r.meterId.trim()).filter(Boolean);
      const resolution = sourceId === null || strategy === 'sub_meter_code' ? null : await this.keys.resolve(strategy, sourceId, rawKeys);
      for (const r of group) {
        const key = r.meterId.trim();
        if (!key) {
          resolved.set(r.id, { code: null, ambiguous: false });
        } else if (!resolution) {
          resolved.set(r.id, { code: key, ambiguous: false });
        } else if (resolution.ambiguous.has(key)) {
          resolved.set(r.id, { code: null, ambiguous: true });
        } else {
          resolved.set(r.id, { code: resolution.codeAt?.(key, r.readingDate) ?? resolution.map.get(key) ?? key, ambiguous: false });
        }
      }
    }

    const codes = [...new Set([...resolved.values()].map((x) => x.code).filter((c): c is string => !!c))];
    const hierarchies = codes.length > 0 ? await this.hierarchy.resolveBatch(codes) : new Map<string, ResolvedMeterHierarchy>();

    // everything the checks need for the meters involved
    const subMeterIds = [...new Set([...hierarchies.values()].map((h) => h.subMeterId))];
    const earliest = pending.map((r) => r.readingDate).sort()[0] ?? today;
    const histories = await this.checks.loadHistories(manager, subMeterIds, earliest);
    const eventsByMeter = await this.checks.loadVerifiedEvents(manager, subMeterIds);

    for (const reading of readings) {
      if (reading.approvalStatus !== ReadingApprovalStatus.PENDING) {
        outcomes.push(this.outcome(reading, reading, 'skipped', reading.approvalStatus === ReadingApprovalStatus.APPROVED ? 'Already approved: accepted readings are never rewritten.' : 'Rejected by a reviewer: that decision is never overridden here.'));
        continue;
      }
      const res = resolved.get(reading.id) ?? { code: null, ambiguous: false };
      if (res.ambiguous) {
        outcomes.push(this.outcome(reading, reading, 'skipped', `The identifier "${reading.meterId}" matches more than one CCB meter — it is never guessed. Map it on purpose first.`));
        continue;
      }

      // ── where the reading would be linked ──────────────────────────────────────────────────────
      const h = options.relink && res.code ? hierarchies.get(res.code) : reading.subMeterId !== null ? [...hierarchies.values()].find((x) => x.subMeterId === reading.subMeterId) : undefined;
      // a reading held UNLINKED for being outside its source's scope stays held until the scope (or the identifier) is corrected: linking it would hand another meter a reading it never had
      if (options.relink && reading.subMeterId === null && h) {
        const heldSource = reading.sourceId !== null ? sourceRows.get(reading.sourceId) : undefined;
        if (heldSource && outOfScopeMessage(sourceScopeOf(heldSource), res.code ?? reading.meterId, h)) {
          outcomes.push(this.outcome(reading, reading, 'skipped', "Still outside the communities and properties of its source: widen the source's scope, or correct the identifier, and reprocess it."));
          continue;
        }
      }
      let next = { subMeterId: reading.subMeterId, unitId: reading.unitId, propertyId: reading.propertyId, communityId: reading.communityId };
      if (options.relink && h) {
        const unitId = unitOnDate(h.assignments ?? [], reading.readingDate, h.unitId);
        next = { subMeterId: h.subMeterId, unitId, propertyId: h.propertyId, communityId: h.communityId };
      }

      // the meter and day must not already hold a reading (never a second reading, never an overwrite)
      if (next.subMeterId !== null && next.subMeterId !== reading.subMeterId) {
        const clash = await this.existingReading(manager, next.subMeterId, reading.readingDate, reading.id);
        if (clash) {
          const handled = await this.setAsideAgainst(manager, reading, clash, next.subMeterId, options);
          outcomes.push(handled);
          continue;
        }
      }

      // ── what the automatic checks say now ──────────────────────────────────────────────────────
      let findings: ReadingCheckFinding[] = [];
      const rowLevel = reading.anomalyCode !== null && ROW_LEVEL_CODES.has(reading.anomalyCode);
      const hOf = next.subMeterId !== null ? [...hierarchies.values()].find((x) => x.subMeterId === next.subMeterId) : undefined;
      if (rowLevel) {
        // the cell itself is wrong: linking cannot fix it, so the data error stays the finding
        findings = reading.anomalyCode ? [{ code: reading.anomalyCode, severity: reading.anomalySeverity ?? AnomalySeverity.HIGH, message: 'The reading itself is malformed (kept from ingestion).', points: FINDING_WEIGHTS[reading.anomalyCode].points, blocking: true }] : [];
      } else {
        const value = reading.readingValue === null ? null : Number(reading.readingValue);
        const billed = next.unitId !== null ? (await findBilledReadings(manager, [{ id: reading.id, unitId: next.unitId, readingDate: reading.readingDate }])).get(reading.id) ?? null : null;
        const source = reading.sourceId !== null ? sourceRows.get(reading.sourceId) : undefined;
        const historyAll: HistoricReading[] = next.subMeterId !== null ? (histories.get(next.subMeterId) ?? []).filter((x) => x.date < reading.readingDate) : [];
        findings = evaluateReadingChecks({
          meterCode: res.code ?? reading.meterId,
          readingDate: reading.readingDate,
          value,
          known: next.subMeterId !== null,
          mapped: next.unitId !== null,
          history: historyAll,
          commissioning: hOf?.commissioning ?? null,
          today,
          settings,
          events: next.subMeterId !== null ? (eventsByMeter.get(next.subMeterId) ?? []).filter((e) => e.eventDate <= reading.readingDate) : [],
          replacedOn: hOf && next.unitId === null ? replacedOnOrBefore(hOf.assignments ?? [], reading.readingDate) : null,
          billed,
          meterUnitOfMeasure: hOf?.unitOfMeasure ?? null,
          readingUnit: reading.unit,
          outOfScope: source && hOf ? outOfScopeMessage(sourceScopeOf(source), res.code ?? reading.meterId, hOf) : null,
        });
      }
      const assessment = assessRisk(findings, riskSettings);
      const finding = findings[0] ?? null;
      const approve = !options.keepPending && assessment.autoApprove;
      const after = {
        subMeterId: next.subMeterId,
        unitId: next.unitId,
        propertyId: next.propertyId,
        communityId: next.communityId,
        anomalyCode: finding?.code ?? null,
        approvalStatus: approve ? ReadingApprovalStatus.APPROVED : ReadingApprovalStatus.PENDING,
        riskLevel: assessment.level as string,
      };

      const linkChanged = after.subMeterId !== reading.subMeterId || after.unitId !== reading.unitId;
      const findingsChanged = (finding?.code ?? null) !== reading.anomalyCode || approve;
      if (!linkChanged && !findingsChanged) {
        outcomes.push(this.outcome(reading, after, 'unchanged', 'Nothing changes: the reading is linked and flagged exactly as the checks judge it now.'));
        continue;
      }

      const note = clampText(
        linkChanged ? `Relinked: ${options.reason}` : `Re-evaluated: ${options.reason}`,
        255,
      );
      {
        // (a dry run runs this same code inside a transaction that is rolled back) the UPDATE only matches a reading that is STILL pending: whoever approved or rejected it meanwhile wins
        const result = await manager.query(
          `UPDATE meter_readings
              SET sub_meter_id = ?, unit_id = ?, property_id = ?, community_id = ?,
                  validation_status = ?, anomaly_code = ?, anomaly_severity = ?, anomaly_message = ?,
                  risk_score = ?, risk_level = ?,
                  approval_status = ?, approved_at = ?, approved_by = ?,
                  relinked_at = IF(?, NOW(6), relinked_at), relink_note = ?
            WHERE id = ? AND approval_status = 'pending'`,
          [
            after.subMeterId, after.unitId, after.propertyId, after.communityId,
            finding ? ReadingValidationStatus.ANOMALY : ReadingValidationStatus.CLEAN,
            finding?.code ?? null, finding?.severity ?? null, finding ? clampText(finding.message, ANOMALY_MESSAGE_MAX_LENGTH) : null,
            assessment.score, assessment.level,
            after.approvalStatus, approve ? new Date() : null, approve ? 'SYSTEM' : null,
            linkChanged ? 1 : 0, note,
            reading.id,
          ],
        );
        if (!result?.affectedRows) {
          outcomes.push(this.outcome(reading, reading, 'skipped', 'Somebody approved or rejected the reading while it was being re-evaluated: left as they decided.'));
          continue;
        }
        await manager.query('DELETE FROM meter_reading_findings WHERE reading_id = ?', [reading.id]);
        if (findings.length > 0) {
          await manager.getRepository(MeterReadingFinding).insert(
            findings.map((f) => ({ reading: { id: reading.id }, code: f.code, severity: f.severity, riskPoints: f.points, blocking: f.blocking, message: clampText(f.message, ANOMALY_MESSAGE_MAX_LENGTH), details: f.details ?? null })) as never,
          );
        }
        await this.audit.record(
          {
            moduleName: AUDIT_MODULE.METER_READING,
            entityId: reading.id,
            action: options.relink ? READING_RECOVERY_AUDIT_ACTION.REPROCESS : (options.auditAction ?? READING_RECOVERY_AUDIT_ACTION.RECHECK),
            oldValue: { subMeterId: reading.subMeterId, unitId: reading.unitId, anomalyCode: reading.anomalyCode, approvalStatus: reading.approvalStatus },
            newValue: { subMeterId: after.subMeterId, unitId: after.unitId, anomalyCode: after.anomalyCode, approvalStatus: after.approvalStatus, riskLevel: after.riskLevel, findings: findings.map((f) => f.code), reason: options.reason },
            performedBy: options.actorId ?? null,
          },
          manager,
        );
      }
      outcomes.push(
        this.outcome(
          reading,
          after,
          linkChanged ? 'relinked' : 'reevaluated',
          linkChanged
            ? `Linked to ${after.subMeterId !== null ? `meter #${after.subMeterId}` : 'no meter'}${after.unitId !== null ? ` and unit #${after.unitId}` : ' (no unit on that day)'}${finding ? `; still flagged ${finding.code}` : approve ? '; no finding left, approved by the system' : '; no finding left, waiting for review'}.`
            : `Findings recomputed: ${finding ? finding.code : 'none'}${approve ? ' — approved by the system' : ''}.`,
        ),
      );
    }
    return outcomes;
  }

  // ───────────────────────────────────────── internals ─────────────────────────────────────────

  private outcome(
    before: LockedReading,
    after: { subMeterId: number | null; unitId: number | null; anomalyCode?: string | null; approvalStatus?: string; riskLevel?: string | null },
    action: ReevaluateAction,
    message: string,
  ): ReevaluateOutcome {
    return {
      readingId: before.id,
      action,
      message,
      before: { subMeterId: before.subMeterId, unitId: before.unitId, anomalyCode: before.anomalyCode, approvalStatus: before.approvalStatus },
      after: {
        subMeterId: after.subMeterId,
        unitId: after.unitId,
        anomalyCode: after.anomalyCode === undefined ? before.anomalyCode : after.anomalyCode,
        approvalStatus: after.approvalStatus ?? before.approvalStatus,
        riskLevel: after.riskLevel ?? null,
      },
    };
  }

  /** The readings, locked FOR UPDATE in id order (so two requests can never lock each other in a cycle), with the link columns. */
  private async lockReadings(manager: EntityManager, ids: number[]): Promise<LockedReading[]> {
    await manager.find(MeterReading, { where: { id: In(ids) }, order: { id: 'ASC' }, lock: { mode: 'pessimistic_write' }, select: { id: true } });
    const rows: Array<Record<string, unknown>> = await manager.query(
      `SELECT id, meter_id AS meterId, DATE_FORMAT(reading_date, '%Y-%m-%d') AS readingDate, reading_value AS readingValue, unit,
              anomaly_code AS anomalyCode, anomaly_severity AS anomalySeverity, validation_status AS validationStatus, approval_status AS approvalStatus,
              sub_meter_id AS subMeterId, unit_id AS unitId, property_id AS propertyId, community_id AS communityId, source_id AS sourceId
         FROM meter_readings WHERE id IN (${ids.map(() => '?').join(',')}) AND deleted_at IS NULL ORDER BY id`,
      ids,
    );
    const n = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
    return rows.map((r) => ({
      id: Number(r.id),
      meterId: String(r.meterId ?? ''),
      readingDate: String(r.readingDate),
      readingValue: r.readingValue === null || r.readingValue === undefined ? null : String(r.readingValue),
      unit: (r.unit as string | null) ?? null,
      anomalyCode: (r.anomalyCode as ReadingAnomalyCode | null) ?? null,
      anomalySeverity: (r.anomalySeverity as AnomalySeverity | null) ?? null,
      validationStatus: r.validationStatus as ReadingValidationStatus,
      approvalStatus: r.approvalStatus as ReadingApprovalStatus,
      subMeterId: n(r.subMeterId),
      unitId: n(r.unitId),
      propertyId: n(r.propertyId),
      communityId: n(r.communityId),
      sourceId: n(r.sourceId),
    }));
  }

  /** The reading that already holds this meter and day (soft-deleted ones count: they still occupy the unique key). */
  private async existingReading(manager: EntityManager, subMeterId: number, date: string, exceptId: number): Promise<{ id: number; readingValue: string | null; deleted: boolean } | null> {
    const rows: Array<{ id: number; readingValue: string | null; deletedAt: Date | null }> = await manager.query(
      'SELECT id, reading_value AS readingValue, deleted_at AS deletedAt FROM meter_readings WHERE sub_meter_id = ? AND reading_date = ? AND id <> ? LIMIT 1',
      [subMeterId, date, exceptId],
    );
    const r = rows[0];
    return r ? { id: Number(r.id), readingValue: r.readingValue === null ? null : String(r.readingValue), deleted: r.deletedAt !== null } : null;
  }

  /** Linking would create a second reading for a meter and day: set this one aside as a duplicate, or quarantine its different value as a conflict — never overwrite. */
  private async setAsideAgainst(
    manager: EntityManager,
    reading: LockedReading,
    clash: { id: number; readingValue: string | null; deleted: boolean },
    subMeterId: number,
    options: ReevaluateOptions,
  ): Promise<ReevaluateOutcome> {
    const identical = sameValue(reading.readingValue, clash.readingValue) || clash.deleted;
    const note = identical ? `Duplicate of reading #${clash.id}: ${options.reason}` : `Conflicts with reading #${clash.id}: its value is quarantined as a conflict — ${options.reason}`;
    const action: ReevaluateAction = identical ? 'duplicate_set_aside' : 'conflict_quarantined';
    const afterView = { subMeterId: reading.subMeterId, unitId: reading.unitId, anomalyCode: reading.anomalyCode, approvalStatus: ReadingApprovalStatus.REJECTED as string, riskLevel: null };

    if (!identical && reading.readingValue !== null && !Number.isNaN(Number(reading.readingValue))) {
      await manager
        .getRepository(ReadingConflict)
        .createQueryBuilder()
        .insert()
        .into(ReadingConflict)
        .values({
          subMeter: { id: subMeterId },
          meterCode: clampText(reading.meterId, 100),
          readingDate: reading.readingDate,
          existingReading: { id: clash.id },
          existingValue: clash.readingValue,
          incomingValue: formatReadingValue(Number(reading.readingValue)),
          incomingUnit: reading.unit,
          incomingRowRef: null,
          source: reading.sourceId ? { id: reading.sourceId } : null,
          rawPayload: null,
          sourceFileId: null,
        } as never)
        .orIgnore()
        .execute();
    }
    const result = await manager.query(
      `UPDATE meter_readings SET approval_status = 'rejected', approved_at = NULL, approved_by = NULL, review_note = ?, reviewed_at = NOW(6), reviewed_by_id = ?
        WHERE id = ? AND approval_status = 'pending'`,
      [clampText(note, 500), options.actorId ?? null, reading.id],
    );
    if (!result?.affectedRows) return this.outcome(reading, reading, 'skipped', 'Somebody approved or rejected the reading while it was being re-evaluated: left as they decided.');
    await this.audit.record(
      {
        moduleName: AUDIT_MODULE.METER_READING,
        entityId: reading.id,
        action: identical ? READING_RECOVERY_AUDIT_ACTION.REPROCESS_DUPLICATE : READING_RECOVERY_AUDIT_ACTION.REPROCESS_CONFLICT,
        oldValue: { subMeterId: reading.subMeterId, unitId: reading.unitId, anomalyCode: reading.anomalyCode, approvalStatus: reading.approvalStatus },
        newValue: { approvalStatus: 'rejected', existingReadingId: clash.id, linkedToSubMeterId: subMeterId, reason: options.reason },
        performedBy: options.actorId ?? null,
      },
      manager,
    );
    return this.outcome(reading, afterView, action, note);
  }
}

