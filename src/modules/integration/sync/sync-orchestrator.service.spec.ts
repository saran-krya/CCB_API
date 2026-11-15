import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { STALE_LOCK_MS, SyncOrchestratorService } from './sync-orchestrator.service';
import { MockAdapter } from '../adapters/mock.adapter';
import { GenericRestAdapter } from '../adapters/generic-rest.adapter';
import { IntegrationSourceType } from '../entities/integration-source.entity';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { SyncExecutionStatus, SyncTriggerType, SyncType } from '../entities/sync-execution.entity';
import { SyncRecordAction } from '../entities/sync-record-result.entity';
import { encryptSecret } from '../../../common/utils/encryption.util';

/**
 * Fake, in-memory TypeORM-repository test doubles — not `jest.fn()` stubs returning canned values, but
 * small real data stores, because the orchestrator's correctness genuinely depends on relational behavior
 * (matching a mapping by (source, externalId, entityType), finding every OTHER source mapped to the same
 * CCB record for conflict detection, etc.) that a naive per-call mock would make these tests fragile and
 * order-dependent to write. This is the one deliberate departure from this codebase's usual
 * mock-every-repository-call convention, scoped to exactly the service where it earns its keep.
 */
function fakeRepo<T extends { id?: number }>() {
  const rows: T[] = [];
  let nextId = 1;
  const matches = (row: any, where: any): boolean =>
    Object.entries(where).every(([key, value]) => {
      if (value && typeof value === 'object' && !(value instanceof Date)) return matches(row[key] ?? {}, value);
      return row[key] === value;
    });
  return {
    _rows: rows,
    create: jest.fn((partial: Partial<T>) => ({ ...partial })),
    save: jest.fn(async (entity: Partial<T>) => {
      if (entity.id) {
        const idx = rows.findIndex((r) => r.id === entity.id);
        if (idx >= 0) { rows[idx] = { ...rows[idx], ...entity } as T; return rows[idx]; }
      }
      const withId = { ...entity, id: nextId++ } as T;
      rows.push(withId);
      return withId;
    }),
    findOne: jest.fn(async ({ where }: any) => rows.find((r) => matches(r, where)) ?? null),
    find: jest.fn(async ({ where }: any) => rows.filter((r) => matches(r, where))),
  };
}

/** Fake for the `sync_source_locks` repository — mirrors the real claim/reclaim/release behavior
 *  (`SyncOrchestratorService.claimSourceLock`/`releaseSourceLock`) closely enough that the lock is genuinely
 *  exercised by every test here, not bypassed: `insert` throws the same `ER_DUP_ENTRY`-shaped error
 *  `isDuplicateKeyError` recognizes when a row for that `sourceId` already exists, and the reclaim path's
 *  `UPDATE ... WHERE source_id = ? AND locked_at = ?` is reproduced as an equality check against the row
 *  actually found, so a stale-lock race would behave the same way here as it does for real. */
function fakeSourceLocksRepo() {
  const rows: { sourceId: number; lockedAt: Date }[] = [];
  return {
    _rows: rows,
    insert: jest.fn(async ({ sourceId, lockedAt }: { sourceId: number; lockedAt: Date }) => {
      if (rows.some((r) => r.sourceId === sourceId)) throw { code: 'ER_DUP_ENTRY' };
      rows.push({ sourceId, lockedAt });
    }),
    findOne: jest.fn(async ({ where: { sourceId } }: any) => rows.find((r) => r.sourceId === sourceId) ?? null),
    delete: jest.fn(async ({ sourceId }: { sourceId: number }) => {
      const idx = rows.findIndex((r) => r.sourceId === sourceId);
      if (idx >= 0) rows.splice(idx, 1);
    }),
    createQueryBuilder: jest.fn(() => {
      let nextLockedAt: Date;
      const qb: any = {
        update: () => qb,
        set: (patch: { lockedAt: Date }) => { nextLockedAt = patch.lockedAt; return qb; },
        where: (_e: string, params: { sourceId: number; existingLockedAt: Date }) => {
          const row = rows.find((r) => r.sourceId === params.sourceId && r.lockedAt.getTime() === params.existingLockedAt.getTime());
          if (row) row.lockedAt = nextLockedAt;
          return { execute: async () => ({ affected: row ? 1 : 0 }) };
        },
      };
      return qb;
    }),
  };
}

function fakeMappingsRepo() {
  const base = fakeRepo<any>();
  return {
    ...base,
    createQueryBuilder: jest.fn(() => {
      const filters: ((r: any) => boolean)[] = [];
      const qb: any = {
        select: () => qb,
        where: (_e: string, params: any) => { filters.push((r) => r.source.id === params.sourceId); return qb; },
        andWhere: (_e: string, params: any) => { filters.push((r) => r.entityType === params.entityType); return qb; },
        getRawOne: async () => {
          const matched = base._rows.filter((r: any) => filters.every((f) => f(r)));
          const max = matched.reduce((acc: Date | null, r: any) => {
            const value = r.externalUpdatedAt as Date | null;
            return value && (!acc || value > acc) ? value : acc;
          }, null);
          return { max };
        },
      };
      return qb;
    }),
  };
}

/** A fake `HierarchyService` (create/update/findOneEntity) — seeded with however many existing rows a test
 *  needs, tracking every create/update call for assertions without going anywhere near TypeORM's own
 *  transaction API (which the real 5 services use internally and which these tests are not exercising). */
function fakeHierarchyService() {
  const rows: Record<number, any> = {};
  let nextId = 1;
  const createCalls: any[] = [];
  const updateCalls: any[] = [];
  return {
    rows,
    createCalls,
    updateCalls,
    seed: (row: Record<string, unknown>) => { const id = nextId++; rows[id] = { id, ...row }; return id; },
    create: jest.fn(async (dto: Record<string, unknown>) => {
      const id = nextId++;
      rows[id] = { id, ...dto };
      createCalls.push(dto);
      return rows[id];
    }),
    update: jest.fn(async (id: number, dto: Record<string, unknown>) => {
      rows[id] = { ...rows[id], ...dto };
      updateCalls.push({ id, dto });
      return rows[id];
    }),
    findOneEntity: jest.fn(async (id: number) => rows[id]),
  };
}

describe('SyncOrchestratorService (Phase 2 — Integration Synchronization Engine)', () => {
  let sources: ReturnType<typeof fakeRepo<any>>;
  let mappings: ReturnType<typeof fakeMappingsRepo>;
  let executions: ReturnType<typeof fakeRepo<any>>;
  let recordResults: ReturnType<typeof fakeRepo<any>>;
  let sourceLocks: ReturnType<typeof fakeSourceLocksRepo>;
  let communities: ReturnType<typeof fakeHierarchyService>;
  let developments: ReturnType<typeof fakeHierarchyService>;
  let phases: ReturnType<typeof fakeHierarchyService>;
  let properties: ReturnType<typeof fakeHierarchyService>;
  let units: ReturnType<typeof fakeHierarchyService>;
  let service: SyncOrchestratorService;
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
    executions = fakeRepo();
    recordResults = fakeRepo();
    sourceLocks = fakeSourceLocksRepo();
    communities = fakeHierarchyService();
    developments = fakeHierarchyService();
    phases = fakeHierarchyService();
    properties = fakeHierarchyService();
    units = fakeHierarchyService();

    service = new SyncOrchestratorService(
      sources as never, mappings as never, executions as never, recordResults as never, sourceLocks as never,
      new GenericRestAdapter(), new MockAdapter(),
      communities as never, developments as never, phases as never, properties as never, units as never,
    );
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
      sources.save(makeSource({ supportedEntities: [MappedEntityType.COMMUNITY] }));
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
    it('rejects a Development record whose parent Community has not been synced yet', async () => {
      sources.save(makeSource({ supportedEntities: [MappedEntityType.DEVELOPMENT] }));

      const execution = await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });

      expect(execution.recordsFailed).toBe(3);
      expect(execution.recordsCreated).toBe(0);
      expect(developments.createCalls).toHaveLength(0);
      const failedResult = recordResults._rows.find((r: any) => r.action === SyncRecordAction.FAILED);
      expect(failedResult.errorMessage).toMatch(/has not been synced yet/);
      // Retryable: this is a SEQUENCING problem, not bad data -- the exact same record succeeds once its
      // parent is synced, with no change to the external payload at all (see "Failed-record retry" below).
      expect(failedResult.retryable).toBe(true);
    });

    it('succeeds once the parent Community is synced first (hierarchy order, not request order)', async () => {
      sources.save(makeSource({ supportedEntities: [MappedEntityType.DEVELOPMENT, MappedEntityType.COMMUNITY] }));

      // Requested in the "wrong" order -- the orchestrator must still process Community before Development.
      const execution = await service.runSync(1, {
        syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL,
        entityTypes: [MappedEntityType.DEVELOPMENT, MappedEntityType.COMMUNITY],
      });

      expect(execution.recordsFailed).toBe(0);
      expect(communities.createCalls).toHaveLength(3);
      expect(developments.createCalls).toHaveLength(3);
      expect(developments.createCalls[0].communityId).toBe(communities.rows[1].id);
    });
  });

  describe('5. Unauthorized field update rejection', () => {
    it('never writes a field outside OWNABLE_FIELDS_BY_ENTITY even if ownershipRules somehow named one', async () => {
      // ownershipRules is validated at the IntegrationSourceService layer, but the orchestrator intersects
      // against the hard allow-list independently -- defense in depth, not trusting a single checkpoint.
      // 'code' is included so creation can actually succeed; 'status'/'businessCode' are the ones under test.
      sources.save(makeSource({
        supportedEntities: [MappedEntityType.COMMUNITY],
        ownershipRules: { [MappedEntityType.COMMUNITY]: ['name', 'code', 'status', 'businessCode'] },
      }));

      await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });

      expect(communities.createCalls[0]).not.toHaveProperty('status');
      expect(communities.createCalls[0]).not.toHaveProperty('businessCode');
      expect(communities.createCalls[0]).toHaveProperty('name');
    });

    it('only applies fields this source is actually configured to own, leaving others untouched on update', async () => {
      sources.save(makeSource({
        supportedEntities: [MappedEntityType.COMMUNITY],
        ownershipRules: { [MappedEntityType.COMMUNITY]: ['name'] }, // NOT 'code' or 'description'
      }));
      const ccbId = communities.seed({ name: 'Old Name', code: 'OLD_CODE', description: 'Untouched' });
      await mappings.save({ entityType: MappedEntityType.COMMUNITY, entityId: ccbId, source: sources._rows[0], externalId: 'communities-0', lastSyncedAt: new Date(), syncHash: 'stale', externalUpdatedAt: null });

      await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });

      expect(communities.updateCalls[0].dto).toEqual({ name: 'Mock communities 0' });
      expect(communities.rows[ccbId].description).toBe('Untouched');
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
      sources.save(makeSource({ supportedEntities: [MappedEntityType.COMMUNITY, MappedEntityType.DEVELOPMENT] }));

      await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL, entityTypes: [MappedEntityType.COMMUNITY] });

      expect(communities.createCalls).toHaveLength(3);
      expect(developments.createCalls).toHaveLength(0);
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
      sources.save(makeSource({ supportedEntities: [MappedEntityType.DEVELOPMENT] }));
      const first = await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });
      expect(first.recordsFailed).toBe(3); // no Community synced yet -> every Development fails

      // retryFailedRecords deliberately re-runs only the entity types that actually HAD failures
      // (Development) -- it is not transitively parent-aware, so the admin's own real workflow is to sync
      // the missing parent FIRST (a separate, explicit action), then retry. Reconfiguring supportedEntities
      // alone would not have created the Community mappings Development needs -- an explicit sync run does.
      sources.save(makeSource({ supportedEntities: [MappedEntityType.COMMUNITY, MappedEntityType.DEVELOPMENT] }));
      await service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL, entityTypes: [MappedEntityType.COMMUNITY] });
      const retried = await service.retryFailedRecords(first.id, 7);

      expect(retried.triggerType).toBe(SyncTriggerType.MANUAL);
      expect(retried.recordsFailed).toBe(0);
      expect(developments.createCalls).toHaveLength(3);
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
      expect(execution.checkpoint![MappedEntityType.COMMUNITY].cursor).toBeNull(); // fully drained in one page (pageSize 100 > 3 records)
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
});
