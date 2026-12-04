import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { AUDIT_MODULE, READING_SOURCE_AUDIT_ACTION } from '../../audit/audit.constants';
import { AuditService } from '../../audit/audit.service';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { MeterMasterResolutionService } from '../meter-master-import/meter-master-resolution.service';
import { ReadingGapService } from '../reading-source/reading-gap.service';
import { ReadingRecoveryService } from '../reading-source/reading-recovery.service';
import { RolePermissionsService } from '../role-permissions/role-permissions.service';
import { User } from '../user/entities/user.entity';
import { UserRoleService } from '../user-role/user-role.service';
import { ExceptionQueryDto } from './dto/integration-monitoring.dto';
import { ExceptionCategory, ExceptionStatus, IntegrationException } from './entities/integration-exception.entity';
import { EXCEPTION_FEEDS, ExceptionFeed, feedOf } from './integration-exception.feeds';
import { EXCEPTION_GUIDE, EXCEPTION_STALE_AFTER_MS, EXCEPTION_SYNC_LIMIT, MONITOR_MESSAGE } from './integration-monitoring.constants';
import { likeContainsPattern } from '../../common/utils/search-text.util';

export interface ExceptionFeedResult {
  /** How many records of the category needed attention at this pass. */
  seen: number;
  /** Exceptions closed because their record no longer needs attention. */
  closed: number;
  /** More records wait than one pass feeds into the queue: the oldest appear as the newer ones are cleared. */
  truncated: boolean;
  /** Set when the underlying table could not be read (the category is skipped; nothing is closed on partial knowledge). */
  error?: string;
}

export interface ExceptionSyncResult {
  at: Date;
  categories: Partial<Record<ExceptionCategory, ExceptionFeedResult>>;
}

const ACTIVE: ExceptionStatus[] = [ExceptionStatus.OPEN, ExceptionStatus.IN_PROGRESS];
const UPSERT_CHUNK = 200;

/** What each category can be asked to do besides assigning, dismissing and reopening — every one is carried out by the service that owns the record, with that service's own permission. */
const CATEGORY_ACTIONS: Readonly<Record<ExceptionCategory, readonly string[]>> = {
  [ExceptionCategory.MAPPING_ERROR]: ['retry'],
  [ExceptionCategory.ORPHAN_READING]: ['retry'],
  [ExceptionCategory.VALIDATION_FAILURE]: ['retry'],
  [ExceptionCategory.DUPLICATE_CONFLICT]: [],
  [ExceptionCategory.MISSING_READING]: ['waive'],
  [ExceptionCategory.FAILED_BATCH]: ['retry'],
  [ExceptionCategory.REPLACEMENT_MAPPING]: [],
  [ExceptionCategory.POST_BILLING_READING]: [],
  [ExceptionCategory.METER_EVENT]: [],
  // RETIRED (2026-11-30): a synchronization no longer assigns meters, so no exception of this kind is raised and an old one closes on the next refresh (see its feed). Assigning a meter is Meter Lifecycle.
  [ExceptionCategory.METER_ASSIGNMENT]: [],
};

const isMissingTable = (error: unknown): boolean => {
  const e = error as { code?: string; errno?: number } | undefined;
  return e?.code === 'ER_NO_SUCH_TABLE' || e?.errno === 1146;
};

const clip = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/**
 * The UNIFIED EXCEPTION QUEUE of the meter integration: one work list for everything that needs a person — unmapped provider meters, unlinked readings, flagged readings, conflicts, missing days,
 * failed batches, replacements waiting for a new identifier, late readings in billed periods, and proposed meter events.
 *
 * The queue holds the WORKFLOW only (who has it, whether somebody is on it, how many times a retry was tried, why it was dismissed). It is REBUILT from the underlying tables (integration-exception.feeds.ts):
 * a record that needs attention gets an exception; an exception whose record no longer needs attention is closed as `auto_closed`; one whose record needs attention again is re-opened. The queue therefore can
 * never disagree with the data, and nothing here resolves anything on its own: an ambiguous mapping stays in the queue until a person decides it through the owning screen.
 *
 * Doing the work goes THROUGH the owning service — a batch is run again by the recovery service, a reading is reprocessed by the re-evaluation engine — and needs that service's own permission on top of
 * INTEGRATION_MONITOR_MANAGE. Every action is audited.
 */
@Injectable()
export class IntegrationExceptionService {
  private readonly logger = new Logger(IntegrationExceptionService.name);
  private lastSync: ExceptionSyncResult | null = null;
  private syncing: Promise<ExceptionSyncResult> | null = null;
  /** Categories whose table does not exist on this database yet (a migration not applied): reported once, then skipped quietly. */
  private readonly missingTables = new Set<ExceptionCategory>();

  constructor(
    @InjectRepository(IntegrationException) private readonly exceptions: Repository<IntegrationException>,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly audit: AuditService,
    private readonly rolePermissions: RolePermissionsService,
    private readonly userRoles: UserRoleService,
    private readonly recovery: ReadingRecoveryService,
    private readonly gaps: ReadingGapService,
    private readonly resolution: MeterMasterResolutionService,
  ) {}

  // ───────────────────────────────────────── keeping the queue in step with the data ────────────

  /** Refreshes every category. One refresh at a time per process: a second caller gets the one in flight. */
  syncAll(): Promise<ExceptionSyncResult> {
    if (!this.syncing) {
      this.syncing = this.runSync(EXCEPTION_FEEDS).finally(() => {
        this.syncing = null;
      });
    }
    return this.syncing;
  }

  /** Refreshes one category (after something was done to it) — cheaper than everything. */
  async syncCategory(category: ExceptionCategory): Promise<ExceptionFeedResult> {
    return this.syncFeed(feedOf(category));
  }

  private async runSync(feeds: readonly ExceptionFeed[]): Promise<ExceptionSyncResult> {
    const result: ExceptionSyncResult = { at: new Date(), categories: {} };
    for (const feed of feeds) result.categories[feed.category] = await this.syncFeed(feed);
    this.lastSync = result;
    return result;
  }

  private async syncFeed(feed: ExceptionFeed): Promise<ExceptionFeedResult> {
    if (this.missingTables.has(feed.category)) return { seen: 0, closed: 0, truncated: false, error: 'table missing' };
    const now = new Date();
    try {
      const rows: Array<Record<string, unknown>> = await this.dataSource.query(`SELECT x.id AS refId, ${feed.columns} ${feed.from} ORDER BY x.id DESC LIMIT ${EXCEPTION_SYNC_LIMIT + 1}`);
      const truncated = rows.length > EXCEPTION_SYNC_LIMIT;
      const batch = truncated ? rows.slice(0, EXCEPTION_SYNC_LIMIT) : rows;
      for (let i = 0; i < batch.length; i += UPSERT_CHUNK) await this.upsert(feed, batch.slice(i, i + UPSERT_CHUNK), now);
      const closed = await this.closeResolved(feed, now);
      return { seen: batch.length, closed, truncated };
    } catch (error) {
      if (isMissingTable(error)) {
        this.missingTables.add(feed.category);
        this.logger.warn(`The ${feed.category} exceptions are skipped: their table does not exist on this database yet (apply the pending migrations).`);
        return { seen: 0, closed: 0, truncated: false, error: 'table missing' };
      }
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Exception feed ${feed.category} could not be read: ${message}`);
      return { seen: 0, closed: 0, truncated: false, error: clip(message, 200) };
    }
  }

  /** One statement per chunk: the unique key (category, ref) makes it idempotent and safe when two refreshes run at once. A person's dismissal is never undone here; a RESOLVED exception whose record needs attention again is re-opened. */
  private async upsert(feed: ExceptionFeed, rows: ReadonlyArray<Record<string, unknown>>, now: Date): Promise<void> {
    if (rows.length === 0) return;
    const placeholders = rows.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)").join(', ');
    const values: unknown[] = [];
    for (const row of rows) {
      const severity = ['critical', 'high', 'medium', 'low'].includes(String(row.severity)) ? String(row.severity) : 'medium';
      values.push(
        feed.category,
        feed.refType,
        Number(row.refId),
        severity,
        clip(String(row.title ?? ''), 200),
        row.detail === null || row.detail === undefined ? null : clip(String(row.detail), 1000),
        row.sourceId === null || row.sourceId === undefined ? null : Number(row.sourceId),
        row.subMeterId === null || row.subMeterId === undefined ? null : Number(row.subMeterId),
        row.unitId === null || row.unitId === undefined ? null : Number(row.unitId),
        row.propertyId === null || row.propertyId === undefined ? null : Number(row.propertyId),
        row.eventDate === null || row.eventDate === undefined ? null : String(row.eventDate).slice(0, 10),
        now,
        now,
      );
    }
    const t = 'integration_exceptions';
    await this.dataSource.query(
      `INSERT INTO ${t} (category, ref_type, ref_id, severity, title, detail, source_id, sub_meter_id, unit_id, property_id, event_date, status, detected_at, last_seen_at)
       VALUES ${placeholders} AS n
       ON DUPLICATE KEY UPDATE
         severity = n.severity, title = n.title, detail = n.detail, source_id = n.source_id, sub_meter_id = n.sub_meter_id, unit_id = n.unit_id, property_id = n.property_id, event_date = n.event_date,
         last_seen_at = n.last_seen_at,
         resolution = IF(${t}.status = 'resolved', NULL, ${t}.resolution),
         resolution_note = IF(${t}.status = 'resolved', NULL, ${t}.resolution_note),
         resolved_at = IF(${t}.status = 'resolved', NULL, ${t}.resolved_at),
         resolved_by_id = IF(${t}.status = 'resolved', NULL, ${t}.resolved_by_id),
         detected_at = IF(${t}.status = 'resolved', n.detected_at, ${t}.detected_at),
         status = IF(${t}.status = 'resolved', 'open', ${t}.status)`,
      values,
    );
  }

  /** Closes the open exceptions of a category whose record no longer needs attention — judged by the SAME condition that feeds the category. */
  private async closeResolved(feed: ExceptionFeed, now: Date): Promise<number> {
    const result = await this.dataSource.query(
      `UPDATE integration_exceptions ie
          SET ie.status = 'resolved', ie.resolution = 'auto_closed', ie.resolved_at = ?, ie.resolved_by_id = NULL, ie.resolution_note = 'The record no longer needs attention.'
        WHERE ie.category = ? AND ie.status IN ('open', 'in_progress')
          AND NOT EXISTS (SELECT 1 ${feed.from} AND x.id = ie.ref_id)`,
      [now, feed.category],
    );
    return Number(result?.affectedRows ?? 0);
  }

  /** Refreshes the queue when it is read and the last refresh is old (the sweep refreshes it too). Never fails a read because of a refresh problem. */
  private async refreshIfStale(): Promise<void> {
    if (this.lastSync && Date.now() - this.lastSync.at.getTime() < EXCEPTION_STALE_AFTER_MS) return;
    try {
      await this.syncAll();
    } catch (error) {
      this.logger.warn(`Exception queue refresh failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // ───────────────────────────────────────── reading ────────────────────────────────────────────

  async list(query: ExceptionQueryDto, user?: AuthenticatedUser) {
    await this.refreshIfStale();
    const qb = this.exceptions.createQueryBuilder('e');
    this.applyFilters(qb, query, user);
    const total = await qb.getCount();
    const page = Math.max(1, query.page);
    const rows = await qb
      .orderBy("FIELD(e.status, 'open', 'in_progress', 'resolved', 'dismissed')", 'ASC')
      .addOrderBy("FIELD(e.severity, 'critical', 'high', 'medium', 'low')", 'ASC')
      .addOrderBy('e.detectedAt', 'DESC')
      .addOrderBy('e.id', 'DESC')
      .skip((page - 1) * query.limit)
      .take(query.limit)
      .getMany();
    return { items: await this.decorate(rows), total, page, limit: query.limit, truncatedCategories: this.truncatedCategories() };
  }

  private applyFilters(qb: ReturnType<Repository<IntegrationException>['createQueryBuilder']>, query: ExceptionQueryDto, user?: AuthenticatedUser): void {
    const status = query.status ?? 'active';
    if (status === 'active') qb.where('e.status IN (:...statuses)', { statuses: ACTIVE });
    else if (status === 'all') qb.where('1 = 1');
    else qb.where('e.status = :status', { status });
    if (query.category) qb.andWhere('e.category = :category', { category: query.category });
    if (query.severity) qb.andWhere('e.severity = :severity', { severity: query.severity });
    if (query.sourceId) qb.andWhere('e.sourceId = :sourceId', { sourceId: query.sourceId });
    if (query.assignee === 'unassigned') qb.andWhere('e.assignedToId IS NULL');
    else if (query.assignee === 'me') qb.andWhere('e.assignedToId = :me', { me: user?.sub ?? -1 });
    else if (query.assignee) qb.andWhere('e.assignedToId = :assignee', { assignee: Number(query.assignee) });
    if (query.search) qb.andWhere('(e.title LIKE :search OR e.detail LIKE :search)', { search: likeContainsPattern(query.search) });
    if (query.from) qb.andWhere('e.eventDate >= :from', { from: query.from });
    if (query.to) qb.andWhere('e.eventDate <= :to', { to: query.to });
  }

  async get(id: number) {
    const exception = await this.load(id);
    const [view] = await this.decorate([exception]);
    return view;
  }

  /** The numbers of the dashboard and the badge. */
  async summary(user?: AuthenticatedUser) {
    await this.refreshIfStale();
    const active = ACTIVE;
    const [byCategory, bySeverity, byStatus, unassigned, mine, resolvedWeek] = await Promise.all([
      this.exceptions.createQueryBuilder('e').select('e.category', 'category').addSelect('COUNT(*)', 'n').where('e.status IN (:...active)', { active }).groupBy('e.category').getRawMany<{ category: string; n: string }>(),
      this.exceptions.createQueryBuilder('e').select('e.severity', 'severity').addSelect('COUNT(*)', 'n').where('e.status IN (:...active)', { active }).groupBy('e.severity').getRawMany<{ severity: string; n: string }>(),
      this.exceptions.createQueryBuilder('e').select('e.status', 'status').addSelect('COUNT(*)', 'n').groupBy('e.status').getRawMany<{ status: string; n: string }>(),
      this.exceptions.createQueryBuilder('e').where('e.status IN (:...active)', { active }).andWhere('e.assignedToId IS NULL').getCount(),
      user ? this.exceptions.createQueryBuilder('e').where('e.status IN (:...active)', { active }).andWhere('e.assignedToId = :me', { me: user.sub }).getCount() : Promise.resolve(0),
      this.exceptions.createQueryBuilder('e').where("e.status = 'resolved'").andWhere('e.resolvedAt >= :since', { since: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) }).getCount(),
    ]);
    const num = (rows: Array<{ n: string }>) => rows.reduce((sum, r) => sum + Number(r.n), 0);
    return {
      active: num(byCategory),
      unassigned,
      assignedToMe: mine,
      resolvedLast7Days: resolvedWeek,
      byCategory: Object.fromEntries(byCategory.map((r) => [r.category, Number(r.n)])),
      bySeverity: Object.fromEntries(bySeverity.map((r) => [r.severity, Number(r.n)])),
      byStatus: Object.fromEntries(byStatus.map((r) => [r.status, Number(r.n)])),
      refreshedAt: this.lastSync?.at ?? null,
      truncatedCategories: this.truncatedCategories(),
    };
  }

  private truncatedCategories(): ExceptionCategory[] {
    if (!this.lastSync) return [];
    return (Object.entries(this.lastSync.categories) as Array<[ExceptionCategory, ExceptionFeedResult]>).filter(([, r]) => r.truncated).map(([category]) => category);
  }

  /** Adds what a person needs next to each row: the assignee's name, where to go and which actions are available. */
  private async decorate(rows: readonly IntegrationException[]) {
    const assigneeIds = [...new Set(rows.map((r) => r.assignedToId).filter((id): id is number => id !== null))];
    const people = assigneeIds.length > 0 ? await this.users.find({ where: { id: In(assigneeIds) }, select: ['id', 'firstName', 'lastName'] }) : [];
    const names = new Map(people.map((p) => [p.id, `${p.firstName ?? ''} ${p.lastName ?? ''}`.trim() || `User ${p.id}`]));
    return rows.map((row) => {
      const guide = EXCEPTION_GUIDE[row.category];
      const feed = EXCEPTION_FEEDS.find((f) => f.category === row.category);
      const open = ACTIVE.includes(row.status);
      const actions: string[] = open ? ['assign', 'dismiss', ...CATEGORY_ACTIONS[row.category]] : ['reopen'];
      return {
        ...row,
        sourceKind: feed?.sourceKind ?? null,
        assignedToName: row.assignedToId === null ? null : (names.get(row.assignedToId) ?? `User ${row.assignedToId}`),
        suggestedAction: guide.action,
        route: guide.route,
        actions,
      };
    });
  }

  // ───────────────────────────────────────── working an exception ───────────────────────────────

  async assign(id: number, assigneeId: number | null, note: string | undefined, actor: AuthenticatedUser): Promise<IntegrationException> {
    const exception = await this.load(id);
    this.assertActive(exception);
    if (assigneeId !== null) {
      const person = await this.users.findOne({ where: { id: assigneeId, active: true }, select: ['id'] });
      if (!person) throw new BadRequestException('That user does not exist or is not active.');
      const roleIds = await this.userRoles.getRoleIds(assigneeId);
      if (roleIds.length === 0 || !(await this.rolePermissions.rolesHaveAnyAction(roleIds, [ACTION_CODES.INTEGRATION_MONITOR_VIEW], assigneeId))) {
        throw new BadRequestException('That user cannot open the integration monitor, so the exception cannot be assigned to them.');
      }
    }
    const before = { assignedToId: exception.assignedToId, status: exception.status };
    exception.assignedToId = assigneeId;
    exception.assignedAt = assigneeId === null ? null : new Date();
    exception.status = assigneeId === null ? ExceptionStatus.OPEN : ExceptionStatus.IN_PROGRESS;
    const saved = await this.exceptions.save(exception);
    await this.audit.record({
      moduleName: AUDIT_MODULE.READING_SOURCE,
      entityId: saved.id,
      action: READING_SOURCE_AUDIT_ACTION.EXCEPTION_ASSIGN,
      oldValue: before,
      newValue: { category: saved.category, assignedToId: saved.assignedToId, status: saved.status, note: note?.trim() || null },
      performedBy: actor.sub,
    });
    return saved;
  }

  /**
   * "This is a known and accepted situation" — closes the exception with the reason, WITHOUT touching the underlying record (a dismissed unlinked reading stays unbilled; a dismissed conflict stays undecided).
   * A missing reading is the exception: the day is waived through the gap service, so billing readiness stops asking for it too; a provider's meter statement is dismissed through the review itself.
   * A dismissed exception is not re-opened by the refresh — only a person reopens it.
   */
  async dismiss(id: number, reason: string, actor: AuthenticatedUser): Promise<IntegrationException> {
    const text = (reason ?? '').trim();
    if (text.length < 10) throw new BadRequestException(MONITOR_MESSAGE.REASON_TOO_SHORT);
    const exception = await this.load(id);
    this.assertActive(exception);
    if (exception.category === ExceptionCategory.MISSING_READING) {
      await this.assertMay(actor, [ACTION_CODES.INTEGRATION_MONITOR_MANAGE]);
      await this.gaps.waive([exception.refId], text, actor.sub);
    }
    const before = { status: exception.status };
    exception.status = ExceptionStatus.DISMISSED;
    exception.resolution = 'dismissed';
    exception.resolutionNote = clip(text, 500);
    exception.resolvedAt = new Date();
    exception.resolvedById = actor.sub;
    const saved = await this.exceptions.save(exception);
    await this.audit.record({
      moduleName: AUDIT_MODULE.READING_SOURCE,
      entityId: saved.id,
      action: READING_SOURCE_AUDIT_ACTION.EXCEPTION_DISMISS,
      oldValue: before,
      newValue: { category: saved.category, refType: saved.refType, refId: saved.refId, reason: saved.resolutionNote },
      performedBy: actor.sub,
    });
    return saved;
  }

  async reopen(id: number, note: string | undefined, actor: AuthenticatedUser): Promise<IntegrationException> {
    const exception = await this.load(id);
    if (ACTIVE.includes(exception.status)) throw new ConflictException(MONITOR_MESSAGE.EXCEPTION_NOT_CLOSED);
    const before = { status: exception.status, resolution: exception.resolution };
    exception.status = ExceptionStatus.OPEN;
    exception.resolution = null;
    exception.resolutionNote = null;
    exception.resolvedAt = null;
    exception.resolvedById = null;
    exception.assignedToId = null;
    exception.assignedAt = null;
    const saved = await this.exceptions.save(exception);
    await this.audit.record({
      moduleName: AUDIT_MODULE.READING_SOURCE,
      entityId: saved.id,
      action: READING_SOURCE_AUDIT_ACTION.EXCEPTION_REOPEN,
      oldValue: before,
      newValue: { category: saved.category, note: note?.trim() || null },
      performedBy: actor.sub,
    });
    // the refresh closes it again at once when its record does not need attention any more
    await this.syncCategory(saved.category);
    return this.load(id);
  }

  /**
   * Runs the work again through the service that owns the record: a failed batch is run again, an unlinked or flagged reading is re-evaluated (`dryRun` previews it and writes nothing), a provider meter is
   * matched again. Needs that service's own permission. The outcome is recorded on the exception.
   */
  async retry(id: number, reason: string, dryRun: boolean, actor: AuthenticatedUser): Promise<{ exception: IntegrationException; outcome: unknown }> {
    const text = (reason ?? '').trim();
    if (text.length < 5) throw new BadRequestException(MONITOR_MESSAGE.NOTE_TOO_SHORT);
    const exception = await this.load(id);
    this.assertActive(exception);
    let outcome: unknown;
    switch (exception.category) {
      case ExceptionCategory.FAILED_BATCH:
        if (dryRun) throw new BadRequestException('A batch cannot be previewed: it is run again or it is not.');
        await this.assertMay(actor, [ACTION_CODES.READING_SOURCE_TRIGGER]);
        outcome = await this.recovery.retryBatch(exception.refId, text, actor.sub);
        break;
      case ExceptionCategory.ORPHAN_READING:
      case ExceptionCategory.VALIDATION_FAILURE:
        await this.assertMay(actor, [ACTION_CODES.METER_READING_REPROCESS]);
        outcome = await this.recovery.reprocess({ readingIds: [exception.refId], reason: text.length >= 10 ? text : undefined, dryRun }, actor.sub);
        break;
      case ExceptionCategory.MAPPING_ERROR:
        if (dryRun) throw new BadRequestException('Matching cannot be previewed.');
        await this.assertMay(actor, [ACTION_CODES.READING_SOURCE_METER_RESOLVE]);
        outcome = await this.resolution.rematch({ recordIds: [exception.refId] }, actor.sub);
        break;
      default:
        throw new BadRequestException(`There is nothing to run again for this kind of exception. ${EXCEPTION_GUIDE[exception.category].action}.`);
    }
    if (dryRun) return { exception, outcome };
    return { exception: await this.recordAttempt(exception, outcome, text, actor), outcome };
  }

  /** The record's own state decides whether the exception is over: refresh the category, then keep the outcome of this attempt on the row. */
  private async recordAttempt(exception: IntegrationException, outcome: unknown, reason: string, actor: AuthenticatedUser): Promise<IntegrationException> {
    await this.syncCategory(exception.category);
    const fresh = await this.load(exception.id);
    fresh.retryCount += 1;
    fresh.lastRetryAt = new Date();
    fresh.lastRetryOutcome = clip(this.describeOutcome(outcome), 255);
    if (fresh.status === ExceptionStatus.RESOLVED && fresh.resolution === 'auto_closed') fresh.resolution = 'reprocessed';
    const saved = await this.exceptions.save(fresh);
    await this.audit.record({
      moduleName: AUDIT_MODULE.READING_SOURCE,
      entityId: saved.id,
      action: READING_SOURCE_AUDIT_ACTION.EXCEPTION_RETRY,
      newValue: { category: saved.category, refType: saved.refType, refId: saved.refId, how: 'retried', reason, outcome: saved.lastRetryOutcome, status: saved.status },
      performedBy: actor.sub,
    });
    return saved;
  }

  private describeOutcome(outcome: unknown): string {
    if (outcome === null || outcome === undefined) return 'done';
    if (typeof outcome === 'string') return outcome;
    try {
      const o = outcome as Record<string, unknown>;
      const summary = o.summary as Record<string, unknown> | undefined;
      if (summary) return `examined ${summary.examined}, relinked ${summary.relinked}, re-evaluated ${summary.reevaluated}, duplicates set aside ${summary.duplicatesSetAside}, conflicts ${summary.conflictsQuarantined}`;
      if (typeof o.kind === 'string') return `${o.kind}${o.message ? `: ${String(o.message)}` : ''}`;
      if (typeof o.outcome === 'string') return o.outcome;
      return JSON.stringify(outcome);
    } catch {
      return 'done';
    }
  }

  // ───────────────────────────────────────── helpers ────────────────────────────────────────────

  async load(id: number): Promise<IntegrationException> {
    const exception = await this.exceptions.findOne({ where: { id } });
    if (!exception) throw new NotFoundException(MONITOR_MESSAGE.EXCEPTION_NOT_FOUND);
    return exception;
  }

  private assertActive(exception: IntegrationException): void {
    if (!ACTIVE.includes(exception.status)) throw new ConflictException(MONITOR_MESSAGE.EXCEPTION_CLOSED);
  }

  /** The permission of the service that does the work, resolved live from the caller's roles and own policies — the same question the permission guard asks. */
  private async assertMay(user: AuthenticatedUser | undefined, codes: string[]): Promise<void> {
    const roleIds = user ? (user.roleIds ?? [user.roleId]) : [];
    if (!user || roleIds.length === 0 || !(await this.rolePermissions.rolesHaveAnyAction(roleIds, codes, user.sub))) {
      throw new ForbiddenException('You do not have the permission this action needs.');
    }
  }
}
