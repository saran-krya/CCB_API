import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { STALE_LOCK_MS, SyncOrchestratorService } from './sync-orchestrator.service';
import { MockAdapter } from '../adapters/mock.adapter';
import { GenericRestAdapter } from '../adapters/generic-rest.adapter';
import { IntegrationSourceType } from '../entities/integration-source.entity';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { SyncExecutionStatus, SyncTriggerType, SyncType } from '../entities/sync-execution.entity';
import { SyncRecordAction } from '../entities/sync-record-result.entity';
import { encryptSecret } from '../../../common/utils/encryption.util';
import { parsePage } from '../adapters/profile-response';
import { BUILT_IN_PROVIDER_PROFILES, ccbContractEntity } from '../provider-profile/built-in-profiles';
import { PROFILE_LIMITS } from '../provider-profile/provider-profile.constants';
import { ProviderProfileRegistry } from '../provider-profile/provider-profile.registry';
import type { ProviderProfile } from '../provider-profile/provider-profile.types';
import { fakeAdoption, fakeDataSource, fakeExecutionsRepo, fakeFailedRecords, fakeHierarchyService, fakeLifecycle, fakeMappingsRepo, fakeMeterHandler, fakeRepo, fakeReviewService, fakeSourceLocksRepo, fakeValueMappings, realLockService } from './testing/sync-test-doubles';
import { buildParentResolutionService } from '../parent-resolution/testing/parent-resolution-test-doubles';

describe('SyncOrchestratorService (Phase 2 — Integration Synchronization Engine)', () => {
  let sources: ReturnType<typeof fakeRepo<any>>;
  let mappings: ReturnType<typeof fakeMappingsRepo>;
  let executions: ReturnType<typeof fakeExecutionsRepo>;
  let recordResults: ReturnType<typeof fakeRepo<any>>;
  let sourceLocks: ReturnType<typeof fakeSourceLocksRepo>;
  let communities: ReturnType<typeof fakeHierarchyService>;
  let properties: ReturnType<typeof fakeHierarchyService>;
  let units: ReturnType<typeof fakeHierarchyService>;
  let masterMeters: ReturnType<typeof fakeMeterHandler>;
  let subMeters: ReturnType<typeof fakeMeterHandler>;
  let reviews: ReturnType<typeof fakeReviewService>;
  let failedRecords: ReturnType<typeof fakeFailedRecords>;
  let adoption: ReturnType<typeof fakeAdoption>;
  let lifecycle: ReturnType<typeof fakeLifecycle>;
  let dataSource: ReturnType<typeof fakeDataSource>;
  let service: SyncOrchestratorService;
  /** The orchestrator over the shared fakes, on a registry of the test's choosing. */
  const build = (registry: ProviderProfileRegistry = new ProviderProfileRegistry()): SyncOrchestratorService =>
    new SyncOrchestratorService(
      sources as never, mappings as never, executions as never, recordResults as never,
      realLockService(sourceLocks, executions), failedRecords as never, adoption as never, lifecycle as never, dataSource as never,
      restAdapter, new MockAdapter(),
      communities as never, properties as never, units as never,
      masterMeters as never, subMeters as never, reviews as never,
      registry, fakeValueMappings() as never, buildParentResolutionService({ mappings, sources }).service,
    );
  let restAdapter: GenericRestAdapter;
  let originalKey: string | undefined;

  beforeAll(() => {
    originalKey = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64');
  });
  afterAll(() => {
    if (originalKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = originalKey;
  });

  const makeSource = (overrides: Record<string, unknown> = {}) => ({
    id: 1,
    name: 'Mock Source',
    code: 'MOCK_1',
    sourceType: IntegrationSourceType.TEST_MOCK,
    enabled: true,
    supportedEntities: [MappedEntityType.COMMUNITY],
    fieldMapping: null,
    ownershipRules: null,
    syncFrequency: null,
    authConfigEncrypted: encryptSecret(JSON.stringify({ mockRecordCount: 3 })),
    lastSyncedAt: null,
    ...overrides,
  });

  beforeEach(() => {
    sources = fakeRepo();
    mappings = fakeMappingsRepo();
    executions = fakeExecutionsRepo();
    recordResults = fakeRepo();
    sourceLocks = fakeSourceLocksRepo();
    communities = fakeHierarchyService();
    properties = fakeHierarchyService();
    units = fakeHierarchyService();
    masterMeters = fakeMeterHandler(mappings);
    subMeters = fakeMeterHandler(mappings);
    reviews = fakeReviewService();
    failedRecords = fakeFailedRecords();
    adoption = fakeAdoption();
    lifecycle = fakeLifecycle();
    dataSource = fakeDataSource();

    restAdapter = new GenericRestAdapter();
    service = build();
  });

  describe('guard rails', () => {
    it('refuses to sync a disabled source', async () => {
      sources.save(makeSource({ enabled: false }));
      await expect(service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL })).rejects.toThrow(ConflictException);
    });

    it('refuses to sync the built-in Manual source', async () => {
      sources.save(makeSource({ sourceType: IntegrationSourceType.INTERNAL_MANUAL }));
      await expect(service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL })).rejects.toThrow(ConflictException);
    });

    it('refuses a source with no supported entities configured', async () => {
      sources.save(makeSource({ supportedEntities: [] }));
      await expect(service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL })).rejects.toThrow(BadRequestException);
    });

    it('prevents overlapping executions for the same source', async () => {
      // The real guard is the atomic SyncSourceLock claim (see fakeSourceLocksRepo), not a `findOne` against
      // SyncExecution rows -- a held lock is what an in-flight sync actually looks like, so that's what this
      // seeds directly rather than a RUNNING execution row (which `runClaimedSync` never checks for itself).
      sources.save(makeSource());
      await sourceLocks.insert({ sourceId: 1, lockedAt: new Date() });
      await expect(service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL })).rejects.toThrow(ConflictException);
    });

    it('throws NotFoundException for an unknown source', async () => {
      await expect(service.runSync(999, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL })).rejects.toThrow(NotFoundException);
    });
  });

  describe('13. Concurrent sync protection (SyncSourceLock)', () => {
    it('releases the lock after a successful sync, so a later sync for the same source is not blocked', async () => {
      sources.save(makeSource());

      await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });
      expect(sourceLocks._rows).toHaveLength(0); // released in the `finally`, not left behind

      await expect(service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL })).resolves.toBeDefined();
    });

    it('releases the lock even when the sync run itself throws, not only on success', async () => {
      sources.save(makeSource({ supportedEntities: [] })); // guaranteed to throw BadRequestException mid-runClaimedSync

      await expect(service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL })).rejects.toThrow(BadRequestException);

      expect(sourceLocks._rows).toHaveLength(0);
    });

    it('reclaims a lock abandoned by a crashed process once it is older than the stale threshold', async () => {
      sources.save(makeSource());
      await sourceLocks.insert({ sourceId: 1, lockedAt: new Date(Date.now() - STALE_LOCK_MS - 1000) });

      const execution = await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });

      expect(execution.status).toBe(SyncExecutionStatus.SUCCEEDED);
    });

    it('does NOT reclaim a lock that is held but not yet stale', async () => {
      sources.save(makeSource());
      await sourceLocks.insert({ sourceId: 1, lockedAt: new Date(Date.now() - 1000) }); // 1s old, nowhere near STALE_LOCK_MS

      await expect(service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL })).rejects.toThrow(ConflictException);
    });
  });

  describe('1. Initial full sync', () => {
    it('creates one CCB record per fetched external record, through the real hierarchy service', async () => {
      sources.save(makeSource({ supportedEntities: [MappedEntityType.COMMUNITY] }));

      const execution = await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });

      expect(execution.status).toBe(SyncExecutionStatus.SUCCEEDED);
      expect(execution.recordsCreated).toBe(3);
      expect(communities.createCalls).toHaveLength(3);
      expect(mappings._rows).toHaveLength(3);
      expect(mappings._rows[0].externalId).toBe('communities-0');
    });
  });

  describe('2. Incremental sync', () => {
    it('fetches nothing already-synced records would re-trigger, going only off the external clock', async () => {
      // overlapSeconds 0: the exact boundary (the default window reaches 5 minutes further back — see the overlap tests below)
      sources.save(makeSource({ supportedEntities: [MappedEntityType.COMMUNITY], connectorSettings: { overlapSeconds: 0 } }));
      await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });

      const second = await service.runSync(1, { syncType: SyncType.INCREMENTAL, triggerType: SyncTriggerType.MANUAL });

      // updatedSince becomes exactly the LATEST externally-timestamped record's own moment (the ">="
      // boundary is inclusive so that record is never permanently missed by a future incremental run) --
      // every EARLIER record is correctly excluded from the fetch entirely, not merely skipped after
      // fetching. Only the boundary record itself comes back, and it is unchanged -> skipped via its hash.
      expect(second.recordsFetched).toBe(1);
      expect(second.recordsCreated).toBe(0);
      expect(second.recordsSkipped).toBe(1);
    });
  });

  describe('3. Repeated records without duplicates', () => {
    it('running a full sync twice never creates a second CCB record for the same external id', async () => {
      sources.save(makeSource({ supportedEntities: [MappedEntityType.COMMUNITY] }));

      await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });
      const second = await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });

      expect(communities.createCalls).toHaveLength(3); // still just the first run's three
      expect(second.recordsCreated).toBe(0);
      expect(second.recordsSkipped).toBe(3);
      expect(mappings._rows).toHaveLength(3);
    });
  });

  describe('4. Parent-child hierarchy validation', () => {
    it('rejects a Property record whose parent Community the source has not sent', async () => {
      sources.save(makeSource({ supportedEntities: [MappedEntityType.PROPERTY] }));

      const execution = await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });

      expect(execution.recordsFailed).toBe(3);
      expect(execution.recordsCreated).toBe(0);
      expect(properties.createCalls).toHaveLength(0);
      const failedResult = recordResults._rows.find((r: any) => r.action === SyncRecordAction.FAILED);
      expect(failedResult.errorMessage).toMatch(/was not found among the communities/);
      // Retryable: this is a SEQUENCING problem, not bad data -- the exact same record succeeds once its
      // parent is synced, with no change to the external payload at all (see "Failed-record retry" below).
      expect(failedResult.retryable).toBe(true);
    });

    it('succeeds once the parent Community is synced first (hierarchy order, not request order)', async () => {
      sources.save(makeSource({ supportedEntities: [MappedEntityType.PROPERTY, MappedEntityType.COMMUNITY] }));

      // Requested in the "wrong" order -- the orchestrator must still process Community before Property.
      const execution = await service.runSync(1, {
        syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL,
        entityTypes: [MappedEntityType.PROPERTY, MappedEntityType.COMMUNITY],
      });

      expect(execution.recordsFailed).toBe(0);
      expect(communities.createCalls).toHaveLength(3);
      expect(properties.createCalls).toHaveLength(3);
      expect(properties.createCalls[0].communityId).toBe(communities.rows[1].id);
    });
  });

  describe('5. Unauthorized field update rejection', () => {
    it('never writes a field outside OWNABLE_FIELDS_BY_ENTITY even if ownershipRules somehow named one', async () => {
      // ownershipRules is validated at the IntegrationSourceService layer, but the orchestrator intersects
      // against the hard allow-list independently -- defense in depth, not trusting a single checkpoint.
      // 'communityCode' is included so creation can actually succeed; 'status' is the one under test, and 'businessCode' names a field no community has any more.
      sources.save(makeSource({
        supportedEntities: [MappedEntityType.COMMUNITY],
        ownershipRules: { [MappedEntityType.COMMUNITY]: ['name', 'communityCode', 'status', 'businessCode'] },
      }));

      await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });

      expect(communities.createCalls[0]).not.toHaveProperty('status');
      expect(communities.createCalls[0]).not.toHaveProperty('businessCode'); // no generic business code exists to write, however a saved list names it
      expect(communities.createCalls[0]).toHaveProperty('communityCode', 'MOCK-COM-0'); // the code the source sent, as sent
      expect(communities.createCalls[0]).toHaveProperty('name');
    });

    it('only applies fields this source is actually configured to own, leaving others untouched on update', async () => {
      sources.save(makeSource({
        supportedEntities: [MappedEntityType.COMMUNITY],
        ownershipRules: { [MappedEntityType.COMMUNITY]: ['name'] }, // NOT 'communityCode' or 'description'
      }));
      const ccbId = communities.seed({ name: 'Old Name', communityCode: 'OLD_CODE', description: 'Untouched' });
      await mappings.save({ entityType: MappedEntityType.COMMUNITY, entityId: ccbId, source: sources._rows[0], externalId: 'communities-0', lastSyncedAt: new Date(), syncHash: 'stale', externalUpdatedAt: null });

      await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });

      // the rules name only 'name': nothing else is written — not the code either, which is an ordinary ownable field
      expect(communities.updateCalls[0].dto).toEqual({ name: 'Mock communities 0' });
      expect(communities.rows[ccbId].description).toBe('Untouched');
      expect(communities.rows[ccbId].communityCode).toBe('OLD_CODE');
    });
  });

  describe('6. Conflicting source updates', () => {
    it('does not apply a field two enabled sources both own when their values disagree, and records the conflict', async () => {
      // mockRecordCount: 1 -- scoped to exactly the one record this test is about; otherwise communities-1/2
      // would ALSO be fetched and (with no 'code' in ownershipRules) fail creation, muddying recordsFailed.
      const oneRecordConfig = JSON.stringify({ mockRecordCount: 1 });
      sources.save(makeSource({ id: 1, code: 'SOURCE_A', ownershipRules: { [MappedEntityType.COMMUNITY]: ['name'] }, authConfigEncrypted: encryptSecret(oneRecordConfig) }));
      sources.save(makeSource({ id: 2, code: 'SOURCE_B', ownershipRules: { [MappedEntityType.COMMUNITY]: ['name'] }, authConfigEncrypted: encryptSecret(oneRecordConfig) }));

      const ccbId = communities.seed({ name: 'Name From B' });
      await mappings.save({ entityType: MappedEntityType.COMMUNITY, entityId: ccbId, source: sources._rows[0], externalId: 'communities-0', lastSyncedAt: new Date(), syncHash: 'stale', externalUpdatedAt: null });
      await mappings.save({ entityType: MappedEntityType.COMMUNITY, entityId: ccbId, source: sources._rows[1], externalId: 'communities-0', lastSyncedAt: new Date(), syncHash: 'different-stale', externalUpdatedAt: null });

      // Source A's own incoming value ("Mock communities 0") disagrees with CCB's current value ("Name From
      // B"), and Source B is ALSO configured to own "name" -> conflict, not a silent overwrite.
      const execution = await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });

      expect(communities.updateCalls[0]?.dto?.name).toBeUndefined();
      expect(communities.rows[ccbId].name).toBe('Name From B'); // unapplied, never silently overwritten
      const conflictResult = recordResults._rows.find((r: any) => r.action === SyncRecordAction.CONFLICT);
      expect(conflictResult).toBeDefined();
      expect(conflictResult.conflictDetails[0]).toMatchObject({ field: 'name', ccbValue: 'Name From B', externalValue: 'Mock communities 0', conflictingSourceId: 2 });
      expect(conflictResult.conflictResolution).toBe('pending');
      expect(execution.recordsFailed).toBe(0); // a conflict is not a failure
    });

    it('applies the field normally when no OTHER enabled source also owns it', async () => {
      sources.save(makeSource({ ownershipRules: { [MappedEntityType.COMMUNITY]: ['name'] } }));
      const ccbId = communities.seed({ name: 'Old Name' });
      await mappings.save({ entityType: MappedEntityType.COMMUNITY, entityId: ccbId, source: sources._rows[0], externalId: 'communities-0', lastSyncedAt: new Date(), syncHash: 'stale', externalUpdatedAt: null });

      await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });

      expect(communities.rows[ccbId].name).toBe('Mock communities 0');
      expect(recordResults._rows.some((r: any) => r.action === SyncRecordAction.CONFLICT)).toBe(false);
    });
  });

  describe('8. Manual Sync Now / Sync Selected Entities', () => {
    it('syncs only the entity types explicitly requested, ignoring the rest of supportedEntities', async () => {
      sources.save(makeSource({ supportedEntities: [MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY] }));

      await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL, entityTypes: [MappedEntityType.COMMUNITY] });

      expect(communities.createCalls).toHaveLength(3);
      expect(properties.createCalls).toHaveLength(0);
    });

    it('never syncs an entity type outside supportedEntities, even if explicitly requested', async () => {
      sources.save(makeSource({ supportedEntities: [MappedEntityType.COMMUNITY] }));

      await expect(service.runSync(1, {
        syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL, entityTypes: [MappedEntityType.UNIT],
      })).rejects.toThrow(BadRequestException);
      expect(units.createCalls).toHaveLength(0);
    });

    it('records who triggered a manual sync', async () => {
      sources.save(makeSource());
      const execution = await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL, triggeredByUserId: 42 });
      expect(execution.triggeredBy).toBe(42);
      expect(execution.triggerType).toBe(SyncTriggerType.MANUAL);
    });
  });

  describe('9. Failed-record retry', () => {
    it('retryFailedRecords re-runs only the entity types that had retryable failures, and clears them on success', async () => {
      sources.save(makeSource({ supportedEntities: [MappedEntityType.PROPERTY] }));
      const first = await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });
      expect(first.recordsFailed).toBe(3); // no Community synced yet -> every Property fails

      // retryFailedRecords deliberately re-runs only the entity types that actually HAD failures
      // (Property) -- it is not transitively parent-aware, so the admin's own real workflow is to sync
      // the missing parent FIRST (a separate, explicit action), then retry. Reconfiguring supportedEntities
      // alone would not have created the Community mappings Property needs -- an explicit sync run does.
      sources.save(makeSource({ supportedEntities: [MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY] }));
      await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL, entityTypes: [MappedEntityType.COMMUNITY] });
      const retried = await service.retryFailedRecords(first.id, 7);

      expect(retried.triggerType).toBe(SyncTriggerType.MANUAL);
      expect(retried.recordsFailed).toBe(0);
      expect(properties.createCalls).toHaveLength(3);
    });

    it('refuses to retry an execution with no retryable failed records', async () => {
      sources.save(makeSource());
      const execution = await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });
      await expect(service.retryFailedRecords(execution.id)).rejects.toThrow(BadRequestException);
    });
  });

  describe('10. Disabled integration source', () => {
    it('a source disabled mid-flight cannot be synced on the next attempt', async () => {
      sources.save(makeSource({ enabled: false }));
      await expect(service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL })).rejects.toThrow(ConflictException);
      expect(communities.createCalls).toHaveLength(0);
    });
  });

  describe('11. Interrupted and resumed sync (checkpointing)', () => {
    it('persists a per-entity-type checkpoint only after each page is fully processed', async () => {
      sources.save(makeSource({ supportedEntities: [MappedEntityType.COMMUNITY], authConfigEncrypted: encryptSecret(JSON.stringify({ mockRecordCount: 3 })) }));

      const execution = await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });

      expect(execution.checkpoint).toHaveProperty(MappedEntityType.COMMUNITY);
      expect((execution.checkpoint![MappedEntityType.COMMUNITY] as { cursor: string | null }).cursor).toBeNull(); // fully drained in one page (pageSize 100 > 3 records)
    });
  });

  describe('12. Validation failures do not abort the whole batch', () => {
    it('one invalid record fails on its own; every other record in the same page still succeeds', async () => {
      sources.save(makeSource({
        supportedEntities: [MappedEntityType.COMMUNITY],
        authConfigEncrypted: encryptSecret(JSON.stringify({ mockRecordCount: 3, mockInvalidExternalIds: ['communities-1'] })),
      }));

      const execution = await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });

      expect(execution.recordsCreated).toBe(2);
      expect(execution.recordsFailed).toBe(1);
      expect(execution.status).toBe(SyncExecutionStatus.PARTIALLY_FAILED);
      const failed = recordResults._rows.find((r: any) => r.action === SyncRecordAction.FAILED);
      expect(failed.externalId).toBe('communities-1');
      expect(failed.retryable).toBe(false); // missing required fields -- will fail identically every time
    });
  });

  describe('existing CCB regression — a sync source is never a path to touching an unrelated source\'s data', () => {
    it('two independent sources never see or affect each other\'s mappings', async () => {
      sources.save(makeSource({ id: 1, code: 'SOURCE_A' }));
      sources.save(makeSource({ id: 2, code: 'SOURCE_B' }));

      await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });
      await service.runSync(2, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });

      expect(communities.createCalls).toHaveLength(6); // 3 from each source -- no shared-mapping dedup across different sources
      expect(mappings._rows.filter((m: any) => m.source.id === 1)).toHaveLength(3);
      expect(mappings._rows.filter((m: any) => m.source.id === 2)).toHaveLength(3);
    });
  });

  describe('meter master data — Meter is a first-class entity of the sync (inventory only, never an installation)', () => {
    const MM = MappedEntityType.MASTER_METER;
    const SM = MappedEntityType.SUB_METER;
    const meterConfig = (extra: Record<string, unknown> = {}) => encryptSecret(JSON.stringify({ mockEntityCounts: { master_meters: 3, sub_meters: 3, properties: 3 }, mockSpreadParents: true, ...extra }));
    const meterSource = (types: MappedEntityType[], overrides: Record<string, unknown> = {}) =>
      sources.save(makeSource({ supportedEntities: types, authConfigEncrypted: meterConfig(), ...overrides }));
    /** The parents a meter record points at are mapped already (an earlier sync of Property / Master meter): property ids 11.., master meter ids 21.. */
    const seedParents = async (type: MappedEntityType, firstId: number, count: number) => {
      for (let i = 0; i < count; i++) {
        await mappings.save({ entityType: type, entityId: firstId + i, source: sources._rows[0], externalId: `${type}-${i}`, lastSyncedAt: new Date(), syncHash: 'parent', externalUpdatedAt: null });
      }
    };
    const run = (options: Record<string, unknown> = {}) => service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL, ...options } as never);
    const ccbOriginCandidate = { kind: 'master', id: 99, code: 'MMT-000099', serialNumber: 'MOCK-MM-SN-1', status: 'active', origin: 'CCB', propertyName: 'Tower A', evidence: ['serial_number'], blocksCreate: true };

    it('creates a master meter per record, naming the source — unplaced, with no property — and applies nothing the source reported about location', async () => {
      await meterSource([MM]);
      await seedParents(MappedEntityType.PROPERTY,11, 3);

      const execution = await run();

      expect(execution.status).toBe(SyncExecutionStatus.SUCCEEDED);
      expect(execution.recordsCreated).toBe(3);
      expect(masterMeters.createCalls[0]).toMatchObject({ serialNumber: 'MOCK-MM-SN-0', meterMake: 'MockMake', meterType: 'thermal-energy', originSourceId: 1 });
      // a master meter is created UNPLACED: a sync gives it no property, whatever the provider says
      expect(masterMeters.createCalls[0]).not.toHaveProperty('propertyId');
      // a source never sets where a meter is or what state it is in
      for (const forbidden of ['propertyRef', 'status', 'unitId', 'unit', 'origin']) expect(masterMeters.createCalls[0]).not.toHaveProperty(forbidden);
      // the mock sends no masterMeterCode, so none is written — the record's id is not a code and there is no generic business code
      expect(masterMeters.createCalls[0]).not.toHaveProperty('businessCode');
      expect(masterMeters.createCalls[0]).not.toHaveProperty('masterMeterCode');
      const mapping = mappings._rows.find((m: any) => m.entityType === MM && m.externalId === 'master_meters-0');
      // nothing about a property is read, kept or applied for a master meter
      expect(mapping.externalContext).toBeNull();
      expect(mapping.syncHash).toEqual(expect.any(String));
    });

    it('creates a sub meter under its master meter with NO unit: the reported unit reference is only kept for review', async () => {
      await meterSource([SM]);
      await seedParents(MM, 21, 3);

      const execution = await run();

      expect(execution.recordsCreated).toBe(3);
      expect(subMeters.createCalls[0]).toMatchObject({ serialNumber: 'MOCK-SM-SN-0', masterMeterId: 21, originSourceId: 1, communicationType: 'm-bus' });
      for (const forbidden of ['unitRef', 'unitId', 'unit', 'floor', 'status', 'propertyId']) expect(subMeters.createCalls[0]).not.toHaveProperty(forbidden);
      const mapping = mappings._rows.find((m: any) => m.entityType === SM && m.externalId === 'sub_meters-0');
      expect(mapping.externalContext).toEqual({ floor: 1 });
    });

    it('runs Community -> Property -> Unit -> Master meter -> Sub meter whatever order they were asked for', async () => {
      await meterSource([SM, MM, MappedEntityType.UNIT, MappedEntityType.PROPERTY, MappedEntityType.COMMUNITY]);

      const execution = await run({ entityTypes: [SM, MM, MappedEntityType.UNIT, MappedEntityType.PROPERTY, MappedEntityType.COMMUNITY] });

      expect(execution.entityTypes).toEqual([MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY, MappedEntityType.UNIT, MM, SM]);
    });

    it('fails a meter whose parent has not been synced, as a sequencing problem a retry can fix', async () => {
      await meterSource([SM]); // no master meter mapped

      const execution = await run();

      expect(execution.recordsFailed).toBe(3);
      expect(subMeters.createCalls).toHaveLength(0);
      const failed = recordResults._rows.find((r: any) => r.action === SyncRecordAction.FAILED);
      expect(failed.errorMessage).toMatch(/master_meters.*was not found among the master meters/);
      expect(failed.retryable).toBe(true);
    });

    it('a full sync twice never creates a second meter, and an incremental sync only re-reads the newest record', async () => {
      await meterSource([MM], { connectorSettings: { overlapSeconds: 0 } });
      await seedParents(MappedEntityType.PROPERTY,11, 3);
      await run();

      const again = await run();
      expect(again.recordsCreated).toBe(0);
      expect(again.recordsSkipped).toBe(3);

      const incremental = await run({ syncType: SyncType.INCREMENTAL });
      expect(incremental.recordsFetched).toBe(1);
      expect(incremental.recordsSkipped).toBe(1);
      expect(masterMeters.createCalls).toHaveLength(3);
    });

    it('updates an already mapped meter with the fields the source owns, and nothing else', async () => {
      await meterSource([MM], { authConfigEncrypted: meterConfig({ mockEntityCounts: { master_meters: 1 } }) });
      const meterId = masterMeters.seed({ serialNumber: 'OLD-SERIAL', meterMake: 'OldMake', status: 'active', propertyId: 5 });
      await mappings.save({ entityType: MM, entityId: meterId, source: sources._rows[0], externalId: 'master_meters-0', lastSyncedAt: new Date(), syncHash: 'stale', externalUpdatedAt: null });

      const execution = await run();

      expect(execution.recordsUpdated).toBe(1);
      expect(masterMeters.updateCalls[0].dto).toMatchObject({ serialNumber: 'MOCK-MM-SN-0', meterMake: 'MockMake', meterModel: 'MM-1', meterType: 'thermal-energy' });
      expect(masterMeters.updateCalls[0].dto).not.toHaveProperty('propertyId');
      expect(masterMeters.updateCalls[0].dto).not.toHaveProperty('status');
      expect(masterMeters.rows[meterId]).toMatchObject({ status: 'active', propertyId: 5 }); // CCB's own fields are untouched
    });

    it('counts an update that changed nothing (CCB already held what the source sent) as skipped, not updated', async () => {
      await meterSource([MM], { authConfigEncrypted: meterConfig({ mockEntityCounts: { master_meters: 1 } }) });
      const meterId = masterMeters.seed({ serialNumber: 'OLD-SERIAL' });
      await mappings.save({ entityType: MM, entityId: meterId, source: sources._rows[0], externalId: 'master_meters-0', lastSyncedAt: new Date(), syncHash: 'stale', externalUpdatedAt: null });
      masterMeters.update.mockResolvedValueOnce({ id: meterId, changed: false, changedFields: [] });

      const execution = await run();

      expect(execution.recordsUpdated).toBe(0);
      expect(execution.recordsSkipped).toBe(1);
    });

    it('only writes the fields this source is configured to own', async () => {
      await meterSource([MM], { authConfigEncrypted: meterConfig({ mockEntityCounts: { master_meters: 1 } }), ownershipRules: { [MM]: ['serialNumber'] } });
      const meterId = masterMeters.seed({ serialNumber: 'OLD-SERIAL', meterMake: 'Untouched' });
      await mappings.save({ entityType: MM, entityId: meterId, source: sources._rows[0], externalId: 'master_meters-0', lastSyncedAt: new Date(), syncHash: 'stale', externalUpdatedAt: null });

      await run();

      // the rules name only the serial number: that is all that is written
      expect(masterMeters.updateCalls[0].dto).toEqual({ serialNumber: 'MOCK-MM-SN-0' });
      expect(masterMeters.rows[meterId].meterMake).toBe('Untouched');
    });

    it('records a field-ownership conflict on a meter two enabled sources both own, and applies nothing', async () => {
      const one = { authConfigEncrypted: meterConfig({ mockEntityCounts: { master_meters: 1 } }), ownershipRules: { [MM]: ['meterMake'] }, supportedEntities: [MM] };
      sources.save(makeSource({ id: 1, code: 'SOURCE_A', ...one }));
      sources.save(makeSource({ id: 2, code: 'SOURCE_B', ...one }));
      const meterId = masterMeters.seed({ meterMake: 'Make From B' });
      await mappings.save({ entityType: MM, entityId: meterId, source: sources._rows[0], externalId: 'master_meters-0', lastSyncedAt: new Date(), syncHash: 'stale', externalUpdatedAt: null });
      await mappings.save({ entityType: MM, entityId: meterId, source: sources._rows[1], externalId: 'master_meters-0', lastSyncedAt: new Date(), syncHash: 'other', externalUpdatedAt: null });

      const execution = await run();

      expect(masterMeters.updateCalls).toHaveLength(0);
      expect(masterMeters.rows[meterId].meterMake).toBe('Make From B');
      const conflict = recordResults._rows.find((r: any) => r.action === SyncRecordAction.CONFLICT);
      expect(conflict.conflictDetails[0]).toMatchObject({ field: 'meterMake', ccbValue: 'Make From B', externalValue: 'MockMake', conflictingSourceId: 2 });
      expect(execution.recordsFailed).toBe(0);
    });

    describe('a record that looks like a meter CCB already holds is never created, claimed or changed', () => {
      it('holds it for review (with the evidence), counts the run as not failed, and leaves the CCB meter alone', async () => {
        await meterSource([MM]);
        await seedParents(MappedEntityType.PROPERTY,11, 3);
        masterMeters.candidatesFor.set('MOCK-MM-SN-1', [ccbOriginCandidate]);

        const execution = await run();

        expect(execution.status).toBe(SyncExecutionStatus.SUCCEEDED);
        expect(execution.recordsCreated).toBe(2);
        expect(execution.recordsSkipped).toBe(1);
        expect(masterMeters.createCalls.map((c: any) => c.serialNumber)).toEqual(['MOCK-MM-SN-0', 'MOCK-MM-SN-2']);
        const held = recordResults._rows.find((r: any) => r.action === SyncRecordAction.REVIEW);
        expect(held).toMatchObject({ externalId: 'master_meters-1', ccbEntityId: null });
        expect(held.errorMessage).toMatch(/Possible duplicate of master meter MMT-000099.*same serial number.*nothing was created or changed/);
        expect(held.reviewId).toBe(reviews.rows[0].id);
        expect(reviews.rows[0]).toMatchObject({ status: 'pending', entityType: MM, externalId: 'master_meters-1', parentEntityId: null });
        expect(reviews.rows[0].payload).toMatchObject({ serialNumber: 'MOCK-MM-SN-1' });
        expect(reviews.rows[0].candidates[0]).toMatchObject({ id: 99, origin: 'CCB' });
        // nothing was mapped, and meter 99 was never written to
        expect(mappings._rows.some((m: any) => m.entityType === MM && m.externalId === 'master_meters-1')).toBe(false);
        expect(masterMeters.updateCalls.some((u: any) => u.id === 99)).toBe(false);
      });

      it('refreshes the same review on the next sync instead of adding a second one', async () => {
        await meterSource([MM]);
        await seedParents(MappedEntityType.PROPERTY,11, 3);
        masterMeters.candidatesFor.set('MOCK-MM-SN-1', [ccbOriginCandidate]);

        await run();
        await run();

        expect(reviews.rows).toHaveLength(1);
        expect(recordResults._rows.filter((r: any) => r.action === SyncRecordAction.REVIEW)).toHaveLength(2);
      });

      it('skips a record an administrator rejected, without touching the decision', async () => {
        await meterSource([MM]);
        await seedParents(MappedEntityType.PROPERTY,11, 3);
        masterMeters.candidatesFor.set('MOCK-MM-SN-1', [ccbOriginCandidate]);
        await run();
        reviews.rows[0].status = 'rejected';
        const createdBefore = masterMeters.createCalls.length;

        const execution = await run();

        expect(execution.recordsFailed).toBe(0);
        expect(masterMeters.createCalls).toHaveLength(createdBefore);
        expect(reviews.rows[0].status).toBe('rejected');
        const skipped = recordResults._rows.filter((r: any) => r.externalId === 'master_meters-1' && r.action === SyncRecordAction.SKIPPED).pop();
        expect(skipped.errorMessage).toMatch(/rejected/);
      });

      it('creates it normally once it no longer matches anything, and closes the pending review', async () => {
        await meterSource([MM]);
        await seedParents(MappedEntityType.PROPERTY,11, 3);
        masterMeters.candidatesFor.set('MOCK-MM-SN-1', [ccbOriginCandidate]);
        await run();
        masterMeters.candidatesFor.clear();

        const execution = await run();

        expect(execution.recordsCreated).toBe(1);
        expect(reviews.markCreatedIfPending).toHaveBeenCalledWith(1, MM, 'master_meters-1', expect.any(Number));
      });
    });

    it('never deletes a meter because the source stopped sending it', async () => {
      await meterSource([MM]);
      await seedParents(MappedEntityType.PROPERTY,11, 3);
      await run();
      const rowsBefore = Object.keys(masterMeters.rows).length;
      sources._rows[0].authConfigEncrypted = meterConfig({ mockEntityCounts: { master_meters: 1 } }); // the source now sends one of the three

      const execution = await run();

      expect(execution.recordsFailed).toBe(0);
      expect(Object.keys(masterMeters.rows)).toHaveLength(rowsBefore);
      expect(mappings._rows.filter((m: any) => m.entityType === MM)).toHaveLength(3);
      expect(Object.keys(masterMeters)).not.toEqual(expect.arrayContaining(['remove', 'delete', 'softRemove']));
    });

    it('one external id delivered twice (webhook) is one meter', async () => {
      await meterSource([MM]);
      await seedParents(MappedEntityType.PROPERTY,11, 1);
      const payload = { id: 'ext-1', parentId: 'properties-0', fields: { serialNumber: 'WH-1' } };

      await service.processWebhookEvent(1, MM, payload);
      const second = await service.processWebhookEvent(1, MM, payload);

      expect(masterMeters.createCalls).toHaveLength(1);
      expect(second.recordsSkipped).toBe(1);
    });

    describe('inventory only, one meter per external id, every write attributed to who really made it', () => {
      let pageSpy: jest.SpyInstance | undefined;
      afterEach(() => {
        pageSpy?.mockRestore();
        pageSpy = undefined;
      });
      /** The page the provider sends next, exactly as given (the mock adapter otherwise generates its own records). */
      const providerSends = (records: Array<{ id: string; fields: Record<string, unknown>; parentId: string; updatedAt?: Date }>) => {
        pageSpy = jest.spyOn(MockAdapter.prototype, 'fetchPage').mockResolvedValue({
          records: records.map((r) => ({ externalId: r.id, externalUpdatedAt: r.updatedAt, fields: r.fields, parentExternalId: r.parentId })),
          nextCursor: null,
          hasMore: false,
        });
      };
      const master = (id: string, fields: Record<string, unknown>, updatedAt?: Date) => ({ id, parentId: 'properties-0', fields, updatedAt });
      /** The duplicate probe as the real one answers it: a meter already in CCB with the same serial number, compared the way the database compares (case and runs of whitespace ignored), is a candidate. */
      const probeFindsSameSerial = () => {
        const key = (value: unknown) => String(value).replace(/\s+/g, ' ').trim().toUpperCase();
        masterMeters.findDuplicateCandidates.mockImplementation(async (fields: Record<string, unknown>) =>
          Object.values(masterMeters.rows)
            .filter((row: any) => key(row.serialNumber) === key(fields.serialNumber))
            .map((row: any) => ({ kind: 'master', id: row.id, code: null, serialNumber: row.serialNumber, status: 'active', origin: 'EXTERNAL', propertyName: null, evidence: ['serial_number'], blocksCreate: true })),
        );
      };
      const masterMappings = () => mappings._rows.filter((m: any) => m.entityType === MM);

      beforeEach(async () => {
        await meterSource([MM]);
        await seedParents(MappedEntityType.PROPERTY, 11, 1);
      });

      it('writes as the SYSTEM on a scheduled run — never as whoever last edited the source — and as the person on a manual run', async () => {
        sources._rows[0].updatedBy = 77; // the last person to edit the source is not the one acting when the scheduler runs it
        providerSends([master('m-1', { serialNumber: 'SN-1', meterMake: 'Acme' })]);

        await run({ triggerType: SyncTriggerType.SCHEDULED });

        expect(masterMeters.create).toHaveBeenCalledTimes(1);
        expect(masterMeters.create.mock.calls[0][1]).toBeUndefined(); // no person's id travels with the write
        expect(masterMeters.create.mock.calls[0][2]).toEqual({ kind: 'system' });

        providerSends([master('m-1', { serialNumber: 'SN-1', meterMake: 'Changed' })]);
        await run({ triggeredByUserId: 5 });

        expect(masterMeters.update.mock.calls[0][3]).toEqual({ kind: 'user', id: 5, roleNames: [] });
      });

      it('a sub meter that names a unit, a floor and an install date stays in stock: the report is kept as reference, and nothing is assigned, installed or commissioned', async () => {
        sources._rows[0].supportedEntities = [SM];
        await seedParents(MM, 21, 1);
        providerSends([
          { id: 's-1', parentId: 'master_meters-0', fields: { serialNumber: 'SUB-1', unitRef: 'U-12', floor: 3, location: 'Plant room 2', installationDate: '2026-01-01', initialReading: 100, commissioningDate: '2026-01-01', status: 'active' } },
        ]);

        const execution = await run();

        expect(execution.recordsCreated).toBe(1);
        const created = subMeters.createCalls[0];
        for (const forbidden of ['unitRef', 'unitId', 'unit', 'floor', 'location', 'installationDate', 'initialReading', 'commissioningDate', 'status']) expect(created).not.toHaveProperty(forbidden);
        // what the provider said about where the meter is, and when, is kept beside the mapping to be read — and applied to nothing
        expect(mappings._rows.find((m: any) => m.entityType === SM).externalContext).toEqual({ floor: 3, location: 'Plant room 2', installationDate: '2026-01-01', initialReading: 100 });
        // the engine never even asked the database about the assignment tables
        expect(dataSource.query.mock.calls.filter(([sql]) => /meter_assignments|meter_installations/i.test(String(sql)))).toHaveLength(0);
      });

      it('creates a meter again whose linked CCB meter no longer exists: the SAME mapping row is pointed at the new meter — no review, no second mapping, no second meter', async () => {
        providerSends([master('m-1', { serialNumber: 'SN-1' })]);
        await run();
        const link = masterMappings()[0];
        delete masterMeters.rows[link.entityId]; // the meter was deleted in CCB; its mapping stayed

        const execution = await run();

        expect(masterMeters.createCalls).toHaveLength(2);
        expect(execution).toMatchObject({ recordsCreated: 1, recordsFailed: 0 });
        expect(reviews.rows).toHaveLength(0);
        expect(masterMappings()).toHaveLength(1);
        expect(masterMappings()[0]).toMatchObject({ id: link.id, externalId: 'm-1', sourceStatus: 'present' });
        expect(masterMappings()[0].entityId).not.toBe(link.entityId);
        expect(Object.keys(masterMeters.rows)).toHaveLength(1);
        const created = recordResults._rows.filter((r: any) => r.action === SyncRecordAction.CREATED).pop();
        expect(created.errorMessage).toContain(`The link to CCB record #${link.entityId} was stale`);
      });

      it('holds the recreated meter for review only when it looks like a meter CCB holds — the deleted link is then listed first as evidence, and the stale link stays for the decision to replace', async () => {
        providerSends([master('m-1', { serialNumber: 'SN-1' })]);
        await run();
        const link = masterMappings()[0];
        delete masterMeters.rows[link.entityId];
        masterMeters.seed({ serialNumber: 'SN-1' }); // another meter now holds the serial number
        probeFindsSameSerial();

        const execution = await run();

        expect(masterMeters.createCalls).toHaveLength(1);
        expect(execution.recordsCreated).toBe(0);
        expect(execution.recordsFailed).toBe(0);
        expect(reviews.rows).toHaveLength(1);
        expect(reviews.rows[0].candidates[0]).toMatchObject({ id: link.entityId, status: 'deleted', evidence: ['linked_meter_deleted'], blocksCreate: false });
        expect(masterMappings()).toHaveLength(1);
        expect(masterMappings()[0].entityId).toBe(link.entityId);
      });

      it('applies a record sent twice once, and refuses an external id that arrives twice with different data', async () => {
        providerSends([
          master('m-1', { serialNumber: 'SN-1' }),
          master('m-1', { serialNumber: 'SN-1' }),
          master('m-2', { serialNumber: 'SN-2' }),
          master('m-2', { serialNumber: 'SN-3' }),
        ]);

        const execution = await run();

        expect(masterMeters.createCalls.map((c: any) => c.serialNumber)).toEqual(['SN-1']); // neither m-2 was applied
        expect(execution.recordsCreated).toBe(1);
        expect(execution.recordsSkipped).toBe(1);
        expect(execution.recordsFailed).toBe(2);
        const failed = recordResults._rows.filter((r: any) => r.action === SyncRecordAction.FAILED);
        expect(failed.map((r: any) => r.retryable)).toEqual([false, false]); // retrying cannot fix what the provider sent
        expect(failed[0].errorMessage).toMatch(/"m-2" appears 2 times.*different data/);
        expect(failedRecords._rows.some((r: any) => r.externalId === 'm-2' && r.retryable === false)).toBe(true);
      });

      it('two external ids carrying the same serial number never become two meters: the second waits for a person and nothing is created for it', async () => {
        probeFindsSameSerial();
        providerSends([master('m-1', { serialNumber: 'SN 001' }), master('m-2', { serialNumber: ' sn  001 ' })]);

        const execution = await run();

        expect(execution.recordsCreated).toBe(1);
        expect(execution.recordsSkipped).toBe(1);
        expect(masterMeters.createCalls).toHaveLength(1);
        expect(reviews.rows).toHaveLength(1);
        expect(reviews.rows[0]).toMatchObject({ externalId: 'm-2', status: 'pending' });
        expect(masterMappings().map((m: any) => m.externalId)).toEqual(['m-1']);
      });

      it('a failure between creating a meter and writing its mapping leaves no meter behind, and the next run creates it exactly once', async () => {
        providerSends([master('m-1', { serialNumber: 'SN-1' })]);
        mappings.save.mockImplementationOnce(async () => {
          throw new Error('the connection dropped while the mapping was written');
        });

        const broken = await run();

        expect(broken.recordsFailed).toBe(1);
        expect(broken.recordsCreated).toBe(0);
        expect(Object.keys(masterMeters.rows)).toHaveLength(0); // rolled back with the mapping: no unmapped meter
        expect(masterMappings()).toHaveLength(0);
        expect(failedRecords._rows[0]).toMatchObject({ externalId: 'm-1', retryable: true });

        const again = await run();

        expect(again.recordsCreated).toBe(1);
        expect(Object.keys(masterMeters.rows)).toHaveLength(1);
        expect(masterMappings()).toHaveLength(1);
        expect(failedRecords._rows).toHaveLength(0); // the retry queue entry is cleared once it worked
      });

      it('compares the provider\'s version to the millisecond: an earlier fraction of the same second is stale, a later one is applied', async () => {
        providerSends([master('m-1', { serialNumber: 'SN-1', meterMake: 'First' }, new Date('2026-11-30T10:00:00.500Z'))]);
        await run();
        const id = masterMappings()[0].entityId;

        providerSends([master('m-1', { serialNumber: 'SN-1', meterMake: 'Stale' }, new Date('2026-11-30T10:00:00.250Z'))]);
        const stale = await run();

        expect(stale.recordsSkipped).toBe(1);
        expect(stale.recordsUpdated).toBe(0);
        expect(masterMeters.rows[id].meterMake).toBe('First');
        expect(recordResults._rows.filter((r: any) => r.action === SyncRecordAction.SKIPPED).pop().errorMessage).toMatch(/Older than the version CCB already holds/);

        providerSends([master('m-1', { serialNumber: 'SN-1', meterMake: 'Newer' }, new Date('2026-11-30T10:00:00.750Z'))]);
        const newer = await run();

        expect(newer.recordsUpdated).toBe(1);
        expect(masterMeters.rows[id].meterMake).toBe('Newer');
      });

      it('refuses a value of the wrong type with the field named BEFORE it looks for duplicates, so it fails instead of waiting in the review queue', async () => {
        masterMeters.candidatesFor.set('SN-1', [ccbOriginCandidate]); // it would be held if it got as far as the probe
        providerSends([master('m-1', { serialNumber: 'SN-1', meterMake: { brand: 'Acme' } })]);

        const execution = await run();

        expect(execution.recordsFailed).toBe(1);
        expect(masterMeters.findDuplicateCandidates).not.toHaveBeenCalled();
        expect(reviews.rows).toHaveLength(0);
        expect(masterMeters.createCalls).toHaveLength(0);
        const failed = recordResults._rows.find((r: any) => r.action === SyncRecordAction.FAILED);
        expect(failed.retryable).toBe(false);
        expect(failed.errorMessage).toMatch(/meterMake/);
      });
    });

    describe('sync preview and retry of one record', () => {
      let pageSpy: jest.SpyInstance | undefined;
      afterEach(() => {
        pageSpy?.mockRestore();
        pageSpy = undefined;
      });
      const providerSends = (records: Array<{ id: string; fields: Record<string, unknown>; parentId: string; updatedAt?: Date }>) => {
        pageSpy = jest.spyOn(MockAdapter.prototype, 'fetchPage').mockResolvedValue({
          records: records.map((r) => ({ externalId: r.id, externalUpdatedAt: r.updatedAt, fields: r.fields, parentExternalId: r.parentId })),
          nextCursor: null,
          hasMore: false,
        });
      };
      const master = (id: string, fields: Record<string, unknown>) => ({ id, parentId: 'properties-0', fields });
      const preview = (entityTypes: MappedEntityType[] = [MM]) => service.previewSync(1, { syncType: SyncType.FULL, entityTypes });
      const written = () => ({
        executions: executions._rows.length,
        results: recordResults._rows.length,
        mappings: mappings._rows.length,
        meters: Object.keys(masterMeters.rows).length,
        creates: masterMeters.createCalls.length,
        updates: masterMeters.updateCalls.length,
        locks: sourceLocks._rows.length,
        reviews: reviews.rows.length,
        queued: failedRecords._rows.length,
      });

      beforeEach(async () => {
        await meterSource([MM]);
        await seedParents(MappedEntityType.PROPERTY, 11, 1);
      });

      it('says what a first sync would do — and WRITES NOTHING: no run, no result, no mapping, no meter, no lock, no review, no queue entry', async () => {
        providerSends([master('m-1', { serialNumber: 'SN-1' }), master('m-2', { serialNumber: 'SN-2' })]);
        const before = written();

        const result = await preview();

        expect(result.totals).toEqual({ fetched: 2, create: 2, update: 0, skip: 0, conflict: 0, review: 0, failed: 0 });
        expect(result.entities[0]).toMatchObject({ entityType: MM, create: 2, truncated: false });
        expect(written()).toEqual(before);
        expect(masterMeters.validate).toHaveBeenCalled(); // it looked, it did not touch
      });

      it('after a sync it tells unchanged (skip), changed (update), held (review), refused (failed) and new (create) records apart, with the reason for each that needs a person', async () => {
        providerSends([
          master('m-1', { serialNumber: 'SN-1', meterMake: 'A' }),
          master('m-2', { serialNumber: 'SN-2', meterMake: 'A' }),
          master('m-3', { serialNumber: 'SN-3' }),
          master('m-7', { serialNumber: 'SN-7' }),
        ]);
        await run();
        delete masterMeters.rows[mappings._rows.find((m: any) => m.entityType === MM && m.externalId === 'm-3').entityId]; // someone deleted it in CCB
        masterMeters.candidatesFor.set('DUP', [ccbOriginCandidate]);
        providerSends([
          master('m-1', { serialNumber: 'SN-1', meterMake: 'A' }), // unchanged
          master('m-2', { serialNumber: 'SN-2', meterMake: 'B' }), // changed
          master('m-3', { serialNumber: 'SN-3' }), // its CCB meter is gone: a stale link — it would be created again
          master('m-4', { serialNumber: 'DUP' }), // looks like a meter CCB already holds
          master('m-5', { serialNumber: 'SN-5', meterMake: { brand: 'x' } }), // cannot be stored
          master('m-6', { serialNumber: 'SN-6' }), // new
          master('m-7', { serialNumber: '' }), // a blank serial number for a meter that has one
          master('m-8', { serialNumber: 'SN-8' }), master('m-8', { serialNumber: 'SN-8' }), // the same record twice
          master('m-9', { serialNumber: 'SN-9' }), master('m-9', { serialNumber: 'SN-9b' }), // one id, two stories
        ]);
        const before = written();

        const result = await preview();

        expect(result.totals).toEqual({ fetched: 11, create: 3, update: 1, skip: 2, conflict: 0, review: 1, failed: 4 });
        const reasons = Object.fromEntries(result.entities[0].samples.map((sample) => [sample.externalId, sample.reason]));
        expect(reasons['m-3']).toMatch(/no longer exists: it would be created again and the link repaired/);
        expect(reasons['m-4']).toMatch(/Possible duplicate of master meter MMT-000099/);
        expect(reasons['m-5']).toMatch(/meterMake/);
        expect(reasons['m-7']).toMatch(/blank serial number/);
        expect(reasons['m-9']).toMatch(/more than once.*different data/);
        expect(written()).toEqual(before);
      });

      it('a conflict is a record whose changed field another enabled source also owns with a different value', async () => {
        providerSends([master('m-1', { serialNumber: 'SN-1', meterMake: 'A' })]);
        await run();
        const meterId = mappings._rows.find((m: any) => m.entityType === MM && m.externalId === 'm-1').entityId;
        sources.save(makeSource({ id: 2, code: 'OTHER', supportedEntities: [MM], authConfigEncrypted: meterConfig() }));
        await mappings.save({ entityType: MM, entityId: meterId, source: sources._rows[1], externalId: 'x-1', lastSyncedAt: new Date(), syncHash: 'h', externalUpdatedAt: null });
        providerSends([master('m-1', { serialNumber: 'SN-1', meterMake: 'B' })]);

        const result = await preview();

        expect(result.totals).toMatchObject({ conflict: 1, update: 0 });
        expect(result.entities[0].samples[0]).toMatchObject({ action: 'conflict', externalId: 'm-1' });
      });

      it('reports the provider fields it would not use: not mapped, not a CCB field, kept for reference only, or a CCB field this source does not own', async () => {
        sources._rows[0].ownershipRules = { [MM]: ['serialNumber', 'meterMake'] };
        providerSends([master('m-1', { serialNumber: 'SN-1', colour: 'red', unitRef: 'U-1', meterModel: 'X' })]);

        const result = await preview();

        const rows = result.fieldUse.find((u) => u.entityType === MM)!.fields;
        expect(rows.map((r) => [r.field, r.kind])).toEqual([['colour', 'unmapped'], ['meterModel', 'ignored'], ['unitRef', 'unmapped']]);
        expect(rows.find((r) => r.field === 'meterModel')!.reason).toMatch(/does not own "meterModel"/);
      });

      it('a record whose parent is created by the very same sync counts as creatable (a property under a new community)', async () => {
        mappings._rows.length = 0; // a fresh source: nothing is mapped yet
        sources._rows[0].supportedEntities = [MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY, MappedEntityType.UNIT];
        sources._rows[0].authConfigEncrypted = encryptSecret(JSON.stringify({ mockRecordCount: 3 }));

        const result = await service.previewSync(1, { syncType: SyncType.FULL });

        expect(result.entities.map((e) => [e.entityType, e.create, e.failed])).toEqual([
          [MappedEntityType.COMMUNITY, 3, 0],
          [MappedEntityType.PROPERTY, 3, 0],
          [MappedEntityType.UNIT, 3, 0],
        ]);
        expect(communities.createCalls).toHaveLength(0);
      });

      it('a connection that cannot run is reported to the caller, not recorded as a failed run', async () => {
        sources._rows[0].authConfigEncrypted = 'not-a-valid-secret';
        const before = written();

        await expect(preview()).rejects.toThrow(BadRequestException);

        expect(written()).toEqual(before);
      });

      it('retries ONE record: only it is processed, the others are left exactly as they are, and it leaves the retry queue once it works', async () => {
        providerSends([master('m-1', { serialNumber: 'SN-1', meterMake: 'A' }), master('m-2', { serialNumber: 'SN-2', meterMake: { brand: 'x' } })]);
        await run();
        expect(failedRecords._rows.map((r: any) => r.externalId)).toEqual(['m-2']);
        const m1 = mappings._rows.find((m: any) => m.externalId === 'm-1').entityId;
        providerSends([master('m-1', { serialNumber: 'SN-1', meterMake: 'CHANGED' }), master('m-2', { serialNumber: 'SN-2', meterMake: 'B' })]);

        const execution = await service.retryRecord(1, MM, 'm-2', 5);

        expect(execution.recordsFetched).toBe(1);
        expect(execution.recordsCreated).toBe(1);
        expect(masterMeters.rows[m1].meterMake).toBe('A'); // m-1 changed at the provider but this retry never looked at it
        expect(failedRecords._rows).toHaveLength(0);
        expect(execution.triggeredBy).toBe(5);
      });

      it('retrying a record that is held for review looks again: once it no longer matches anything it is created and the review is closed', async () => {
        masterMeters.candidatesFor.set('SN-1', [ccbOriginCandidate]);
        providerSends([master('m-1', { serialNumber: 'SN-1' })]);
        await run();
        expect(reviews.rows).toHaveLength(1);
        masterMeters.candidatesFor.clear();

        const execution = await service.retryRecord(1, MM, 'm-1');

        expect(execution.recordsCreated).toBe(1);
        expect(reviews.markCreatedIfPending).toHaveBeenCalledWith(1, MM, 'm-1', expect.any(Number));
      });

      it('a retry of one record never judges what is missing from the listing: nothing else is touched', async () => {
        providerSends([master('m-1', { serialNumber: 'SN-1' }), master('m-2', { serialNumber: 'SN-2' })]);
        await run();
        const rowsBefore = JSON.stringify(mappings._rows.filter((m: any) => m.externalId !== 'm-2'));
        providerSends([master('m-2', { serialNumber: 'SN-2' })]); // m-1 is not in the listing any more

        await service.retryRecord(1, MM, 'm-2');

        expect(JSON.stringify(mappings._rows.filter((m: any) => m.externalId !== 'm-2'))).toBe(rowsBefore);
        expect(lifecycle.reconcileMissing).not.toHaveBeenCalled();
      });
    });
  });

  describe('provider profiles — a source runs only on a profile that can run, and on the request that profile defines', () => {
    const restConfig = () => encryptSecret(JSON.stringify({ baseUrl: 'https://api.provider.example', authType: 'none' }));
    const restSource = (overrides: Record<string, unknown> = {}) =>
      makeSource({ sourceType: IntegrationSourceType.PMS, providerKey: 'custom_pms', profileVersion: null, authConfigEncrypted: restConfig(), ...overrides });
    const answer = (records: Array<{ id: string; fields: Record<string, unknown>; updatedAt?: Date; parentId?: string }>, over: Record<string, unknown> = {}) => ({
      records: records.map((r) => ({ externalId: r.id, externalUpdatedAt: r.updatedAt, fields: r.fields, parentExternalId: r.parentId })),
      nextCursor: null,
      hasMore: false,
      ...over,
    });
    const run = (options: Record<string, unknown> = {}) => service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL, ...options });
    const customRegistry = (mutate: (profile: ProviderProfile) => void) => {
      const profiles = BUILT_IN_PROVIDER_PROFILES.map((p) => JSON.parse(JSON.stringify(p)) as ProviderProfile);
      mutate(profiles.find((p) => p.key === 'custom_pms') as ProviderProfile);
      return new ProviderProfileRegistry(profiles);
    };
    /** The same orchestrator, over the same fakes, with a different registry. */
    const serviceWith = (registry: ProviderProfileRegistry) => build(registry);
    let fetchPage: jest.SpyInstance;

    beforeEach(() => {
      fetchPage = jest.spyOn(restAdapter, 'fetchPage').mockResolvedValue(answer([{ id: 'c-1', fields: { name: 'Palm Tower', communityCode: 'PT-1' } }]));
      jest.spyOn(sourceLocks, 'insert');
    });
    afterEach(() => jest.restoreAllMocks());

    const nothingHappened = (): void => {
      expect(executions._rows).toHaveLength(0);
      expect(sourceLocks.insert).not.toHaveBeenCalled();
      expect(fetchPage).not.toHaveBeenCalled();
      expect(communities.createCalls).toHaveLength(0);
    };

    describe('enforcement — no entry point can run a source whose provider cannot run', () => {
      it.each([
        ['salesforce_crm', IntegrationSourceType.CRM],
        ['sap_erp', IntegrationSourceType.ERP],
        ['oracle_erp', IntegrationSourceType.ERP],
      ])('a manual or scheduled sync of a source of the planned provider %s is refused (409) before anything is read, locked or written', async (providerKey, sourceType) => {
        sources.save(restSource({ providerKey, sourceType }));

        await expect(run()).rejects.toThrow(ConflictException);
        await expect(run()).rejects.toThrow(/is planned: no connector exists for it yet/);
        nothingHappened();
      });

      it('refuses a source of an unknown provider, and of a profile version the registry does not hold', async () => {
        sources.save(restSource({ providerKey: 'acme_pms' }));
        await expect(run()).rejects.toThrow('Unknown provider profile "acme_pms".');
        nothingHappened();

        sources._rows[0].providerKey = 'custom_pms';
        sources._rows[0].profileVersion = 9;
        await expect(run()).rejects.toThrow(/no version 9/);
        nothingHappened();
      });

      it('refuses to retry a failed record of such a source (a retry is a sync)', async () => {
        sources.save(restSource({ providerKey: 'salesforce_crm', sourceType: IntegrationSourceType.CRM }));
        executions._rows.push({ id: 10, source: sources._rows[0] });

        await expect(service.retryFailedRecords(10, 5)).rejects.toThrow(ConflictException);
        await expect(service.retryFailedRecords(10, 5)).rejects.toThrow(/is planned/);
        expect(executions._rows).toHaveLength(1); // no new execution
        expect(sourceLocks.insert).not.toHaveBeenCalled();
        expect(fetchPage).not.toHaveBeenCalled();
      });

      it('refuses a webhook delivery for such a source, before the lock and before a record is read', async () => {
        sources.save(restSource({ providerKey: 'sap_erp', sourceType: IntegrationSourceType.ERP }));

        await expect(service.processWebhookEvent(1, MappedEntityType.COMMUNITY, { id: 'x', fields: { name: 'A', communityCode: 'B' } })).rejects.toThrow(ConflictException);
        nothingHappened();
      });

      it('still refuses with its own message the built-in Manual source — the profile check does not replace that rule', async () => {
        sources.save(restSource({ sourceType: IntegrationSourceType.INTERNAL_MANUAL }));
        await expect(run()).rejects.toThrow('The built-in Manual source has no external counterpart to sync from.');
      });

      it('refuses an entity type the profile has no request for, even when the source lists it (the profile is the capability list)', async () => {
        const onlyUnits = customRegistry((profile) => {
          profile.entities = { [MappedEntityType.UNIT]: ccbContractEntity() };
          profile.defaults = { entities: [MappedEntityType.UNIT] };
        });
        sources.save(restSource({ supportedEntities: [MappedEntityType.COMMUNITY] }));

        await expect(serviceWith(onlyUnits).runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL })).rejects.toThrow(/does not supply communities/);
        // like a source with no entities at all, this is found once the source is claimed: no run is recorded, nothing is fetched or written, and the claim is released
        expect(executions._rows).toHaveLength(0);
        expect(fetchPage).not.toHaveBeenCalled();
        expect(communities.createCalls).toHaveLength(0);
        expect(sourceLocks._rows).toHaveLength(0);
      });

      it('releases nothing it never took: a refused run leaves no lock behind', async () => {
        sources.save(restSource({ providerKey: 'oracle_erp', sourceType: IntegrationSourceType.ERP }));
        await expect(run()).rejects.toThrow(ConflictException);
        expect(sourceLocks._rows).toHaveLength(0);
      });
    });

    describe('the profile a source runs on', () => {
      it('runs a source of a system category through the one REST engine, handing the engine the profile it is bound to', async () => {
        sources.save(restSource({ profileVersion: 1 }));

        const execution = await run();

        expect(execution.status).toBe(SyncExecutionStatus.SUCCEEDED);
        expect(fetchPage).toHaveBeenCalledWith(expect.objectContaining({ entityType: MappedEntityType.COMMUNITY, profile: expect.objectContaining({ key: 'custom_pms', version: 1 }) }));
        expect(communities.createCalls).toEqual([{ name: 'Palm Tower', communityCode: 'PT-1', country: null }]);
      });

      it('runs a source that predates profiles (no provider, nothing pinned) on version 1 of the default profile — the original contract', async () => {
        sources.save(restSource({ providerKey: null, sourceType: IntegrationSourceType.EPMS }));

        await run();

        expect(fetchPage).toHaveBeenCalledWith(expect.objectContaining({ profile: expect.objectContaining({ key: 'generic_rest_api', version: 1 }) }));
        expect(communities.createCalls).toHaveLength(1);
      });

      it('keeps a legacy source on version 1 when a later version of its provider exists, and moves a pinned one to its pin', async () => {
        const next = JSON.parse(JSON.stringify(BUILT_IN_PROVIDER_PROFILES.find((p) => p.key === 'custom_pms'))) as ProviderProfile;
        next.version = 2;
        next.entities = { [MappedEntityType.COMMUNITY]: { ...ccbContractEntity(), path: '/v2/communities' } };
        next.defaults = { entities: [MappedEntityType.COMMUNITY] };
        const registry = new ProviderProfileRegistry([...BUILT_IN_PROVIDER_PROFILES.map((p) => JSON.parse(JSON.stringify(p)) as ProviderProfile), next]);
        sources.save(restSource({ profileVersion: null }));

        await serviceWith(registry).runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });
        expect(fetchPage.mock.calls[0][0].profile).toMatchObject({ key: 'custom_pms', version: 1 });

        sources._rows[0].profileVersion = 2;
        await serviceWith(registry).runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });
        expect(fetchPage.mock.calls[1][0].profile).toMatchObject({ key: 'custom_pms', version: 2 });
      });

      it('never gives the test source to the REST engine', async () => {
        sources.save(makeSource({ supportedEntities: [MappedEntityType.COMMUNITY] }));
        await run();
        expect(fetchPage).not.toHaveBeenCalled();
        expect(communities.createCalls).toHaveLength(3);
      });

      it('understands a webhook delivery through the profile\u2019s own selectors', async () => {
        const registry = customRegistry((profile) => {
          profile.entities = { [MappedEntityType.COMMUNITY]: { ...ccbContractEntity(), response: { recordsPath: 'data', idPath: 'uuid', fieldsPath: '' } } };
          profile.defaults = { entities: [MappedEntityType.COMMUNITY] };
        });
        sources.save(restSource({ profileVersion: 1 }));

        const execution = await serviceWith(registry).processWebhookEvent(1, MappedEntityType.COMMUNITY, { uuid: 'u-1', name: 'Palm Tower', communityCode: 'PT-1' });

        expect(execution.recordsCreated).toBe(1);
        expect(communities.createCalls).toEqual([{ name: 'Palm Tower', communityCode: 'PT-1', country: null }]);
        expect(mappings._rows[0].externalId).toBe('u-1');
      });
    });

    describe('field mapping — the effective mapping of each entity type', () => {
      const palm = { community_name: 'Palm Tower', community_code: 'PT-9', alt_code: 'ALT-9', ignored: 'x' };

      it('reads a legacy flat mapping exactly as it always was: one map for every entity type, only the mapped fields kept', async () => {
        sources.save(restSource({ fieldMapping: { community_name: 'name', community_code: 'code' } }));
        fetchPage.mockResolvedValue(answer([{ id: 'c-1', fields: palm }]));

        await run();

        expect(communities.createCalls).toEqual([{ name: 'Palm Tower', communityCode: 'PT-9', country: null }]);
      });

      it('passes the fields through untouched when the source has no mapping and the profile gives none (the original behaviour)', async () => {
        sources.save(restSource());
        fetchPage.mockResolvedValue(answer([{ id: 'c-1', fields: { name: 'Palm Tower', communityCode: 'PT-1', not_ownable: 'dropped' } }]));

        await run();

        expect(communities.createCalls).toEqual([{ name: 'Palm Tower', communityCode: 'PT-1', country: null }]); // the ownership allow-list still decides what is applied
      });

      it('gives each entity type its own mapping, with a default for the rest', async () => {
        sources.save(restSource({ supportedEntities: [MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY], fieldMapping: { default: { nm: 'name' }, entities: { [MappedEntityType.COMMUNITY]: { cc: 'code' }, [MappedEntityType.PROPERTY]: { pc: 'code' } } } }));
        fetchPage.mockImplementation(async (params: { entityType: string }) =>
          params.entityType === MappedEntityType.COMMUNITY ? answer([{ id: 'c-1', fields: { nm: 'Palm', cc: 'C-1', pc: 'no' } }]) : answer([{ id: 'p-1', parentId: 'c-1', fields: { nm: 'Tower', cc: 'no', pc: 'P-1' } }]),
        );

        await run({ entityTypes: [MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY] });

        expect(communities.createCalls).toEqual([{ name: 'Palm', communityCode: 'C-1', country: null }]);
        expect(properties.createCalls[0]).toMatchObject({ name: 'Tower', propertyCode: 'P-1' });
      });

      it('applies the profile\u2019s default mapping, and lets the source override it key by key and add its own', async () => {
        const registry = customRegistry((profile) => {
          profile.entities[MappedEntityType.COMMUNITY] = { ...ccbContractEntity(), defaultFieldMapping: { community_name: 'name', community_code: 'code' } };
        });
        sources.save(restSource({ profileVersion: 1 }));
        fetchPage.mockResolvedValue(answer([{ id: 'c-1', fields: palm }]));

        await serviceWith(registry).runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });
        expect(communities.createCalls[0]).toEqual({ name: 'Palm Tower', communityCode: 'PT-9', country: null }); // the profile's mapping alone

        communities.createCalls.length = 0;
        mappings._rows.length = 0;
        sources._rows[0].fieldMapping = { entities: { [MappedEntityType.COMMUNITY]: { community_code: 'description', alt_code: 'code' } } };
        await serviceWith(registry).runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });
        expect(communities.createCalls[0]).toEqual({ name: 'Palm Tower', description: 'PT-9', communityCode: 'ALT-9', country: null });
      });

      it('lets a source remove a mapping the profile gives (null)', async () => {
        const registry = customRegistry((profile) => {
          profile.entities[MappedEntityType.COMMUNITY] = { ...ccbContractEntity(), defaultFieldMapping: { community_name: 'name', community_code: 'code', alt_code: 'description' } };
        });
        sources.save(restSource({ profileVersion: 1, fieldMapping: { entities: { [MappedEntityType.COMMUNITY]: { alt_code: null } } } }));
        fetchPage.mockResolvedValue(answer([{ id: 'c-1', fields: palm }]));

        await serviceWith(registry).runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });

        expect(communities.createCalls[0]).toEqual({ name: 'Palm Tower', communityCode: 'PT-9', country: null });
      });
    });

    describe('there is no generic business code — a community’s code is the communityCode the source sent, exactly as sent, and nothing else', () => {
      it('never makes a code of a text record id: MM-RIV-001 stays the external id, and the code is the one the source sent', async () => {
        sources.save(restSource({ ownershipRules: { [MappedEntityType.COMMUNITY]: ['name', 'communityCode'] } }));
        fetchPage.mockResolvedValue(answer([{ id: 'MM-RIV-001', fields: { name: 'Palm Tower', communityCode: 'PT-1' } }]));

        await run();

        expect(communities.createCalls[0]).toEqual({ name: 'Palm Tower', communityCode: 'PT-1', country: null });
        expect(mappings._rows[0].externalId).toBe('MM-RIV-001');
      });

      it('does not take a business-code attribute under any spelling — it is no CCB field, however the mapping is written', async () => {
        sources.save(restSource({ fieldMapping: { community_name: 'name', community_code: 'communityCode' } }));
        fetchPage.mockResolvedValue(answer([{ id: 'c-1', fields: { community_name: 'Palm Tower', community_code: 'PT-1', Business_Code: ' bc-7 ', businessCode: 'bc-8' } }]));

        await run();

        expect(communities.createCalls[0]).toEqual({ name: 'Palm Tower', communityCode: 'PT-1', country: null });
      });

      it('does not take a whole-number id for a code: it is a database key', async () => {
        sources.save(restSource());
        fetchPage.mockResolvedValue(answer([{ id: '42', fields: { name: 'Palm Tower', communityCode: 'PT-1' } }]));

        await run();

        expect(communities.createCalls[0]).toMatchObject({ communityCode: 'PT-1' });
        expect(communities.createCalls[0]).not.toHaveProperty('businessCode');
      });

      it('keeps an id longer than any code column whole as the external id — the code is still the one the source sent', async () => {
        sources.save(restSource());
        fetchPage.mockResolvedValue(answer([{ id: 'COMMUNITY-WITH-A-VERY-LONG-IDENTIFIER', fields: { name: 'Palm Tower', communityCode: 'PT-1' } }]));

        await run();

        expect(communities.createCalls[0]).toMatchObject({ communityCode: 'PT-1' });
        expect(communities.createCalls[0]).not.toHaveProperty('businessCode');
        expect(mappings._rows[0].externalId).toBe('COMMUNITY-WITH-A-VERY-LONG-IDENTIFIER');
      });

      it('corrects a record that is already linked: the next full run brings the source’s code to the record', async () => {
        sources.save(restSource({ ownershipRules: { [MappedEntityType.COMMUNITY]: ['name', 'communityCode'] } }));
        const ccbId = communities.seed({ name: 'Palm Tower', communityCode: 'OLD-1' });
        await mappings.save({ entityType: MappedEntityType.COMMUNITY, entityId: ccbId, source: sources._rows[0], externalId: 'AZR', lastSyncedAt: new Date(), syncHash: 'made-before-the-fix', externalUpdatedAt: null });
        fetchPage.mockResolvedValue(answer([{ id: 'AZR', fields: { name: 'Palm Tower', communityCode: 'PT-1' } }]));

        await run();

        expect(communities.updateCalls).toEqual([{ id: ccbId, dto: { communityCode: 'PT-1' } }]);
      });
    });

    describe('Company A’s Generic REST API — numeric ids, a business code and no code: a unit finds the property whose provider id its parentId is', () => {
      // The provider's answers exactly as it sends them (the CCB contract's envelope): `id` is ITS primary key, `parentId` the parent's primary key, `fields.communityCode` / `propertyCode` / `unitCode` the code of
      // each record. Real failure being pinned: properties that carried no propertyCode were refused, so no identity row existed for them and every unit said 'Parent properties (external id "24") was not found'.
      // The parent lookup was right; the parents were never created.
      const COMMUNITY = MappedEntityType.COMMUNITY;
      const PROPERTY = MappedEntityType.PROPERTY;
      const UNIT = MappedEntityType.UNIT;
      const envelope = (id: number, parentId: number | undefined, fields: Record<string, unknown>) => ({ id, updatedAt: '2026-11-30T05:41:23.532Z', ...(parentId === undefined ? {} : { parentId }), fields });
      const unitEnvelope = (id: number, parentId: number) => envelope(id, parentId, { unitNumber: `U-${id}`, floorNumber: 1, unitType: 'apartment', unitCode: `UNT-${String(id).padStart(6, '0')}` });
      const providerAnswers = (over: Record<string, unknown[]> = {}) => {
        const provider: Record<string, unknown[]> = {
          communities: [envelope(3, undefined, { name: 'Community Three', communityCode: 'COM-000003' }), envelope(4, undefined, { name: 'Community Four', communityCode: 'COM-000004' })],
          properties: [envelope(23, 3, { name: 'Property 23', propertyCode: 'PRP-000001' }), envelope(24, 4, { name: 'Property 24', propertyCode: 'PRP-000024' })],
          units: [40, 41, 42, 43].map((id) => unitEnvelope(id, 23)).concat([44, 45, 46, 47].map((id) => unitEnvelope(id, 24))),
          ...over,
        };
        // read by the engine's own parser, so what the orchestrator receives is what the provider's JSON becomes
        fetchPage.mockImplementation(async (params: { entityType: MappedEntityType }) => parsePage({ records: provider[params.entityType], nextCursor: null, hasMore: false }, params.entityType, ccbContractEntity(), { pageSize: 100 }));
      };
      const hierarchySource = () => sources.save(restSource({ supportedEntities: [COMMUNITY, PROPERTY, UNIT] }));
      const mappedTo = (type: MappedEntityType, externalId: string): number => mappings._rows.find((m: any) => m.entityType === type && m.externalId === externalId)?.entityId;

      it('creates both properties, identified by the provider id as text, and gives every unit the property of its own parentId', async () => {
        hierarchySource();
        providerAnswers();

        const execution = await run();

        // 2 communities + 2 properties + 8 units
        expect(execution).toMatchObject({ status: SyncExecutionStatus.SUCCEEDED, recordsFetched: 12, recordsCreated: 12, recordsFailed: 0 });
        expect(mappings._rows.filter((m: any) => m.entityType === PROPERTY).map((m: any) => m.externalId)).toEqual(['23', '24']);
        expect(mappings._rows.filter((m: any) => m.entityType === UNIT).map((m: any) => [m.externalId, m.externalParentId])).toEqual([
          ['40', '23'], ['41', '23'], ['42', '23'], ['43', '23'], ['44', '24'], ['45', '24'], ['46', '24'], ['47', '24'],
        ]);
        const property23 = mappedTo(PROPERTY, '23');
        const property24 = mappedTo(PROPERTY, '24');
        expect(property23).toBeDefined();
        expect(property24).toBeDefined();
        expect(property23).not.toBe(property24);
        const propertyOfUnit = Object.fromEntries(units.createCalls.map((dto: any) => [dto.unitNumber, dto.propertyId]));
        for (const id of [40, 41, 42, 43]) expect(propertyOfUnit[`U-${id}`]).toBe(property23);
        for (const id of [44, 45, 46, 47]) expect(propertyOfUnit[`U-${id}`]).toBe(property24);
        // each property sits under the community its own parentId names, and the unit's foreign key is CCB's id, never the provider's 24
        expect(properties.rows[property24].communityId).toBe(mappedTo(COMMUNITY, '4'));
        expect(properties.rows[property24].id).toBe(property24);
        expect(Object.values(propertyOfUnit)).not.toContain(24);
      });

      it('stores every code exactly as the provider sent it — communityCode, propertyCode, unitCode — and says nothing about a code being made up', async () => {
        hierarchySource();
        providerAnswers();

        await run();

        expect(communities.createCalls[0]).toMatchObject({ name: 'Community Three', communityCode: 'COM-000003' });
        expect(properties.createCalls).toEqual([
          expect.objectContaining({ name: 'Property 23', propertyCode: 'PRP-000001' }),
          expect.objectContaining({ name: 'Property 24', propertyCode: 'PRP-000024' }),
        ]);
        expect(units.createCalls.map((dto: any) => dto.unitCode)).toEqual(['UNT-000040', 'UNT-000041', 'UNT-000042', 'UNT-000043', 'UNT-000044', 'UNT-000045', 'UNT-000046', 'UNT-000047']);
        for (const created of [...communities.createCalls, ...properties.createCalls, ...units.createCalls]) {
          expect(created).not.toHaveProperty('code');
          expect(created).not.toHaveProperty('businessCode');
        }
        expect(recordResults._rows.every((r: any) => !String(r.errorMessage ?? '').includes('is used as the'))).toBe(true);
      });

      it('never takes a retired generic name for a code: a property that sends `code` or `businessCode` instead of propertyCode is refused', async () => {
        hierarchySource();
        providerAnswers({ properties: [envelope(23, 3, { name: 'Property 23', code: 'TOWER-A', businessCode: 'PRP-000001' }), envelope(24, 4, { name: 'Property 24', propertyCode: 'TOWER-B' })] });

        const execution = await run();

        expect(execution.status).toBe(SyncExecutionStatus.PARTIALLY_FAILED);
        expect(properties.createCalls.map((dto: any) => dto.propertyCode)).toEqual(['TOWER-B']);
        expect(mappedTo(PROPERTY, '23')).toBeUndefined();
      });

      it('still refuses a property that gives no code, and its units then report the missing parent — validation is not weakened', async () => {
        hierarchySource();
        providerAnswers({ properties: [envelope(23, 3, { name: 'Property 23', propertyCode: 'PRP-000001' }), envelope(24, 4, { name: 'No identifier at all' })] });

        const execution = await run();

        expect(execution.status).toBe(SyncExecutionStatus.PARTIALLY_FAILED);
        expect(mappedTo(PROPERTY, '23')).toBeDefined();
        expect(mappedTo(PROPERTY, '24')).toBeUndefined();
        const failures = recordResults._rows.filter((r: any) => r.action === SyncRecordAction.FAILED);
        expect(failures.find((r: any) => r.entityType === PROPERTY).errorMessage).toMatch(/Missing required field\(s\) for properties: propertyCode/);
        // the units of the property that was created are fine; those of the refused one wait for it (retryable), exactly as the same-source lookup says
        expect(failures.filter((r: any) => r.entityType === UNIT).map((r: any) => r.externalId)).toEqual(['44', '45', '46', '47']);
        expect(failures.filter((r: any) => r.entityType === UNIT).every((r: any) => r.retryable === true && r.errorMessage.includes('Parent properties (external id "24") was not found among the properties of'))).toBe(true);
        expect(units.createCalls).toHaveLength(4);
      });

      it('plans the same: the preview says create for both properties and all eight units, and writes nothing', async () => {
        hierarchySource();
        providerAnswers();

        const preview = await service.previewSync(1, { syncType: SyncType.FULL, entityTypes: [COMMUNITY, PROPERTY, UNIT] });

        expect(preview.entities.map((entity: any) => [entity.entityType, entity.fetched, entity.create, entity.failed])).toEqual([
          [COMMUNITY, 2, 2, 0], [PROPERTY, 2, 2, 0], [UNIT, 8, 8, 0],
        ]);
        expect(mappings._rows).toHaveLength(0);
        expect(properties.createCalls).toHaveLength(0);
      });
    });

    describe('paging — a provider that never ends is stopped, not followed forever', () => {
      it('stops a provider that says there is more but gives no way forward', async () => {
        sources.save(restSource());
        fetchPage.mockResolvedValue(answer([{ id: 'c-1', fields: { name: 'Palm', communityCode: 'P' } }], { hasMore: true, nextCursor: null }));

        const execution = await run();

        expect(execution.status).toBe(SyncExecutionStatus.FAILED);
        expect(execution.errorSummary).toMatch(/did not move its paging forward/);
        expect(fetchPage).toHaveBeenCalledTimes(1);
        expect(communities.createCalls).toHaveLength(1); // what the page held was written
      });

      it('stops a provider that hands back the cursor it was just asked for', async () => {
        sources.save(restSource());
        fetchPage.mockResolvedValueOnce(answer([{ id: 'c-1', fields: { name: 'A', communityCode: 'A' } }], { hasMore: true, nextCursor: 'p2' }));
        fetchPage.mockResolvedValue(answer([{ id: 'c-2', fields: { name: 'B', communityCode: 'B' } }], { hasMore: true, nextCursor: 'p2' }));

        const execution = await run();

        expect(execution.status).toBe(SyncExecutionStatus.FAILED);
        expect(execution.errorSummary).toMatch(/did not move its paging forward/);
        expect(fetchPage).toHaveBeenCalledTimes(2);
        expect(communities.createCalls).toHaveLength(2);
      });

      it('follows a provider that does page forward, to its last page', async () => {
        sources.save(restSource());
        fetchPage
          .mockResolvedValueOnce(answer([{ id: 'c-1', fields: { name: 'A', communityCode: 'A' } }], { hasMore: true, nextCursor: 'p2' }))
          .mockResolvedValueOnce(answer([{ id: 'c-2', fields: { name: 'B', communityCode: 'B' } }], { hasMore: true, nextCursor: 'p3' }))
          .mockResolvedValueOnce(answer([{ id: 'c-3', fields: { name: 'C', communityCode: 'C' } }]));

        const execution = await run();

        expect(execution.status).toBe(SyncExecutionStatus.SUCCEEDED);
        expect(fetchPage.mock.calls.map(([params]) => params.cursor)).toEqual([null, 'p2', 'p3']);
        expect(communities.createCalls).toHaveLength(3);
      });

      it('stops after the most pages one entity type may take', async () => {
        const limits = PROFILE_LIMITS as { maxPagesPerEntity: number };
        const original = limits.maxPagesPerEntity;
        limits.maxPagesPerEntity = 3;
        try {
          sources.save(restSource());
          let page = 0;
          fetchPage.mockImplementation(async () => answer([{ id: `c-${page}`, fields: { name: 'A', communityCode: `A${page}` } }], { hasMore: true, nextCursor: `p${++page}` }));

          const execution = await run();

          expect(execution.status).toBe(SyncExecutionStatus.FAILED);
          expect(execution.errorSummary).toMatch(/more than 3 pages of communities/);
          expect(fetchPage).toHaveBeenCalledTimes(3);
        } finally {
          limits.maxPagesPerEntity = original;
        }
      });

      describe('the entity type\'s own page size and ceilings (its definition\'s limits)', () => {
        const ownLimits = (limits: Record<string, number>) =>
          customRegistry((profile) => {
            profile.entities[MappedEntityType.COMMUNITY] = { ...ccbContractEntity(), limits };
          });
        /** A provider whose list never ends: two records on every page. */
        const endless = () => {
          let page = 0;
          fetchPage.mockImplementation(async () =>
            answer(
              [
                { id: `c-${page}-a`, fields: { name: 'A', communityCode: `A${page}a` } },
                { id: `c-${page}-b`, fields: { name: 'B', communityCode: `B${page}b` } },
              ],
              { hasMore: true, nextCursor: `p${++page}` },
            ),
          );
        };
        const runWith = (registry: ProviderProfileRegistry) => serviceWith(registry).runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });

        it('stops after the most pages the definition allows — a LOWER limit than the engine\'s — and says it is that limit', async () => {
          sources.save(restSource({ profileVersion: 1 }));
          endless();

          const execution = await runWith(ownLimits({ maxPages: 2 }));

          expect(execution.status).toBe(SyncExecutionStatus.FAILED);
          expect(execution.errorSummary).toMatch(/more than 2 pages of communities \(the limit set for this entity type\)/);
          expect(fetchPage).toHaveBeenCalledTimes(2);
        });

        it('stops BEFORE writing the page that takes a run past the most records the definition allows — what came before stays, and the listing is never taken for a complete one', async () => {
          sources.save(restSource({ profileVersion: 1 }));
          endless();

          const execution = await runWith(ownLimits({ maxRecords: 3 }));

          expect(execution.status).toBe(SyncExecutionStatus.FAILED);
          expect(execution.errorSummary).toMatch(/more than 3 communities in one run \(the limit set for this entity type\)/);
          expect(fetchPage).toHaveBeenCalledTimes(2);
          // page 1 (two records) was written; page 2 would have made four
          expect(communities.createCalls).toHaveLength(2);
          expect(lifecycle.reconcileMissing).not.toHaveBeenCalled();
        });

        it('a limit in a definition can never be HIGHER than the engine\'s: the engine\'s ceiling wins, and the message does not call it the entity type\'s own', async () => {
          const registry = ownLimits({ maxPages: 900 });
          const limits = PROFILE_LIMITS as { maxPagesPerEntity: number };
          const original = limits.maxPagesPerEntity;
          limits.maxPagesPerEntity = 3;
          try {
            sources.save(restSource({ profileVersion: 1 }));
            endless();

            const execution = await runWith(registry);

            expect(execution.errorSummary).toMatch(/more than 3 pages of communities; the run was stopped/);
            expect(fetchPage).toHaveBeenCalledTimes(3);
          } finally {
            limits.maxPagesPerEntity = original;
          }
        });

        it('a run that stays within the limits is not touched by them', async () => {
          sources.save(restSource({ profileVersion: 1 }));
          fetchPage.mockResolvedValue(answer([{ id: 'c-1', fields: { name: 'A', communityCode: 'A' } }, { id: 'c-2', fields: { name: 'B', communityCode: 'B' } }]));

          const execution = await runWith(ownLimits({ maxPages: 1, maxRecords: 2 }));

          expect(execution.status).toBe(SyncExecutionStatus.SUCCEEDED);
          expect(communities.createCalls).toHaveLength(2);
        });

        it('asks for the page size the definition states — before the source\'s run setting and the engine\'s default', async () => {
          sources.save(restSource({ profileVersion: 1, connectorSettings: { pageSize: 50 } }));

          await runWith(ownLimits({ pageSize: 25 }));

          expect(fetchPage.mock.calls[0][0].pageSize).toBe(25);
        });

        it('without one, the source\'s run setting is asked for, and without that the engine\'s default of 100', async () => {
          sources.save(restSource({ profileVersion: 1, connectorSettings: { pageSize: 50 } }));
          await runWith(ownLimits({ maxPages: 5 }));
          sources.save(restSource({ profileVersion: 1, connectorSettings: undefined, id: 1 }));
          await runWith(ownLimits({ maxPages: 5 }));

          expect(fetchPage.mock.calls.map(([params]) => params.pageSize)).toEqual([50, PROFILE_LIMITS.pageSizeDefault]);
        });

        it('a PREVIEW reads no further than the most records the definition allows, and says so — the counts are for what was read', async () => {
          sources.save(restSource({ profileVersion: 1 }));
          endless();

          const preview = await serviceWith(ownLimits({ maxRecords: 2 })).previewSync(1, { syncType: SyncType.FULL, entityTypes: [MappedEntityType.COMMUNITY] });

          expect(fetchPage).toHaveBeenCalledTimes(1);
          expect(preview.entities[0]).toMatchObject({ entityType: MappedEntityType.COMMUNITY, fetched: 2, truncated: true });
          expect(preview.notes.join(' ')).toContain('Only the first 2 communities were read for this preview (the most records set for this entity type is 2)');
        });
      });
    });

    describe('incremental sync — only where the provider can be asked for "changed since"', () => {
      const seedMapping = () => mappings._rows.push({ id: 1, source: { id: 1 }, entityType: MappedEntityType.COMMUNITY, externalId: 'c-0', externalUpdatedAt: new Date('2026-01-01T00:00:00Z') });

      it('asks for what changed since the newest record it holds, when the profile has an updatedSince for the entity', async () => {
        sources.save(restSource({ connectorSettings: { overlapSeconds: 0 } }));
        seedMapping();

        await run({ syncType: SyncType.INCREMENTAL });

        expect(fetchPage.mock.calls[0][0].updatedSince).toEqual(new Date('2026-01-01T00:00:00Z'));
      });

      it('reaches back by the overlap (5 minutes unless the source says otherwise), so a row that changed while a page was being read is read again', async () => {
        sources.save(restSource());
        seedMapping();

        await run({ syncType: SyncType.INCREMENTAL });

        expect(fetchPage.mock.calls[0][0].updatedSince).toEqual(new Date('2025-12-31T23:55:00Z'));
      });

      it('fetches an entity in full, every time, when its profile has no updatedSince', async () => {
        const registry = customRegistry((profile) => {
          profile.entities[MappedEntityType.COMMUNITY] = { ...ccbContractEntity(), params: { entityType: { name: 'entityType' }, pageSize: { name: 'pageSize' } } };
        });
        sources.save(restSource({ profileVersion: 1 }));
        seedMapping();

        await serviceWith(registry).runSync(1, { syncType: SyncType.INCREMENTAL, triggerType: SyncTriggerType.MANUAL });

        expect(fetchPage.mock.calls[0][0].updatedSince).toBeNull();
      });
    });
  });
});
