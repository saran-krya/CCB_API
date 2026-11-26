import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CommunityModule } from '../community/community.module';
import { PropertyModule } from '../property/property.module';
import { RolePermissionsModule } from '../role-permissions/role-permissions.module';
import { UnitModule } from '../unit/unit.module';
import { GenericRestAdapter } from './adapters/generic-rest.adapter';
import { MockAdapter } from './adapters/mock.adapter';
import { EntitySourceMapping } from './entities/entity-source-mapping.entity';
import { IntegrationSource } from './entities/integration-source.entity';
import { SyncExecution } from './entities/sync-execution.entity';
import { SyncRecordResult } from './entities/sync-record-result.entity';
import { SyncSourceLock } from './entities/sync-source-lock.entity';
import { WebhookEvent } from './entities/webhook-event.entity';
import { IntegrationAccessService } from './integration-access.service';
import { IntegrationSourceController } from './integration-source.controller';
import { IntegrationSourceService } from './integration-source.service';
import { SyncController } from './sync/sync.controller';
import { SyncOrchestratorService } from './sync/sync-orchestrator.service';
import { SyncQueryService } from './sync/sync-query.service';
import { SyncSchedulerService } from './sync/sync-scheduler.service';
import { SyncWebhookController } from './sync/sync-webhook.controller';

/**
 * Phase 1 ("Source/Status Foundation") + Phase 2 ("Integration Synchronization Engine") — see
 * docs/SOURCE_REGISTRY_FOUNDATION.md. Imports all five hierarchy modules directly (not just `UnitModule`,
 * whose own import chain reaches the other four transitively) because NestJS does not re-export an imported
 * module's providers unless that module explicitly lists it under its OWN `exports` — none of the five do, so
 * each must be imported here by name to inject its service. This creates no cycle: Integration is a new leaf
 * consumer none of the five import back.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([IntegrationSource, EntitySourceMapping, SyncExecution, SyncRecordResult, SyncSourceLock, WebhookEvent]),
    CommunityModule,
    PropertyModule,
    UnitModule,
    // IntegrationAccessService reads the caller's live permission set (what the caller may do to a source's connection and to its business settings).
    RolePermissionsModule,
  ],
  controllers: [IntegrationSourceController, SyncController, SyncWebhookController],
  providers: [
    IntegrationSourceService,
    IntegrationAccessService,
    GenericRestAdapter,
    MockAdapter,
    SyncOrchestratorService,
    SyncQueryService,
    SyncSchedulerService,
  ],
  exports: [IntegrationSourceService, SyncOrchestratorService],
})
export class IntegrationModule {}
