import { ROUTE_SCOPE, RouteScope } from '../../../common/decorators/route-scope.decorator';
import { BadRequestException, Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseEnumPipe, ParseIntPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuditService } from '../../../audit/audit.service';
import { AUDIT_MODULE, MASTER_DATA_AUDIT_ACTION } from '../../../audit/audit.constants';
import { AuthenticatedUser } from '../../../auth/interfaces/authenticated-user.interface';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { Permission } from '../../../common/decorators/permission.decorator';
import { ACTION_CODES } from '../../../common/constants/action-codes.constants';
import { Actor, SYSTEM_ACTOR } from '../../../common/security/actor';
import { CommunityService } from '../../community/community.service';
import { PropertyService } from '../../property/property.service';
import { UnitService } from '../../unit/unit.service';
import { MasterMeterSyncHandler, SubMeterSyncHandler } from '../../meter/meter-sync.handlers';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { SyncTriggerType } from '../entities/sync-execution.entity';
import { ConflictResolution } from '../entities/sync-record-result.entity';
import { ListFailedRecordsQueryDto, ListReviewRecordsQueryDto, ListSyncExecutionsQueryDto, ListSyncRecordResultsQueryDto } from '../dto/sync-query.dto';
import { ResolveConflictDto, RetryRecordDto, TriggerSyncDto } from '../dto/sync.dto';
import { BulkResolveMeterReviewsDto, ListMeterReviewsQueryDto, ResolveMeterReviewDto } from '../dto/meter-review.dto';
import { MeterSyncReviewService } from './meter-sync-review.service';
import { IntegrationAccessService } from '../integration-access.service';
import { SyncFailedRecordService } from './sync-failed-record.service';
import { SyncOrchestratorService } from './sync-orchestrator.service';
import { SyncQueryService } from './sync-query.service';

/**
 * Phase 2's manual-action and monitoring surface — "Sync Now, Full Sync, Incremental Sync, Sync Selected Entities, Retry Failed Records" (`POST :id/sync` / `POST sync-executions/:id/retry-failed`)
 * and "Sync Monitoring" (the three `GET` routes + conflict resolution). These are the BUSINESS side of an integration source (docs/INTEGRATION_RESPONSIBILITIES.md): a sync writes real
 * Community / Property / Unit data and its history is operational data, so the routes take the business permissions — INTEGRATION_SOURCE_SYNC to run, retry and resolve,
 * INTEGRATION_SOURCE_VIEW to read — and the platform administrator (who holds neither) reaches none of them. What it is given instead is the connection health on the source itself
 * (`GET integration-sources[/:id]`, derived from the latest run).
 *
 * A run's TECHNICAL error text names hosts, ports and accounts; it is shown to the platform administrator only — here every caller holds a business permission, so it reads a neutral sentence.
 * The routes that START a run return the same sanitised execution the history returns, never the entity a run produces (it carries the source it loaded, including its encrypted connection).
 */
@ApiBearerAuth()
@ApiTags('Integration Sync')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'integration-sources', version: '1' })
export class SyncController {
  constructor(
    private readonly orchestrator: SyncOrchestratorService,
    private readonly query: SyncQueryService,
    private readonly access: IntegrationAccessService,
    private readonly communityService: CommunityService,
    private readonly propertyService: PropertyService,
    private readonly unitService: UnitService,
    private readonly masterMeterSync: MasterMeterSyncHandler,
    private readonly subMeterSync: SubMeterSyncHandler,
    private readonly meterReviews: MeterSyncReviewService,
    private readonly failedRecords: SyncFailedRecordService,
    private readonly audit: AuditService,
  ) {}

  /**
   * The run is started and the request answers AT ONCE with the RUNNING execution (202): a sync of a real estate can take minutes, and an HTTP request held open that long is cut by every proxy. The
   * execution is the progress — `GET sync-executions/:id` shows its counters and status while it runs, and the lock, heartbeat and failure handling are the same as for a scheduled run. A run that cannot
   * start because the source's configuration is broken answers with the FAILED execution and its reason.
   */
  @Post(':id/sync')
  @HttpCode(HttpStatus.ACCEPTED)
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_SYNC)
  @ApiOperation({ summary: 'Sync Now / Full Sync / Incremental Sync / Sync Selected Entities — a real sync run, never simulated. Starts in the background and answers with the running execution.' })
  async triggerSync(@Param('id', ParseIntPipe) id: number, @Body() dto: TriggerSyncDto, @CurrentUser() user?: AuthenticatedUser) {
    const execution = await this.orchestrator.startSync(id, {
      syncType: dto.syncType,
      entityTypes: dto.entityTypes,
      triggerType: SyncTriggerType.MANUAL,
      triggeredByUserId: user?.sub,
    });
    await this.audit.record(
      { moduleName: AUDIT_MODULE.INTEGRATION_SOURCES, entityId: id, action: MASTER_DATA_AUDIT_ACTION.SYNC_RUN, newValue: { syncType: dto.syncType, entityTypes: dto.entityTypes ?? null, executionId: execution.id } },
      undefined,
      user ? { kind: 'user', id: user.sub, roleNames: user.roleNames ?? [user.roleName] } : SYSTEM_ACTOR,
    );
    return this.query.toExecutionResponse(execution, id, await this.access.of(user));
  }

  /** What a sync would do, before it is run: counts of records it would create, update, skip, hold as a conflict, hold for review or fail — and the provider fields it would not use. Writes nothing. */
  @Post(':id/sync/preview')
  @HttpCode(HttpStatus.OK)
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_SYNC)
  @ApiOperation({ summary: 'Preview a sync: expected create / update / skip / conflict / review / failed counts per entity type, and the provider fields that are not mapped or not written. Nothing is written or recorded.' })
  previewSync(@Param('id', ParseIntPipe) id: number, @Body() dto: TriggerSyncDto) {
    return this.orchestrator.previewSync(id, { syncType: dto.syncType, entityTypes: dto.entityTypes });
  }

  /** Retry ONE external record (a failed one, or one held for review) through the normal sync path. Answers when it is done. */
  @Post(':id/records/retry')
  @HttpCode(HttpStatus.OK)
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_SYNC)
  @ApiOperation({ summary: 'Retry one external record: the provider is read for its entity type and only that record is processed, by the same path as a sync.' })
  async retryRecord(@Param('id', ParseIntPipe) id: number, @Body() dto: RetryRecordDto, @CurrentUser() user?: AuthenticatedUser) {
    const execution = await this.orchestrator.retryRecord(id, dto.entityType, dto.externalId, user?.sub);
    await this.audit.record(
      { moduleName: AUDIT_MODULE.INTEGRATION_SOURCES, entityId: id, action: MASTER_DATA_AUDIT_ACTION.SYNC_RUN, newValue: { retryRecord: { entityType: dto.entityType, externalId: dto.externalId }, executionId: execution.id } },
      undefined,
      user ? { kind: 'user', id: user.sub, roleNames: user.roleNames ?? [user.roleName] } : SYSTEM_ACTOR,
    );
    // read back through the history's own shape, so the run carries its review / conflict counts (a retry of one record says whether it is held again)
    return this.query.getExecution(execution.id, await this.access.of(user));
  }

  @Post('sync-executions/:executionId/retry-failed')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_SYNC)
  @ApiOperation({ summary: 'Retry Failed Records — re-runs a full sync scoped to the entity types that had retryable failures.' })
  async retryFailed(@Param('executionId', ParseIntPipe) executionId: number, @CurrentUser() user?: AuthenticatedUser) {
    const execution = await this.orchestrator.retryFailedRecords(executionId, user?.sub);
    return this.query.toExecutionResponse(execution, execution.source.id, await this.access.of(user));
  }

  @Get(':id/failed-records')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_VIEW)
  @ApiOperation({ summary: 'The retry queue of one source: external records that are NOT in CCB because processing them failed, with the reason, the number of attempts and whether a retry can help.' })
  listFailedRecords(@Param('id', ParseIntPipe) id: number, @Query() query: ListFailedRecordsQueryDto) {
    return this.query.listFailedRecords(id, query);
  }

  @Post(':id/failed-records/retry')
  @HttpCode(HttpStatus.ACCEPTED)
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_SYNC)
  @ApiOperation({ summary: 'Retry every record waiting in the retry queue — re-reads the entity types they belong to in the background and answers with the running execution.' })
  async retryQueued(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    const execution = await this.orchestrator.retryQueuedFailures(id, user?.sub);
    await this.audit.record(
      { moduleName: AUDIT_MODULE.INTEGRATION_SOURCES, entityId: id, action: MASTER_DATA_AUDIT_ACTION.RETRY_FAILED, newValue: { executionId: execution.id } },
      undefined,
      user ? { kind: 'user', id: user.sub, roleNames: user.roleNames ?? [user.roleName] } : SYSTEM_ACTOR,
    );
    return this.query.toExecutionResponse(execution, id, await this.access.of(user));
  }

  @Delete(':id/failed-records/:recordId')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_SYNC)
  @ApiOperation({ summary: 'Dismiss a failed record that will not be synchronized (its data or the mapping cannot be fixed): it leaves the retry queue. The external record itself is untouched.' })
  async dismissFailedRecord(@Param('id', ParseIntPipe) id: number, @Param('recordId', ParseIntPipe) recordId: number, @CurrentUser() user?: AuthenticatedUser) {
    const dismissed = await this.failedRecords.dismiss(id, recordId);
    await this.audit.record(
      { moduleName: AUDIT_MODULE.INTEGRATION_SOURCES, entityId: id, action: MASTER_DATA_AUDIT_ACTION.DISMISS_FAILED, newValue: { entityType: dismissed.entityType, externalId: dismissed.externalId, reason: dismissed.errorMessage } },
      undefined,
      user ? { kind: 'user', id: user.sub, roleNames: user.roleNames ?? [user.roleName] } : SYSTEM_ACTOR,
    );
    return { dismissed: true };
  }

  @Get(':id/review-records')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_VIEW)
  @ApiOperation({ summary: 'Master-data records of this source that need a person: a record that left the source but is in use, a parent change that was held back, a record a person deactivated that came back.' })
  listReviewRecords(@Param('id', ParseIntPipe) id: number, @Query() query: ListReviewRecordsQueryDto) {
    return this.query.listReviewRecords(id, query);
  }

  @Get('records/:entityType/:entityId/links')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_VIEW)
  @ApiOperation({ summary: 'Where one CCB record came from: the sources that have it mapped, the id each uses for it and where it stands at the source. Empty for a record created inside CCB.' })
  listRecordLinks(@Param('entityType', new ParseEnumPipe(MappedEntityType)) entityType: MappedEntityType, @Param('entityId', ParseIntPipe) entityId: number) {
    return this.query.listRecordLinks(entityType, entityId);
  }

  @Get(':id/entity-status')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_VIEW)
  @ApiOperation({ summary: 'Per entity type (Community / Property / Unit / Master meter / Sub meter): how many records the source has actually linked (counted from its mappings), how many are missing or inactive at the source, wait for review, or are in the retry queue — and when the last run touched the type.' })
  getEntityStatus(@Param('id', ParseIntPipe) id: number) {
    return this.query.getEntityStatus(id);
  }

  @Get(':id/sync-executions')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_VIEW)
  @ApiOperation({ summary: 'Sync history for one source — real executions only, never fabricated.' })
  async listExecutions(@Param('id', ParseIntPipe) id: number, @Query() query: ListSyncExecutionsQueryDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.query.listExecutions(id, query, await this.access.of(user));
  }

  @Get('sync-executions/:executionId')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_VIEW)
  @ApiOperation({ summary: 'One sync execution\'s status and counts.' })
  async getExecution(@Param('executionId', ParseIntPipe) executionId: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.query.getExecution(executionId, await this.access.of(user));
  }

  @Get('sync-executions/:executionId/records')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_VIEW)
  @ApiOperation({ summary: 'Per-record detail for one execution — failed/conflict records included.' })
  listRecords(@Param('executionId', ParseIntPipe) executionId: number, @Query() query: ListSyncRecordResultsQueryDto) {
    return this.query.listRecordResults(executionId, query);
  }

  @Get(':id/meter-reviews')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_VIEW)
  @ApiOperation({ summary: 'External meters of this source held for review because they look like a meter CCB already holds.' })
  listMeterReviews(@Param('id', ParseIntPipe) id: number, @Query() query: ListMeterReviewsQueryDto) {
    return this.meterReviews.list(id, query);
  }

  @Get('meter-reviews/:reviewId')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_VIEW)
  @ApiOperation({ summary: 'One held external meter: what the source sent, and the CCB meters it may duplicate with the evidence for each.' })
  getMeterReview(@Param('reviewId', ParseIntPipe) reviewId: number) {
    return this.meterReviews.getOne(reviewId);
  }

  /** One decision for many held meters of a source. Without `confirm: true` it is a PREVIEW (nothing is written). */
  @Post(':id/meter-reviews/bulk-resolve')
  @HttpCode(HttpStatus.OK)
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_SYNC)
  @ApiOperation({ summary: 'Bulk-decide held external meters: preview first (no confirm), then apply with confirm: true. Create needs METER_INVENTORY_CREATE, link needs METER_MAPPING; each decision goes through the single-decision path.' })
  async bulkResolveMeterReviews(@Param('id', ParseIntPipe) id: number, @Body() dto: BulkResolveMeterReviewsDto, @CurrentUser() user?: AuthenticatedUser) {
    const actor: Actor = user ? { kind: 'user', id: user.sub, roleNames: user.roleNames ?? [user.roleName] } : SYSTEM_ACTOR;
    return this.meterReviews.bulkResolve(id, dto, actor, await this.access.meterReview(user));
  }

  @Post('meter-reviews/:reviewId/resolve')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_SYNC)
  @ApiOperation({
    summary:
      'Decide a held external meter: link it to one of the listed CCB meters, create it as a separate external meter, or reject it. Never installs, assigns or removes a meter. ' +
      'Running a sync opens the queue; creating a meter also needs METER_INVENTORY_CREATE and linking needs METER_MAPPING (checked by the service from the live permission set).',
  })
  async resolveMeterReview(@Param('reviewId', ParseIntPipe) reviewId: number, @Body() dto: ResolveMeterReviewDto, @CurrentUser() user?: AuthenticatedUser) {
    const actor: Actor = user ? { kind: 'user', id: user.sub, roleNames: user.roleNames ?? [user.roleName] } : SYSTEM_ACTOR;
    return this.meterReviews.resolve(reviewId, dto, actor, await this.access.meterReview(user));
  }

  @Post('sync-records/:recordId/resolve-conflict')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_SYNC)
  @ApiOperation({ summary: 'Resolve a field-ownership conflict: keep CCB\'s value, or apply the external one now.' })
  resolveConflict(
    @Param('recordId', ParseIntPipe) recordId: number,
    @Body() dto: ResolveConflictDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    const actor: Actor = user ? { kind: 'user', id: user.sub, roleNames: user.roleNames ?? [user.roleName] } : SYSTEM_ACTOR;
    return this.query.resolveConflict(
      recordId,
      dto.resolution as ConflictResolution.KEPT_CCB | ConflictResolution.APPLIED_EXTERNAL,
      (ccbEntityId, fields, resolverActor) => this.applyToEntity(recordId, ccbEntityId, fields, resolverActor),
      actor,
    );
  }

  /** `resolveConflict`'s callback needs to know WHICH entity type the record belongs to before it can call
   *  the right hierarchy service — `SyncQueryService` already loaded the record itself, so this re-reads
   *  just its `entityType` rather than threading it back out through the callback signature. */
  private async applyToEntity(recordId: number, ccbEntityId: number, fields: Record<string, unknown>, actor: Actor): Promise<unknown> {
    const entityType = await this.query.getRecordResultEntityType(recordId);
    switch (entityType) {
      case MappedEntityType.COMMUNITY: return this.communityService.update(ccbEntityId, fields, undefined, actor);
      case MappedEntityType.PROPERTY: return this.propertyService.update(ccbEntityId, fields, undefined, actor);
      case MappedEntityType.UNIT: return this.unitService.update(ccbEntityId, fields, undefined, actor);
      case MappedEntityType.MASTER_METER: return this.masterMeterSync.update(ccbEntityId, fields, undefined, actor);
      case MappedEntityType.SUB_METER: return this.subMeterSync.update(ccbEntityId, fields, undefined, actor);
      default: throw new BadRequestException(`Unknown entity type for record ${recordId}.`);
    }
  }
}
