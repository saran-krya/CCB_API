import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CommunityModule } from '../community/community.module';
import { LovModule } from '../lov/lov.module';
import { MeterModule } from '../meter/meter.module';
import { PropertyModule } from '../property/property.module';
import { RolePermissionsModule } from '../role-permissions/role-permissions.module';
import { UnitModule } from '../unit/unit.module';
import { GenericRestAdapter } from './adapters/generic-rest.adapter';
import { MockAdapter } from './adapters/mock.adapter';
import { ApiDefinitionService } from './api-definition/api-definition.service';
import { ApiDiscoveryController } from './discovery/api-discovery.controller';
import { ApiDiscoveryService } from './discovery/api-discovery.service';
import { EntityDiscoveryService } from './discovery/entity-discovery.service';
import { EntitySourceMapping } from './entities/entity-source-mapping.entity';
import { ExternalValueIssue } from './entities/external-value-issue.entity';
import { ExternalValueMapping } from './entities/external-value-mapping.entity';
import { IntegrationSource } from './entities/integration-source.entity';
import { IntegrationSourceApiDefinition } from './entities/integration-source-api-definition.entity';
import { MeterAssignmentReview } from './entities/meter-assignment-review.entity';
import { MeterSyncReview } from './entities/meter-sync-review.entity';
import { SyncFailedRecord } from './entities/sync-failed-record.entity';
import { SyncExecution } from './entities/sync-execution.entity';
import { SyncRecordResult } from './entities/sync-record-result.entity';
import { SyncSourceLock } from './entities/sync-source-lock.entity';
import { WebhookEvent } from './entities/webhook-event.entity';
import { IntegrationAccessService } from './integration-access.service';
import { IntegrationSourceController } from './integration-source.controller';
import { IntegrationSourceService } from './integration-source.service';
import { BUILT_IN_PROVIDER_PROFILES } from './provider-profile/built-in-profiles';
import { IntegrationProviderProfileController } from './provider-profile/provider-profile.controller';
import { PROVIDER_PROFILES, ProviderProfileRegistry } from './provider-profile/provider-profile.registry';
import { SyncContractService } from './sync-contract/sync-contract.service';
import { MasterDataAdoptionService } from './master-data/master-data-adoption.service';
import { MasterDataLifecycleService } from './master-data/master-data-lifecycle.service';
import { MeterSyncReviewService } from './sync/meter-sync-review.service';
import { SyncController } from './sync/sync.controller';
import { SyncFailedRecordService } from './sync/sync-failed-record.service';
import { SyncLockService } from './sync/sync-lock.service';
import { SyncOrchestratorService } from './sync/sync-orchestrator.service';
import { SyncQueryService } from './sync/sync-query.service';
import { SyncRetentionService } from './sync/sync-retention.service';
import { SyncSchedulerService } from './sync/sync-scheduler.service';
import { SyncWebhookController } from './sync/sync-webhook.controller';
import { ParentResolutionService } from './parent-resolution/parent-resolution.service';
import { FileImportController } from './file-import/file-import.controller';
import { FileImportService } from './file-import/file-import.service';
import { ExternalValueMappingController } from './value-mapping/external-value-mapping.controller';
import { ExternalValueMappingService } from './value-mapping/external-value-mapping.service';
import { Community } from '../community/entities/community.entity';
import { Property } from '../property/entities/property.entity';
import { Unit } from '../unit/entities/unit.entity';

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
    // Community / Property / Unit are read and (for status only) written directly by the lifecycle and adoption steps; every other write to them goes through their services.
    TypeOrmModule.forFeature([IntegrationSource, IntegrationSourceApiDefinition, EntitySourceMapping, SyncExecution, SyncRecordResult, SyncSourceLock, SyncFailedRecord, WebhookEvent, MeterSyncReview, MeterAssignmentReview, ExternalValueMapping, ExternalValueIssue, Community, Property, Unit]),
    CommunityModule,
    // the managed lists (LOV): a source's words for a meter's type / size / communication type / unit are resolved to CCB list codes (value-mapping/)
    LovModule,
    PropertyModule,
    UnitModule,
    // the meter inventory's sync handlers (and nothing else of the meter module): the engine writes meter master data only through them
    MeterModule,
    // IntegrationAccessService reads the caller's live permission set (what the caller may do to a source's connection and to its business settings).
    RolePermissionsModule,
  ],
  controllers: [IntegrationSourceController, IntegrationProviderProfileController, ApiDiscoveryController, SyncController, FileImportController, SyncWebhookController, ExternalValueMappingController],
  providers: [
    IntegrationSourceService,
    IntegrationAccessService,
    // The Provider Profile Registry (docs/PROVIDER_PROFILES.md): which providers exist, which can run, and the request the one REST engine sends for each.
    { provide: PROVIDER_PROFILES, useValue: BUILT_IN_PROVIDER_PROFILES },
    ProviderProfileRegistry,
    SyncContractService,
    // The API definitions a source saves for itself (api-definition/): loaded over its provider profile at run time, so every consumer of the request builder executes them.
    ApiDefinitionService,
    // API discovery: what a provider's published OpenAPI / Swagger document states (read-only; discovery/).
    ApiDiscoveryService,
    EntityDiscoveryService,
    GenericRestAdapter,
    MockAdapter,
    SyncOrchestratorService,
    SyncLockService,
    SyncFailedRecordService,
    MasterDataAdoptionService,
    MasterDataLifecycleService,
    SyncRetentionService,
    SyncQueryService,
    SyncSchedulerService,
    MeterSyncReviewService,
    ExternalValueMappingService,
    // The one place a synchronized record's parent is found — in the running source's OWN identity records (parent-resolution/).
    ParentResolutionService,
    // The second way records reach CCB: an uploaded CSV / Excel file, read and handed to the same engine (file-import/).
    FileImportService,
  ],
  exports: [IntegrationSourceService, SyncOrchestratorService, ProviderProfileRegistry, ApiDefinitionService],
})
export class IntegrationModule {}
