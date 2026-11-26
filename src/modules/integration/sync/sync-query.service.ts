import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditService } from '../../../audit/audit.service';
import { AUDIT_ACTION, AUDIT_MODULE } from '../../../audit/audit.constants';
import { Actor } from '../../../common/security/actor';
import { paginate } from '../../../common/utils/pagination.util';
import { PaginatedResult } from '../../../common/interfaces/paginated-result.interface';
import { applySort } from '../../../common/utils/sort.util';
import { ListSyncExecutionsQueryDto, ListSyncRecordResultsQueryDto, SYNC_EXECUTION_SORT_COLUMNS, SYNC_RECORD_RESULT_SORT_COLUMNS } from '../dto/sync-query.dto';
import { SyncExecutionResponseDto, SyncRecordResultResponseDto } from '../dto/sync.dto';
import { IntegrationConnectionHealthDto } from '../dto/integration-source.dto';
import { SyncExecution, SyncExecutionStatus } from '../entities/sync-execution.entity';
import { ConflictResolution, SyncRecordResult } from '../entities/sync-record-result.entity';
import { BUSINESS_ACCESS, IntegrationAccess, visibleError } from '../integration-source-access';


/**
 * Phase 2's read side — "Sync Monitoring UI" (status, history, failed-record detail) and conflict
 * reconciliation. Kept separate from `SyncOrchestratorService` (which only ever writes), the same
 * query/write split this codebase already uses for audit logs (`AuditLogQueryService` vs `AuditService`) and
 * background jobs (`TaskRunLogQueryService` vs `TaskRunLogService`).
 */
@Injectable()
export class SyncQueryService {
  constructor(
    @InjectRepository(SyncExecution) private readonly executions: Repository<SyncExecution>,
    @InjectRepository(SyncRecordResult) private readonly recordResults: Repository<SyncRecordResult>,
    private readonly audit: AuditService,
  ) {}

  /** `access` decides only how a run's TECHNICAL error text is shown (see `visibleError`): it defaults to the restrictive business view, so a caller that forgets it hides the text rather than leaks it. */
  async listExecutions(sourceId: number, query: ListSyncExecutionsQueryDto, access: IntegrationAccess = BUSINESS_ACCESS): Promise<PaginatedResult<SyncExecutionResponseDto>> {
    const qb = this.executions.createQueryBuilder('e').where('e.source = :sourceId', { sourceId });
    // ORDER BY only ever from the allowlist (SYNC_EXECUTION_SORT_COLUMNS); an unknown or absent field sorts by startedAt.
    applySort(qb, SYNC_EXECUTION_SORT_COLUMNS, query, { key: 'startedAt' });
    const result = await paginate(qb, query);
    return { ...result, items: result.items.map((item) => this.toExecutionResponse(item, sourceId, access)) };
  }

  async getExecution(executionId: number, access: IntegrationAccess = BUSINESS_ACCESS): Promise<SyncExecutionResponseDto> {
    const execution = await this.executions.findOne({ where: { id: executionId }, relations: { source: true } });
    if (!execution) throw new NotFoundException('Sync execution not found');
    return this.toExecutionResponse(execution, execution.source.id, access);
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
    return { ...result, items: result.items.map((item) => this.toRecordResultResponse(item, executionId)) };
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
    };
  }

  private toRecordResultResponse(result: SyncRecordResult, executionId: number): SyncRecordResultResponseDto {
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
      createdAt: result.createdAt.toISOString(),
    };
  }
}
