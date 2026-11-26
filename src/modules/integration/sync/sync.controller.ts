import { ROUTE_SCOPE, RouteScope } from '../../../common/decorators/route-scope.decorator';
import { BadRequestException, Body, Controller, Get, Param, ParseIntPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../../auth/interfaces/authenticated-user.interface';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { Permission } from '../../../common/decorators/permission.decorator';
import { ACTION_CODES } from '../../../common/constants/action-codes.constants';
import { Actor, SYSTEM_ACTOR } from '../../../common/security/actor';
import { CommunityService } from '../../community/community.service';
import { PropertyService } from '../../property/property.service';
import { UnitService } from '../../unit/unit.service';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { SyncTriggerType } from '../entities/sync-execution.entity';
import { ConflictResolution } from '../entities/sync-record-result.entity';
import { ListSyncExecutionsQueryDto, ListSyncRecordResultsQueryDto } from '../dto/sync-query.dto';
import { ResolveConflictDto, TriggerSyncDto } from '../dto/sync.dto';
import { IntegrationAccessService } from '../integration-access.service';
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
  ) {}

  @Post(':id/sync')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_SYNC)
  @ApiOperation({ summary: 'Sync Now / Full Sync / Incremental Sync / Sync Selected Entities — a real sync run, never simulated.' })
  async triggerSync(@Param('id', ParseIntPipe) id: number, @Body() dto: TriggerSyncDto, @CurrentUser() user?: AuthenticatedUser) {
    const execution = await this.orchestrator.runSync(id, {
      syncType: dto.syncType,
      entityTypes: dto.entityTypes,
      triggerType: SyncTriggerType.MANUAL,
      triggeredByUserId: user?.sub,
    });
    return this.query.toExecutionResponse(execution, id, await this.access.of(user));
  }

  @Post('sync-executions/:executionId/retry-failed')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_SYNC)
  @ApiOperation({ summary: 'Retry Failed Records — re-runs a full sync scoped to the entity types that had retryable failures.' })
  async retryFailed(@Param('executionId', ParseIntPipe) executionId: number, @CurrentUser() user?: AuthenticatedUser) {
    const execution = await this.orchestrator.retryFailedRecords(executionId, user?.sub);
    return this.query.toExecutionResponse(execution, execution.source.id, await this.access.of(user));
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
      default: throw new BadRequestException(`Unknown entity type for record ${recordId}.`);
    }
  }
}
