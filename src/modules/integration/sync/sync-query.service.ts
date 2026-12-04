import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { AuditService } from '../../../audit/audit.service';
import { AUDIT_ACTION, AUDIT_MODULE } from '../../../audit/audit.constants';
import { Actor } from '../../../common/security/actor';
import { paginate } from '../../../common/utils/pagination.util';
import { PaginatedResult } from '../../../common/interfaces/paginated-result.interface';
import { applySort } from '../../../common/utils/sort.util';
import {
  ListFailedRecordsQueryDto,
  ListReviewRecordsQueryDto,
  ListSyncExecutionsQueryDto,
  ListSyncRecordResultsQueryDto,
  SYNC_EXECUTION_SORT_COLUMNS,
  SYNC_FAILED_RECORD_SORT_COLUMNS,
  SYNC_RECORD_RESULT_SORT_COLUMNS,
  SYNC_REVIEW_RECORD_SORT_COLUMNS,
} from '../dto/sync-query.dto';
import { EntityStatusResponseDto, FailedRecordResponseDto, RecordLinkResponseDto, ReviewRecordResponseDto, SyncExecutionResponseDto, SyncRecordResultResponseDto } from '../dto/sync.dto';
import { IntegrationConnectionHealthDto } from '../dto/integration-source.dto';
import { EntitySourceMapping, MappedEntityType } from '../entities/entity-source-mapping.entity';
import { SyncExecution, SyncExecutionStatus } from '../entities/sync-execution.entity';
import { SyncFailedRecord } from '../entities/sync-failed-record.entity';
import { ConflictResolution, SyncRecordAction, SyncRecordResult } from '../entities/sync-record-result.entity';
import { MeterSyncReview } from '../entities/meter-sync-review.entity';
import { BUSINESS_ACCESS, IntegrationAccess, visibleError } from '../integration-source-access';
import { SYNC_ORDER } from '../integration.constants';


@Injectable()
export class SyncQueryService {
  constructor(
    @InjectRepository(SyncExecution) private readonly executions: Repository<SyncExecution>,
    @InjectRepository(SyncRecordResult) private readonly recordResults: Repository<SyncRecordResult>,
    @InjectRepository(EntitySourceMapping) private readonly mappings: Repository<EntitySourceMapping>,
    @InjectRepository(SyncFailedRecord) private readonly failedRecords: Repository<SyncFailedRecord>,
    private readonly audit: AuditService,
  ) {}

  /** `access` decides only how a run's TECHNICAL error text is shown (see `visibleError`): it defaults to the restrictive business view, so a caller that forgets it hides the text rather than leaks it. */
  async listExecutions(sourceId: number, query: ListSyncExecutionsQueryDto, access: IntegrationAccess = BUSINESS_ACCESS): Promise<PaginatedResult<SyncExecutionResponseDto>> {
    const qb = this.executions.createQueryBuilder('e').where('e.source = :sourceId', { sourceId });
    // ORDER BY only ever from the allowlist (SYNC_EXECUTION_SORT_COLUMNS); an unknown or absent field sorts by startedAt.
    applySort(qb, SYNC_EXECUTION_SORT_COLUMNS, query, { key: 'startedAt' });
    const result = await paginate(qb, query);
    const items = result.items.map((item) => this.toExecutionResponse(item, sourceId, access));
    await this.addLifecycleCounts(items);
    return { ...result, items };
  }

  async getExecution(executionId: number, access: IntegrationAccess = BUSINESS_ACCESS): Promise<SyncExecutionResponseDto> {
    const execution = await this.executions.findOne({ where: { id: executionId }, relations: { source: true } });
    if (!execution) throw new NotFoundException('Sync execution not found');
    const response = this.toExecutionResponse(execution, execution.source.id, access);
    await this.addLifecycleCounts([response]);
    return response;
  }

  /** Fills in what each run did beyond created / updated / skipped (records linked to an existing CCB record, archived, reactivated, held for a person) — one grouped query for the whole page. */
  private async addLifecycleCounts(items: SyncExecutionResponseDto[]): Promise<void> {
    if (items.length === 0) return;
    const rows: Array<{ executionId: number; action: SyncRecordAction; n: string }> = await this.recordResults
      .createQueryBuilder('r')
      .select('r.execution', 'executionId')
      .addSelect('r.action', 'action')
      .addSelect('COUNT(*)', 'n')
      .where('r.execution IN (:...ids)', { ids: items.map((item) => item.id) })
      .andWhere('r.action IN (:...actions)', { actions: [SyncRecordAction.ADOPTED, SyncRecordAction.ARCHIVED, SyncRecordAction.REACTIVATED, SyncRecordAction.REVIEW, SyncRecordAction.CONFLICT] })
      .groupBy('r.execution')
      .addGroupBy('r.action')
      .getRawMany();
    const byRun = new Map<number, { adopted: number; archived: number; reactivated: number; review: number; conflict: number }>();
    for (const row of rows) {
      const counts = byRun.get(Number(row.executionId)) ?? { adopted: 0, archived: 0, reactivated: 0, review: 0, conflict: 0 };
      counts[row.action as 'adopted' | 'archived' | 'reactivated' | 'review' | 'conflict'] = Number(row.n);
      byRun.set(Number(row.executionId), counts);
    }
    for (const item of items) item.lifecycle = byRun.get(item.id) ?? { adopted: 0, archived: 0, reactivated: 0, review: 0, conflict: 0 };
  }

  /** The retry queue of a source: external records that are NOT in CCB because processing them failed. */
  async listFailedRecords(sourceId: number, query: ListFailedRecordsQueryDto): Promise<PaginatedResult<FailedRecordResponseDto>> {
    const qb = this.failedRecords.createQueryBuilder('f').where('f.source = :sourceId', { sourceId });
    if (query.entityType) qb.andWhere('f.entityType = :entityType', { entityType: query.entityType });
    if (query.retryable !== undefined) qb.andWhere('f.retryable = :retryable', { retryable: query.retryable ? 1 : 0 });
    applySort(qb, SYNC_FAILED_RECORD_SORT_COLUMNS, query, { key: 'lastFailedAt' });
    const result = await paginate(qb, query);
    return {
      ...result,
      items: result.items.map((row) => ({
        id: row.id,
        sourceId,
        entityType: row.entityType,
        externalId: row.externalId,
        externalUpdatedAt: row.externalUpdatedAt ? row.externalUpdatedAt.toISOString() : null,
        errorMessage: row.errorMessage,
        retryable: row.retryable,
        attempts: row.attempts,
        firstFailedAt: row.firstFailedAt.toISOString(),
        lastFailedAt: row.lastFailedAt.toISOString(),
        lastExecutionId: row.lastExecutionId ?? null,
      })),
    };
  }

  /** Master-data records of a source flagged for a person, or that have left the source but could not be archived. */
  async listReviewRecords(sourceId: number, query: ListReviewRecordsQueryDto): Promise<PaginatedResult<ReviewRecordResponseDto>> {
    const qb = this.mappings.createQueryBuilder('m').where('m.source = :sourceId', { sourceId }).andWhere('m.reviewReason IS NOT NULL');
    if (query.entityType) qb.andWhere('m.entityType = :entityType', { entityType: query.entityType });
    applySort(qb, SYNC_REVIEW_RECORD_SORT_COLUMNS, query, { key: 'lastSyncedAt' });
    const result = await paginate(qb, query);
    return {
      ...result,
      items: result.items.map((m) => ({
        mappingId: m.id,
        entityType: m.entityType,
        entityId: m.entityId,
        externalId: m.externalId,
        sourceStatus: m.sourceStatus,
        missingSince: m.missingSince ? m.missingSince.toISOString() : null,
        reviewReason: m.reviewReason,
        lastSeenAt: m.lastSeenAt ? m.lastSeenAt.toISOString() : null,
        lastSyncedAt: m.lastSyncedAt ? m.lastSyncedAt.toISOString() : null,
      })),
    };
  }

  /**
   * Where one CCB record came from: every source that has it mapped, with the id the source itself uses for it and where it stands at the source. Read only — the record's data is owned by the source and
   * follows the synchronization, so this is the answer to "which system does this come from, and what is it called there?". (A record created inside CCB has no mapping: the answer is an empty list.)
   */
  async listRecordLinks(entityType: MappedEntityType, entityId: number): Promise<RecordLinkResponseDto[]> {
    const rows = await this.mappings.find({ where: { entityType, entityId }, relations: { source: true }, order: { lastSyncedAt: 'DESC' } });
    const iso = (value: Date | null): string | null => (value ? value.toISOString() : null);
    return rows.map((m) => ({
      mappingId: m.id,
      sourceId: m.source.id,
      sourceName: m.source.name,
      sourceCode: m.source.code,
      externalId: m.externalId,
      sourceStatus: m.sourceStatus,
      reviewReason: m.reviewReason ?? null,
      lastSeenAt: iso(m.lastSeenAt ?? null),
      lastSyncedAt: iso(m.lastSyncedAt ?? null),
    }));
  }

  /**
   * Per entity type a run can process (Community → Property → Unit → Master meter → Sub meter, the order a run takes them in): what the source has actually linked — counted from its mappings
   * (`entity_source_mappings`), never from the history of its runs — and what is wrong with some of it. EVERY type gets a row, zeros included; the screen decides which rows a source shows (the ones it
   * supplies, and any other that holds real records). The meter types used to be left out here, so a source that supplies meters was always answered with three empty master-data rows and its page said that
   * nothing had been synchronized while its mappings were all in place.
   */
  async getEntityStatus(sourceId: number): Promise<EntityStatusResponseDto[]> {
    const mappingRows: Array<{ entityType: MappedEntityType; linked: string; gone: string; review: string; lastSeen: Date | string | null; lastSynced: Date | string | null }> = await this.mappings
      .createQueryBuilder('m')
      .select('m.entityType', 'entityType')
      .addSelect('COUNT(*)', 'linked')
      .addSelect("SUM(CASE WHEN m.sourceStatus <> 'present' THEN 1 ELSE 0 END)", 'gone')
      .addSelect('SUM(CASE WHEN m.reviewReason IS NOT NULL THEN 1 ELSE 0 END)', 'review')
      .addSelect('MAX(m.lastSeenAt)', 'lastSeen')
      .addSelect('MAX(m.lastSyncedAt)', 'lastSynced')
      .where('m.source = :sourceId', { sourceId })
      .groupBy('m.entityType')
      .getRawMany();
    const failedRows: Array<{ entityType: MappedEntityType; n: string }> = await this.failedRecords
      .createQueryBuilder('f')
      .select('f.entityType', 'entityType')
      .addSelect('COUNT(*)', 'n')
      .where('f.source = :sourceId', { sourceId })
      .groupBy('f.entityType')
      .getRawMany();
    const iso = (value: Date | string | null): string | null => (value ? new Date(value).toISOString() : null);
    return SYNC_ORDER.map((entityType) => {
      const mapped = mappingRows.find((row) => row.entityType === entityType);
      const failed = failedRows.find((row) => row.entityType === entityType);
      return {
        entityType,
        linked: Number(mapped?.linked ?? 0),
        goneAtSource: Number(mapped?.gone ?? 0),
        needsReview: Number(mapped?.review ?? 0),
        failed: Number(failed?.n ?? 0),
        lastSeenAt: iso(mapped?.lastSeen ?? null),
        lastSyncedAt: iso(mapped?.lastSynced ?? null),
      };
    });
  }

  /**
   * What the connection of a source has done lately, for the platform administrator (the one who owns the connection) — read from the source's LATEST run, so there is no second log and no
   * second pipeline. `failing` means that run died before it read a single record (the source could not be reached, refused the credentials, or answered something unreadable) and carries
   * the technical text; a run whose individual RECORDS failed reached the source, so the connection is `ok` and the failure is the business's to read in the sync history.
   */
  async connectionHealth(sourceId: number): Promise<IntegrationConnectionHealthDto> {
    const latest = await this.executions.findOne({
      where: { source: { id: sourceId } },
      order: { startedAt: 'DESC' },
      select: { id: true, status: true, startedAt: true, errorSummary: true },
    });
    if (!latest) return { state: 'never', lastAttemptAt: null, lastError: null };
    const lastAttemptAt = latest.startedAt.toISOString();
    if (latest.status === SyncExecutionStatus.RUNNING) return { state: 'running', lastAttemptAt, lastError: null };
    if (latest.status === SyncExecutionStatus.FAILED && latest.errorSummary) return { state: 'failing', lastAttemptAt, lastError: latest.errorSummary };
    return { state: 'ok', lastAttemptAt, lastError: null };
  }

  /** `SyncController.resolveConflict`'s own callback needs this to dispatch to the right hierarchy service —
   *  cheaper than threading entityType back out through the whole resolveConflict call chain. */
  async getRecordResultEntityType(recordResultId: number): Promise<SyncRecordResult['entityType']> {
    const result = await this.recordResults.findOne({ where: { id: recordResultId } });
    if (!result) throw new NotFoundException('Sync record result not found');
    return result.entityType;
  }

  async listRecordResults(executionId: number, query: ListSyncRecordResultsQueryDto): Promise<PaginatedResult<SyncRecordResultResponseDto>> {
    const qb = this.recordResults.createQueryBuilder('r')
      .where('r.execution = :executionId', { executionId })
      .andWhere(query.action ? 'r.action = :action' : '1=1', { action: query.action });
    // ORDER BY only ever from the allowlist (SYNC_RECORD_RESULT_SORT_COLUMNS); an unknown or absent field sorts by createdAt.
    applySort(qb, SYNC_RECORD_RESULT_SORT_COLUMNS, query, { key: 'createdAt' });
    const result = await paginate(qb, query);
    // the status of the meter review item behind a `review` row, so the screen can offer Review only while it is pending
    const reviewIds = [...new Set(result.items.map((item) => item.reviewId).filter((id): id is number => typeof id === 'number'))];
    const reviewStatus = new Map<number, string>();
    if (reviewIds.length > 0) {
      const reviews = await this.recordResults.manager.find(MeterSyncReview, { where: { id: In(reviewIds) }, select: { id: true, status: true } });
      for (const review of reviews) reviewStatus.set(review.id, review.status);
    }
    return { ...result, items: result.items.map((item) => this.toRecordResultResponse(item, executionId, item.reviewId ? (reviewStatus.get(item.reviewId) ?? null) : null)) };
  }

  /** The reconciliation mechanism for a field-ownership conflict — never auto-resolved, never silently
   *  dropped. `kept_ccb` is purely a record-keeping confirmation (CCB's existing value already stands, so
   *  there is nothing further to write); `applied_external` now writes the conflicting field(s) through the
   *  SAME hierarchy service the original sync would have used, attributed to the administrator who resolved
   *  it (a real user action, not a sync). */
  async resolveConflict(
    recordResultId: number,
    resolution: ConflictResolution.KEPT_CCB | ConflictResolution.APPLIED_EXTERNAL,
    hierarchyUpdate: (ccbEntityId: number, fields: Record<string, unknown>, actor: Actor) => Promise<unknown>,
    actor: Actor,
  ): Promise<SyncRecordResultResponseDto> {
    const result = await this.recordResults.findOne({ where: { id: recordResultId }, relations: { execution: true } });
    if (!result) throw new NotFoundException('Sync record result not found');
    if (!result.conflictDetails || result.conflictDetails.length === 0) {
      throw new BadRequestException('This record has no conflict to resolve.');
    }
    if (result.conflictResolution && result.conflictResolution !== ConflictResolution.PENDING) {
      throw new BadRequestException('This conflict was already resolved.');
    }

    if (resolution === ConflictResolution.APPLIED_EXTERNAL) {
      // A conflict row should never exist without a matched CCB entity (see SyncRecordResult's own doc
      // comment), but this is the real guard, not an assumption left unchecked: silently marking the
      // resolution "applied_external" without ever actually writing anything would be a false success
      // report — exactly the "silently dropped" outcome this whole mechanism exists to prevent.
      if (!result.ccbEntityId) {
        throw new BadRequestException('This record has no matched CCB entity to apply the external value to.');
      }
      const fields = Object.fromEntries(result.conflictDetails.map((c) => [c.field, c.externalValue]));
      await hierarchyUpdate(result.ccbEntityId, fields, actor);
    }

    result.conflictResolution = resolution;
    const saved = await this.recordResults.save(result);

    await this.audit.record({
      moduleName: AUDIT_MODULE.INTEGRATION_SOURCES,
      entityId: result.ccbEntityId ?? recordResultId,
      action: AUDIT_ACTION.UPDATE,
      newValue: { syncConflictResolution: resolution, recordResultId },
    }, undefined, actor);

    return this.toRecordResultResponse(saved, saved.execution.id);
  }

  /** The one shape an execution leaves the API in. Public because the routes that START a run return it too: the entity a run produces carries the source it loaded — including its encrypted
   *  connection — so it must never be returned as it is. */
  toExecutionResponse(execution: SyncExecution, sourceId: number, access: IntegrationAccess): SyncExecutionResponseDto {
    return {
      id: execution.id,
      sourceId,
      triggerType: execution.triggerType,
      syncType: execution.syncType,
      entityTypes: execution.entityTypes,
      status: execution.status,
      startedAt: execution.startedAt.toISOString(),
      finishedAt: execution.finishedAt ? execution.finishedAt.toISOString() : null,
      recordsFetched: execution.recordsFetched,
      recordsCreated: execution.recordsCreated,
      recordsUpdated: execution.recordsUpdated,
      recordsSkipped: execution.recordsSkipped,
      recordsFailed: execution.recordsFailed,
      // A run's error text is a connection error (it can name a host, a port, an account): the platform administrator's. The business reads the neutral sentence; its records' own errors are shown as they are.
      errorSummary: visibleError(execution.errorSummary, access),
      triggeredBy: execution.triggeredBy ?? null,
      durationMs: execution.finishedAt ? execution.finishedAt.getTime() - execution.startedAt.getTime() : null,
      lifecycle: null,
      warnings: this.warningsOf(execution),
    };
  }

  /** The lifecycle step's safety notices kept on the run's checkpoint (nothing archived because the source returned nothing, or too much vanished at once). They name no host and no credential. */
  private warningsOf(execution: SyncExecution): string[] | null {
    const raw = (execution.checkpoint as Record<string, unknown> | null)?.lifecycleWarnings;
    return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : null;
  }

  private toRecordResultResponse(result: SyncRecordResult, executionId: number, reviewStatus: string | null = null): SyncRecordResultResponseDto {
    return {
      id: result.id,
      executionId,
      entityType: result.entityType,
      externalId: result.externalId,
      ccbEntityId: result.ccbEntityId ?? null,
      action: result.action,
      errorMessage: result.errorMessage ?? null,
      retryable: result.retryable,
      conflictDetails: result.conflictDetails ?? null,
      conflictResolution: result.conflictResolution ?? null,
      reviewId: result.reviewId ?? null,
      reviewStatus,
      createdAt: result.createdAt.toISOString(),
    };
  }
}
