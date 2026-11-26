import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, SelectQueryBuilder } from 'typeorm';
import { SORT_ORDER } from '../common/constants/sort.constants';
import { applyMultiWordSearch, normalizeSearchTerm } from '../common/utils/search-text.util';
import { TaskRunLog } from './entities/task-run-log.entity';
import { TaskRunLogFilterOption, TaskRunLogListItem, TaskRunLogListResponse } from './dto/task-run-log-response.dto';
import { TaskRunLogQueryDto, TaskRunLogSortColumn } from './dto/task-run-log-query.dto';

/** How long the taskName filter-dropdown options are reused — same reasoning and value as
 *  AuditLogQueryService's own AUDIT_FILTER_OPTIONS_TTL_MS: this only changes when a new kind of
 *  scheduler/email purpose is first logged. */
export const TASK_RUN_LOG_FILTER_OPTIONS_TTL_MS = 60_000;

const SORT_EXPRESSIONS: Record<TaskRunLogSortColumn, string> = {
  startedAt: 'log.startedAt',
  taskName: 'log.taskName',
  status: 'log.status',
  durationMs: 'log.durationMs',
};

/** The columns the list shows — and nothing else. The three e-mail event columns (`event_code`, `template_key`, `outcome`, added by the staged migration
 *  1799100000000-AddEmailEventBindings) are deliberately NOT read here: the list never shows them, so it keeps working on a database the migration has not
 *  reached yet (docs/EMAIL_EVENT_ASSIGNMENTS.md §5) exactly as on one it has. */
const LIST_COLUMNS = ['log.id', 'log.kind', 'log.taskName', 'log.status', 'log.startedAt', 'log.finishedAt', 'log.durationMs', 'log.resultSummary', 'log.recipientDomain'];

/** `YYYY-MM-DD` as local midnight of that day, or null when it is not a real calendar date ("2026-02-31") —
 *  same helper as AuditLogQueryService's own parseDay, duplicated rather than imported: src/audit/** is
 *  separately-owned Phase 4 work this task does not touch. */
function parseDay(value: string): Date | null {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? date : null;
}

/**
 * Read side of `task_run_logs` (written by TaskRunLogService.record()). A SUPER_ADMIN-only view, modeled
 * directly on AuditLogQueryService: one query, every filter a bound parameter, paginated and
 * newest-(startedAt-)first by default. Read-only — nothing here can change or delete a row.
 */
@Injectable()
export class TaskRunLogQueryService {
  private filterOptionsCache: { at: number; value: TaskRunLogListResponse['meta'] } | null = null;

  constructor(@InjectRepository(TaskRunLog) private readonly logs: Repository<TaskRunLog>) {}

  async list(query: TaskRunLogQueryDto): Promise<TaskRunLogListResponse> {
    const page = query.page;
    const limit = query.limit;

    const filtered = this.applyFilters(this.logs.createQueryBuilder('log'), query);
    const sortExpression = SORT_EXPRESSIONS[query.sortBy ?? 'startedAt'];
    const direction = query.sortOrder === SORT_ORDER.ASC ? SORT_ORDER.ASC : SORT_ORDER.DESC;

    const [total, rows, meta] = await Promise.all([
      filtered.clone().getCount(),
      filtered
        .clone()
        .select(LIST_COLUMNS)
        .orderBy(sortExpression, direction)
        .addOrderBy('log.id', SORT_ORDER.DESC) // ties never reorder between requests
        .skip((page - 1) * limit)
        .take(limit)
        .getMany(),
      this.filterOptions(),
    ]);

    return {
      items: rows.map((row) => this.toListItem(row)),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      meta,
    };
  }

  private applyFilters(qb: SelectQueryBuilder<TaskRunLog>, query: TaskRunLogQueryDto): SelectQueryBuilder<TaskRunLog> {
    if (query.kind) qb.andWhere('log.kind = :kind', { kind: query.kind });
    if (query.status) qb.andWhere('log.status = :status', { status: query.status });
    if (query.taskName) qb.andWhere('log.taskName = :taskName', { taskName: query.taskName });

    const from = query.dateFrom ? parseDay(query.dateFrom) : null;
    const to = query.dateTo ? parseDay(query.dateTo) : null;
    if ((query.dateFrom && !from) || (query.dateTo && !to)) {
      throw new BadRequestException('The date filter is not a real calendar date');
    }
    if (from && to && from.getTime() > to.getTime()) {
      throw new BadRequestException('"From" date must not be after "To" date');
    }
    if (from) qb.andWhere('log.startedAt >= :dateFrom', { dateFrom: from });
    if (to) {
      const endExclusive = new Date(to.getFullYear(), to.getMonth(), to.getDate() + 1);
      qb.andWhere('log.startedAt < :dateToExclusive', { dateToExclusive: endExclusive });
    }

    if (query.search?.trim()) {
      const term = normalizeSearchTerm(query.search);
      if (!term) throw new BadRequestException('Search text is too long');
      applyMultiWordSearch(qb, ['log.taskName'], term, 'taskSearch');
    }
    return qb;
  }

  private toListItem(row: TaskRunLog): TaskRunLogListItem {
    return {
      id: row.id,
      kind: row.kind,
      taskName: row.taskName,
      status: row.status,
      startedAt: row.startedAt.toISOString(),
      finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
      durationMs: row.durationMs ?? null,
      resultSummary: row.resultSummary ?? null,
      recipientDomain: row.recipientDomain ?? null,
    };
  }

  /** Every distinct taskName seen so far, for the filter dropdown (cached briefly). */
  private async filterOptions(): Promise<TaskRunLogListResponse['meta']> {
    if (this.filterOptionsCache && Date.now() - this.filterOptionsCache.at < TASK_RUN_LOG_FILTER_OPTIONS_TTL_MS) {
      return this.filterOptionsCache.value;
    }
    const rows = await this.logs
      .createQueryBuilder('log')
      .select('DISTINCT log.taskName', 'value')
      .orderBy('log.taskName', SORT_ORDER.ASC)
      .getRawMany<{ value: string }>();
    const taskNames: TaskRunLogFilterOption[] = rows.filter((row) => row.value).map((row) => ({ value: row.value, label: row.value }));

    const value = { taskNames };
    this.filterOptionsCache = { at: Date.now(), value };
    return value;
  }
}
