import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditService } from '../../../audit/audit.service';
import { AUDIT_ACTION, AUDIT_MODULE } from '../../../audit/audit.constants';
import { Actor } from '../../../common/security/actor';
import { paginate } from '../../../common/utils/pagination.util';
import { PaginatedResult } from '../../../common/interfaces/paginated-result.interface';
import { ListSyncExecutionsQueryDto, ListSyncRecordResultsQueryDto } from '../dto/sync-query.dto';
import { SyncExecutionResponseDto, SyncRecordResultResponseDto } from '../dto/sync.dto';
import { SyncExecution } from '../entities/sync-execution.entity';
import { ConflictResolution, SyncRecordResult } from '../entities/sync-record-result.entity';

/** `query.sortBy` is a client-supplied, ordinary string (only `@IsString()`-validated, no allow-list of its
 *  own on `BasePaginationDto`) — spliced directly into an `ORDER BY` clause with no allow-list in front of it
 *  would be a genuine SQL-injection primitive (the identical mistake this codebase's OWN established
 *  convention elsewhere already guards against — see e.g. `tariff.service.ts`'s `SORTABLE_TARIFF_FIELDS`,
 *  `audit-log-query.service.ts`'s `SORT_EXPRESSIONS`, `role.service.ts`'s `sortColumns`). An unrecognized or
 *  absent value always falls back to the given default column instead. */
const SORTABLE_EXECUTION_FIELDS = new Set(['startedAt', 'finishedAt', 'status', 'triggerType', 'syncType', 'recordsFetched', 'recordsCreated', 'recordsUpdated', 'recordsSkipped', 'recordsFailed']);
const SORTABLE_RECORD_RESULT_FIELDS = new Set(['createdAt', 'action', 'entityType', 'externalId']);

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

  async listExecutions(sourceId: number, query: ListSyncExecutionsQueryDto): Promise<PaginatedResult<SyncExecutionResponseDto>> {
    const sortBy = query.sortBy && SORTABLE_EXECUTION_FIELDS.has(query.sortBy) ? query.sortBy : 'startedAt';
    const qb = this.executions.createQueryBuilder('e')
      .where('e.source = :sourceId', { sourceId })
      .orderBy(`e.${sortBy}`, query.sortOrder ?? 'DESC');
    const result = await paginate(qb, query);
    return { ...result, items: result.items.map((item) => this.toExecutionResponse(item, sourceId)) };
  }

  async getExecution(executionId: number): Promise<SyncExecutionResponseDto> {
    const execution = await this.executions.findOne({ where: { id: executionId }, relations: { source: true } });
    if (!execution) throw new NotFoundException('Sync execution not found');
    return this.toExecutionResponse(execution, execution.source.id);
  }

  /** `SyncController.resolveConflict`'s own callback needs this to dispatch to the right hierarchy service —
   *  cheaper than threading entityType back out through the whole resolveConflict call chain. */
  async getRecordResultEntityType(recordResultId: number): Promise<SyncRecordResult['entityType']> {
    const result = await this.recordResults.findOne({ where: { id: recordResultId } });
    if (!result) throw new NotFoundException('Sync record result not found');
    return result.entityType;
  }

  async listRecordResults(executionId: number, query: ListSyncRecordResultsQueryDto): Promise<PaginatedResult<SyncRecordResultResponseDto>> {
    const sortBy = query.sortBy && SORTABLE_RECORD_RESULT_FIELDS.has(query.sortBy) ? query.sortBy : 'createdAt';
    const qb = this.recordResults.createQueryBuilder('r')
      .where('r.execution = :executionId', { executionId })
      .andWhere(query.action ? 'r.action = :action' : '1=1', { action: query.action })
      .orderBy(`r.${sortBy}`, query.sortOrder ?? 'DESC');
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

  private toExecutionResponse(execution: SyncExecution, sourceId: number): SyncExecutionResponseDto {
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
      errorSummary: execution.errorSummary ?? null,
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
