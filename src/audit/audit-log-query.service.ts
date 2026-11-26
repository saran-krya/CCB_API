import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, SelectQueryBuilder } from 'typeorm';
import { ERROR_MESSAGES } from '../common/constants/error-messages.constants';
import { SORT_ORDER } from '../common/constants/sort.constants';
import { applyMultiWordSearch, normalizeSearchTerm } from '../common/utils/search-text.util';
import { RbacScopeService } from '../modules/iam/rbac-scope.service';
import { User } from '../modules/user/entities/user.entity';
import { humanizeAuditToken, parseAuditValue } from './audit-log.util';
import { AuditLogExportRow } from './dto/audit-log-response.dto';
import {
  AuditLogActor,
  AuditLogDetail,
  AuditLogFilterOption,
  AuditLogListItem,
  AuditLogListResponse,
} from './dto/audit-log-response.dto';
import { AuditLogQueryDto, AuditLogSortColumn } from './dto/audit-log-query.dto';
import { AuditLog } from './entities/audit-log.entity';
import { AuditScope, auditScopeCondition } from './audit-scope';

/** How long the module/action filter options are reused: they only change when a new kind of event is first written. */
export const AUDIT_FILTER_OPTIONS_TTL_MS = 60_000;

/** Entries a "recent activity" widget may ask for in one call. */
export const MAX_RECENT_AUDIT_ENTRIES = 50;

/** Hard cap on one CSV export (GET /audit-logs/export): protects against pulling an unbounded dataset in one
 *  request or exhausting process memory building the CSV in-process. Past this many MATCHING rows, the export
 *  is silently truncated to the newest `MAX_AUDIT_EXPORT_ROWS` and `truncated: true` is reported back to the
 *  caller (AuditLogController sets `X-Audit-Export-Truncated` so an automated caller can detect it without
 *  parsing the CSV body) — the fix is to narrow the filters (a date range, a module), not to page through it,
 *  since this is a point-in-time investigation export, not a paginated list. */
export const MAX_AUDIT_EXPORT_ROWS = 10_000;

const SORT_EXPRESSIONS: Record<AuditLogSortColumn, string> = {
  createdAt: 'audit.createdAt',
  moduleName: 'audit.moduleName',
  action: 'audit.action',
};

/** The columns the module/action filter dropdowns list the distinct values of. */
const DISTINCT_OPTION_COLUMNS = {
  moduleName: { select: 'DISTINCT audit.moduleName', order: 'audit.moduleName' },
  action: { select: 'DISTINCT audit.action', order: 'audit.action' },
} as const;

const SEARCH_COLUMNS = ['audit.action', 'audit.moduleName', 'actor.firstName', 'actor.lastName', 'actor.email'] as const;

interface RawAuditRow {
  id: number | string;
  createdAt: Date | string;
  moduleName: string;
  action: string;
  entityId: number | string | null;
  performedBy: number | string | null;
  actorType: 'user' | 'system' | null;
  actorFirstName: string | null;
  actorLastName: string | null;
  actorEmail: string | null;
  hasDetails: number | string | boolean;
  oldValue?: string | null;
  newValue?: string | null;
}

interface RawAuditExportRow extends RawAuditRow {
  ipAddress: string | null;
  userAgent: string | null;
}

export interface AuditLogExportResult {
  rows: AuditLogExportRow[];
  /** Matching rows BEFORE the MAX_AUDIT_EXPORT_ROWS cap was applied — lets the caller tell "exactly this many" from "truncated". */
  total: number;
  /** True once `total` exceeds MAX_AUDIT_EXPORT_ROWS: `rows` holds only the newest-sorted MAX_AUDIT_EXPORT_ROWS of them. */
  truncated: boolean;
}

/** `YYYY-MM-DD` as local midnight of that day, or null when it is not a real calendar date ("2026-02-31"). */
function parseDay(value: string): Date | null {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? date : null;
}

/**
 * Read side of the audit trail (`audit_logs`, written by AuditService.record from every module). Every read is limited to ONE of the two trails —
 * the PLATFORM's (SUPER_ADMIN) or the BUSINESS's (Business Activity Audit) — by an `AuditScope` the caller must name (audit-scope.ts): the scope
 * is part of the base query, so a filter, a search, a detail lookup, a filter dropdown or an export can never reach a row of the other trail.
 * One query joins the acting user, every filter is a bound parameter, results are paginated and newest-first by default. It only
 * ever reads — nothing here can change or delete an audit row.
 */
@Injectable()
export class AuditLogQueryService {
  /** The module / action dropdown options, one entry per trail (each trail lists only the modules and events of its own rows). */
  private filterOptionsCache: Partial<Record<AuditScope, { at: number; value: AuditLogListResponse['meta'] }>> = {};

  /** Whether the scope registry table exists (docs/PLATFORM_RBAC.md): only then does "a platform role / policy" in the trail split include the ones recorded there. Refreshed before every read. */
  private registry = false;

  constructor(
    @InjectRepository(AuditLog)
    private readonly logs: Repository<AuditLog>,
    // The RBAC scope registry (global module). Optional so a unit test can build the service without it — absent, only SUPER_ADMIN and its system policy count as platform, as before the scopes.
    @Optional() private readonly rbacScope?: RbacScopeService,
  ) {}

  /** Learns whether the registry table exists (cached inside RbacScopeService). A failure keeps the last answer: the trail must stay readable. */
  private async syncRegistry(): Promise<void> {
    if (!this.rbacScope) return;
    try {
      this.registry = (await this.rbacScope.platform()).installed;
    } catch {
      /* keep the previous answer */
    }
  }

  async list(query: AuditLogQueryDto, scope: AuditScope): Promise<AuditLogListResponse> {
    await this.syncRegistry();
    const page = query.page;
    const limit = query.limit;

    const filtered = this.applyFilters(this.baseQuery(scope), query);

    const sortExpression = SORT_EXPRESSIONS[query.sortBy ?? 'createdAt'];
    const direction = query.sortOrder === SORT_ORDER.ASC ? SORT_ORDER.ASC : SORT_ORDER.DESC;
    // The count and the row fetch are independent queries against the same filter — run them concurrently
    // instead of awaiting the count first, which used to double this call's round-trip latency for no reason.
    const [total, rows, meta] = await Promise.all([
      filtered.clone().getCount(),
      this.withListColumns(filtered)
        .orderBy(sortExpression, direction)
        .addOrderBy('audit.id', SORT_ORDER.DESC) // ties never reorder between requests
        .offset((page - 1) * limit)
        .limit(limit)
        .getRawMany<RawAuditRow>(),
      this.filterOptions(scope),
    ]);

    return {
      items: rows.map((row) => this.toListItem(row)),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      meta,
    };
  }

  /** The newest entries of the trail `scope`, for a recent-activity widget. */
  async recent(limit: number, scope: AuditScope): Promise<AuditLogListItem[]> {
    await this.syncRegistry();
    const capped = Math.min(Math.max(Math.trunc(limit), 1), MAX_RECENT_AUDIT_ENTRIES);
    const rows = await this.withListColumns(this.baseQuery(scope))
      .orderBy('audit.createdAt', SORT_ORDER.DESC)
      .addOrderBy('audit.id', SORT_ORDER.DESC)
      .limit(capped)
      .getRawMany<RawAuditRow>();
    return rows.map((row) => this.toListItem(row));
  }

  /**
   * The rows GET /audit-logs/export turns into CSV — same filters as `list()` (`applyFilters`, reused rather than
   * duplicated), same default newest-first sort, but no pagination: up to `MAX_AUDIT_EXPORT_ROWS` rows in one go,
   * each carrying `ipAddress`/`userAgent` (never part of the ordinary list/detail views — see AuditLogExportRow).
   */
  async exportRows(query: AuditLogQueryDto, scope: AuditScope): Promise<AuditLogExportResult> {
    await this.syncRegistry();
    const filtered = this.applyFilters(this.baseQuery(scope), query);
    const sortExpression = SORT_EXPRESSIONS[query.sortBy ?? 'createdAt'];
    const direction = query.sortOrder === SORT_ORDER.ASC ? SORT_ORDER.ASC : SORT_ORDER.DESC;

    const [total, rawRows] = await Promise.all([
      filtered.clone().getCount(),
      this.withListColumns(filtered)
        .addSelect('audit.ipAddress', 'ipAddress')
        .addSelect('audit.userAgent', 'userAgent')
        .orderBy(sortExpression, direction)
        .addOrderBy('audit.id', SORT_ORDER.DESC)
        .limit(MAX_AUDIT_EXPORT_ROWS)
        .getRawMany<RawAuditExportRow>(),
    ]);

    return {
      rows: rawRows.map((row) => ({ ...this.toListItem(row), ipAddress: row.ipAddress ?? null, userAgent: row.userAgent ?? null })),
      total,
      truncated: total > MAX_AUDIT_EXPORT_ROWS,
    };
  }

  /** One entry of the trail `scope` — an entry that exists but belongs to the other trail is a 404, exactly like one that does not exist. */
  async findOne(id: number, scope: AuditScope): Promise<AuditLogDetail> {
    await this.syncRegistry();
    const row = await this.withListColumns(this.baseQuery(scope))
      .addSelect('audit.oldValue', 'oldValue')
      .addSelect('audit.newValue', 'newValue')
      .andWhere('audit.id = :id', { id })
      .getRawOne<RawAuditRow>();
    if (!row) throw new NotFoundException(ERROR_MESSAGES.AUDIT_LOG_NOT_FOUND);

    return { ...this.toListItem(row), oldValue: parseAuditValue(row.oldValue), newValue: parseAuditValue(row.newValue) };
  }

  /** An audit row joined to its acting user, limited to the trail `scope` (the scope is the query's first WHERE — every later condition is an AND on top of it).
   *  `withDeleted` so the name of a since-deleted account still shows. */
  private baseQuery(scope: AuditScope): SelectQueryBuilder<AuditLog> {
    const condition = auditScopeCondition(scope, this.registry);
    return this.logs.createQueryBuilder('audit').withDeleted().leftJoin(User, 'actor', 'actor.id = audit.performedBy').where(condition.sql, condition.params);
  }

  private withListColumns(qb: SelectQueryBuilder<AuditLog>): SelectQueryBuilder<AuditLog> {
    return qb
      .select('audit.id', 'id')
      .addSelect('audit.createdAt', 'createdAt')
      .addSelect('audit.moduleName', 'moduleName')
      .addSelect('audit.action', 'action')
      .addSelect('audit.entityId', 'entityId')
      .addSelect('audit.performedBy', 'performedBy')
      .addSelect('audit.actorType', 'actorType')
      .addSelect('actor.firstName', 'actorFirstName')
      .addSelect('actor.lastName', 'actorLastName')
      .addSelect('actor.email', 'actorEmail')
      .addSelect('(audit.oldValue IS NOT NULL OR audit.newValue IS NOT NULL)', 'hasDetails');
  }

  private applyFilters(qb: SelectQueryBuilder<AuditLog>, query: AuditLogQueryDto): SelectQueryBuilder<AuditLog> {
    if (query.moduleName) qb.andWhere('audit.moduleName = :moduleName', { moduleName: query.moduleName });
    if (query.action) qb.andWhere('audit.action = :action', { action: query.action });
    if (query.performedBy !== undefined) qb.andWhere('audit.performedBy = :performedBy', { performedBy: query.performedBy });
    if (query.entityId !== undefined) qb.andWhere('audit.entityId = :entityId', { entityId: query.entityId });

    const from = query.dateFrom ? parseDay(query.dateFrom) : null;
    const to = query.dateTo ? parseDay(query.dateTo) : null;
    if ((query.dateFrom && !from) || (query.dateTo && !to)) {
      throw new BadRequestException('The date filter is not a real calendar date');
    }
    if (from && to && from.getTime() > to.getTime()) {
      throw new BadRequestException('"From" date must not be after "To" date');
    }
    if (from) qb.andWhere('audit.createdAt >= :dateFrom', { dateFrom: from });
    if (to) {
      const endExclusive = new Date(to.getFullYear(), to.getMonth(), to.getDate() + 1);
      qb.andWhere('audit.createdAt < :dateToExclusive', { dateToExclusive: endExclusive });
    }

    if (query.search?.trim()) {
      const term = normalizeSearchTerm(query.search);
      if (!term) throw new BadRequestException('Search text is too long');
      applyMultiWordSearch(qb, SEARCH_COLUMNS, term, 'auditSearch');
    }
    return qb;
  }

  private toListItem(row: RawAuditRow): AuditLogListItem {
    return {
      id: Number(row.id),
      createdAt: new Date(row.createdAt).toISOString(),
      moduleName: row.moduleName,
      moduleLabel: humanizeAuditToken(row.moduleName),
      action: row.action,
      actionLabel: humanizeAuditToken(row.action),
      entityId: row.entityId === null || row.entityId === undefined ? null : Number(row.entityId),
      performedBy: this.toActor(row),
      actorType: row.actorType ?? null,
      hasDetails: Number(row.hasDetails) === 1 || row.hasDetails === true,
    };
  }

  private toActor(row: RawAuditRow): AuditLogActor | null {
    if (row.performedBy === null || row.performedBy === undefined) return null;
    const fullName = [row.actorFirstName, row.actorLastName].filter(Boolean).join(' ').trim();
    return { id: Number(row.performedBy), name: fullName || row.actorEmail || null, email: row.actorEmail ?? null };
  }

  /** Every module name and action that exists in the trail `scope`, for the filter dropdowns (cached briefly, per trail): the options of one trail never name a module
   *  or an event that only the other trail has. */
  private async filterOptions(scope: AuditScope): Promise<AuditLogListResponse['meta']> {
    const cached = this.filterOptionsCache[scope];
    if (cached && Date.now() - cached.at < AUDIT_FILTER_OPTIONS_TTL_MS) {
      return cached.value;
    }
    const condition = auditScopeCondition(scope, this.registry);
    // The two columns come from a fixed table, never assembled into SQL.
    const distinct = (column: 'moduleName' | 'action') =>
      this.logs
        .createQueryBuilder('audit')
        .select(DISTINCT_OPTION_COLUMNS[column].select, 'value')
        .where(condition.sql, condition.params)
        .orderBy(DISTINCT_OPTION_COLUMNS[column].order, SORT_ORDER.ASC)
        .getRawMany<{ value: string }>();
    const [modules, actions] = await Promise.all([distinct('moduleName'), distinct('action')]);
    const toOptions = (rows: { value: string }[]): AuditLogFilterOption[] =>
      rows.filter((row) => row.value).map((row) => ({ value: row.value, label: humanizeAuditToken(row.value) }));

    const value = { modules: toOptions(modules), actions: toOptions(actions) };
    this.filterOptionsCache[scope] = { at: Date.now(), value };
    return value;
  }
}
