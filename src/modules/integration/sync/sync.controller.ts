import { BadRequestException, Body, Controller, Get, Param, ParseIntPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../../auth/interfaces/authenticated-user.interface';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { Roles } from '../../../common/decorators/roles.decorator';
import { ADMINISTRATOR_ROLES } from '../../../common/security/administrator-roles';
import { Actor, SYSTEM_ACTOR } from '../../../common/security/actor';
import { CommunityService } from '../../community/community.service';
import { DevelopmentService } from '../../development/development.service';
import { PhaseService } from '../../phase/phase.service';
import { PropertyService } from '../../property/property.service';
import { UnitService } from '../../unit/unit.service';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { SyncTriggerType } from '../entities/sync-execution.entity';
import { ConflictResolution } from '../entities/sync-record-result.entity';
import { ListSyncExecutionsQueryDto, ListSyncRecordResultsQueryDto } from '../dto/sync-query.dto';
import { ResolveConflictDto, TriggerSyncDto } from '../dto/sync.dto';
import { SyncOrchestratorService } from './sync-orchestrator.service';
import { SyncQueryService } from './sync-query.service';

/**
 * Phase 2's manual-action and monitoring surface — "Add actions to the Integration Source detail page: Sync
 * Now, Full Sync, Incremental Sync, Sync Selected Entities, Retry Failed Records" (`POST :id/sync` /
 * `POST sync-executions/:id/retry-failed`) and "Sync Monitoring UI" (the three `GET` routes + conflict
 * resolution). Same RBAC as every other Integration Sources route (`@Roles(...ADMINISTRATOR_ROLES)`) — this
 * is still administration of a source that can hold a third-party credential, not a delegable permission.
 */
@ApiBearerAuth()
@ApiTags('Integration Sync')
@Roles(...ADMINISTRATOR_ROLES)
@Controller({ path: 'integration-sources', version: '1' })
export class SyncController {
  constructor(
    private readonly orchestrator: SyncOrchestratorService,
    private readonly query: SyncQueryService,
    private readonly communityService: CommunityService,
    private readonly developmentService: DevelopmentService,
    private readonly phaseService: PhaseService,
    private readonly propertyService: PropertyService,
    private readonly unitService: UnitService,
  ) {}

  @Post(':id/sync')
  @ApiOperation({ summary: 'Sync Now / Full Sync / Incremental Sync / Sync Selected Entities — a real sync run, never simulated.' })
  triggerSync(@Param('id', ParseIntPipe) id: number, @Body() dto: TriggerSyncDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.orchestrator.runSync(id, {
      syncType: dto.syncType,
      entityTypes: dto.entityTypes,
      triggerType: SyncTriggerType.MANUAL,
      triggeredByUserId: user?.sub,
    });
  }

  @Post('sync-executions/:executionId/retry-failed')
  @ApiOperation({ summary: 'Retry Failed Records — re-runs a full sync scoped to the entity types that had retryable failures.' })
  retryFailed(@Param('executionId', ParseIntPipe) executionId: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.orchestrator.retryFailedRecords(executionId, user?.sub);
  }

  @Get(':id/sync-executions')
  @ApiOperation({ summary: 'Sync history for one source — real executions only, never fabricated.' })
  listExecutions(@Param('id', ParseIntPipe) id: number, @Query() query: ListSyncExecutionsQueryDto) {
    return this.query.listExecutions(id, query);
  }

  @Get('sync-executions/:executionId')
  @ApiOperation({ summary: 'One sync execution\'s status and counts.' })
  getExecution(@Param('executionId', ParseIntPipe) executionId: number) {
    return this.query.getExecution(executionId);
  }

  @Get('sync-executions/:executionId/records')
  @ApiOperation({ summary: 'Per-record detail for one execution — failed/conflict records included.' })
  listRecords(@Param('executionId', ParseIntPipe) executionId: number, @Query() query: ListSyncRecordResultsQueryDto) {
    return this.query.listRecordResults(executionId, query);
  }

  @Post('sync-records/:recordId/resolve-conflict')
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
      case MappedEntityType.DEVELOPMENT: return this.developmentService.update(ccbEntityId, fields, undefined, actor);
      case MappedEntityType.PHASE: return this.phaseService.update(ccbEntityId, fields, undefined, actor);
      case MappedEntityType.PROPERTY: return this.propertyService.update(ccbEntityId, fields, undefined, actor);
      case MappedEntityType.UNIT: return this.unitService.update(ccbEntityId, fields, undefined, actor);
      default: throw new BadRequestException(`Unknown entity type for record ${recordId}.`);
    }
  }
}
