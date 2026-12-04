import { GenericRestAdapter } from '../adapters/generic-rest.adapter';
import { MockAdapter } from '../adapters/mock.adapter';
import { IntegrationSourceType } from '../entities/integration-source.entity';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { SyncExecutionStatus, SyncTriggerType, SyncType } from '../entities/sync-execution.entity';
import { SyncRecordAction } from '../entities/sync-record-result.entity';
import { encryptSecret } from '../../../common/utils/encryption.util';
import { ProviderProfileRegistry } from '../provider-profile/provider-profile.registry';
import { buildValueMappingService, fakeLov } from '../value-mapping/testing/value-mapping-test-doubles';
import { buildParentResolutionService } from '../parent-resolution/testing/parent-resolution-test-doubles';
import { SyncOrchestratorService } from './sync-orchestrator.service';
import {
  fakeAdoption,
  fakeDataSource,
  fakeExecutionsRepo,
  fakeFailedRecords,
  fakeHierarchyService,
  fakeLifecycle,
  fakeMappingsRepo,
  fakeMeterHandler,
  fakeRepo,
  fakeReviewService,
  fakeSourceLocksRepo,
  realLockService,
} from './testing/sync-test-doubles';

const MM = MappedEntityType.MASTER_METER;
const SM = MappedEntityType.SUB_METER;
const ACTOR = { kind: 'user', id: 7, roleNames: [] } as never;
const NOW = new Date('2026-12-01T10:00:00.000Z');

/** What the Supabase meter inventory sends: BTU / DN20 / M-BUS / kWh (the provider's own words). */
const SUPABASE_METER = { serialNumber: 'SN-100', meterType: 'BTU', meterSize: 'DN20', communicationType: 'M-BUS', unitOfMeasure: 'kWh' };
/** The CCB codes the same meter is stored with once "BTU" is mapped to thermal-energy. */
const CANONICAL = { meterType: 'thermal-energy', meterSize: 'dn20', communicationType: 'm-bus', unitOfMeasure: 'kwh' };

/**
 * The synchronization engine with the REAL value-mapping service (over in-memory stores) in place of the pass-through fake: what a run does with a meter whose list words are mapped, unmapped, mapped
 * to a switched-off mapping or to a list value that is no longer active — and what a retry does once an administrator has stated the mapping. The page fetch is the one thing replaced.
 */
describe('SyncOrchestratorService — a meter source\'s list words go through its value mappings', () => {
  let sources: ReturnType<typeof fakeRepo<any>>;
  let mappings: ReturnType<typeof fakeMappingsRepo>;
  let executions: ReturnType<typeof fakeExecutionsRepo>;
  let recordResults: ReturnType<typeof fakeRepo<any>>;
  let sourceLocks: ReturnType<typeof fakeSourceLocksRepo>;
  let masterMeters: ReturnType<typeof fakeMeterHandler>;
  let subMeters: ReturnType<typeof fakeMeterHandler>;
  let failedRecords: ReturnType<typeof fakeFailedRecords>;
  let restAdapter: GenericRestAdapter;
  let fetchPage: jest.SpyInstance;
  let values: ReturnType<typeof buildValueMappingService>;
  let lov: ReturnType<typeof fakeLov>;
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

  const restConfig = () => encryptSecret(JSON.stringify({ baseUrl: 'https://p.example/rest/v1', authType: 'api_key', apiKey: 'k', apiKeyHeader: 'apikey' }));
  const tableSource = (types: MappedEntityType[]) => ({
    id: 1, name: 'Supabase', code: 'SUPABASE', sourceType: IntegrationSourceType.PMS, providerKey: 'custom_pms', profileVersion: null, enabled: true,
    supportedEntities: types, fieldMapping: null, ownershipRules: null, syncFrequency: null, authConfigEncrypted: restConfig(), lastSyncedAt: null,
    consecutiveFailures: 0, connectorSettings: { apiStyle: 'postgrest', overlapSeconds: 0 },
  });
  const answer = (records: Array<{ id: string; parentId?: string; fields: Record<string, unknown> }>) => ({
    records: records.map((r) => ({ externalId: r.id, externalUpdatedAt: undefined, fields: r.fields, parentExternalId: r.parentId })),
    nextCursor: null,
    hasMore: false,
  });
  const run = (options: Record<string, unknown> = {}) => service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL, ...options });
  const seedParent = (entityType: MappedEntityType, entityId: number, externalId: string) =>
    mappings.save({ entityType, entityId, source: { id: 1 }, externalId, externalUpdatedAt: null, syncHash: 'parent', externalParentId: null, sourceStatus: 'present', reviewReason: null });
  const mapBtu = (over: Record<string, unknown> = {}) =>
    values.service.create(1, { entityType: MM, fieldName: 'meterType', externalValue: 'BTU', lovCode: 'thermal-energy', ...over } as never, ACTOR);
  const failedMessage = () => recordResults._rows.find((r: any) => r.action === SyncRecordAction.FAILED);

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] }).setSystemTime(NOW);
    sources = fakeRepo();
    mappings = fakeMappingsRepo();
    sourceLocks = fakeSourceLocksRepo();
    executions = fakeExecutionsRepo(sourceLocks._rows);
    recordResults = fakeRepo();
    masterMeters = fakeMeterHandler(mappings);
    subMeters = fakeMeterHandler(mappings);
    failedRecords = fakeFailedRecords();
    lov = fakeLov();
    values = buildValueMappingService(lov);
    restAdapter = new GenericRestAdapter();
    fetchPage = jest.spyOn(restAdapter, 'fetchPage').mockResolvedValue(answer([{ id: 'mm-1', parentId: 'prop-1', fields: SUPABASE_METER }]) as never);
    service = new SyncOrchestratorService(
      sources as never, mappings as never, executions as never, recordResults as never,
      realLockService(sourceLocks, executions), failedRecords as never, fakeAdoption() as never, fakeLifecycle() as never, fakeDataSource() as never,
      restAdapter, new MockAdapter(),
      fakeHierarchyService() as never, fakeHierarchyService() as never, fakeHierarchyService() as never,
      masterMeters as never, subMeters as never, fakeReviewService() as never,
      new ProviderProfileRegistry(), values.service, buildParentResolutionService({ mappings, sources }).service,
    );
    sources.save(tableSource([MM]));
    seedParent(MappedEntityType.PROPERTY, 11, 'prop-1');
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('a MAPPED word', () => {
    it('creates the meter with the CANONICAL CCB codes, and keeps the words the source sent beside the source mapping', async () => {
      await mapBtu();

      const execution = await run();

      expect(execution).toMatchObject({ status: SyncExecutionStatus.SUCCEEDED, recordsCreated: 1, recordsFailed: 0 });
      expect(masterMeters.createCalls).toEqual([expect.objectContaining({ serialNumber: 'SN-100', ...CANONICAL, originSourceId: 1 })]);
      // a master meter is created UNPLACED: a sync never gives it a property
      expect(masterMeters.createCalls[0]).not.toHaveProperty('propertyId');
      const mapping = mappings._rows.find((m: any) => m.entityType === MM && m.externalId === 'mm-1');
      expect(mapping.externalValues).toEqual({ meterType: 'BTU', meterSize: 'DN20', communicationType: 'M-BUS', unitOfMeasure: 'kWh' }); // the originals, untouched
      expect(failedRecords._rows).toHaveLength(0);
      expect(values.issues._rows).toHaveLength(0);
    });

    it('works the same for a SUB meter', async () => {
      sources._rows[0] = tableSource([SM]);
      seedParent(MM, 21, 'mm-9');
      fetchPage.mockResolvedValue(answer([{ id: 'sm-1', parentId: 'mm-9', fields: { ...SUPABASE_METER, serialNumber: 'SUB-1' } }]) as never);
      await values.service.create(1, { entityType: SM, fieldName: 'meterType', externalValue: 'BTU', lovCode: 'thermal-energy' }, ACTOR);

      const execution = await run();

      expect(execution.recordsCreated).toBe(1);
      expect(subMeters.createCalls).toEqual([expect.objectContaining({ serialNumber: 'SUB-1', ...CANONICAL, masterMeterId: 21 })]);
      expect(mappings._rows.find((m: any) => m.entityType === SM).externalValues).toMatchObject({ meterType: 'BTU' });
    });

    it('an existing integration whose words are ALREADY list values (DN20 / M-BUS / kWh) needs no mapping and behaves as before', async () => {
      fetchPage.mockResolvedValue(answer([{ id: 'mm-1', parentId: 'prop-1', fields: { serialNumber: 'SN-1', meterType: 'Electricity', meterSize: 'DN80', communicationType: 'M-BUS', unitOfMeasure: 'kWh' } }]) as never);

      const execution = await run();

      expect(execution).toMatchObject({ status: SyncExecutionStatus.SUCCEEDED, recordsCreated: 1 });
      expect(masterMeters.createCalls[0]).toMatchObject({ meterType: 'electricity', meterSize: 'dn80', communicationType: 'm-bus', unitOfMeasure: 'kwh' });
      expect(values.mappings._rows).toHaveLength(0);
      expect(values.issues._rows).toHaveLength(0);
    });
  });

  describe('an UNMAPPED word (BTU)', () => {
    it('fails the record with a clear sentence, creates nothing, guesses nothing, adds nothing to the list — and files the word for an administrator', async () => {
      const listed = lov.entries.length;

      const execution = await run();

      expect(execution).toMatchObject({ status: SyncExecutionStatus.FAILED, recordsCreated: 0, recordsFailed: 1 });
      expect(masterMeters.createCalls).toHaveLength(0);
      expect(mappings._rows.filter((m: any) => m.entityType === MM)).toHaveLength(0); // no meter, so no source mapping either
      const failed = failedMessage();
      expect(failed.errorMessage).toMatch(/Meter type "BTU" has no mapping for this source and is not a value of the meter type list/);
      expect(failed.errorMessage).toMatch(/then retry\.$/);
      expect(lov.entries).toHaveLength(listed);
      expect(lov.entries.map((entry) => entry.code)).not.toContain('btu');
      expect(values.issues._rows).toEqual([expect.objectContaining({ fieldName: 'meterType', externalValue: 'BTU', reason: 'unmapped', occurrences: 1, lastExternalId: 'mm-1' })]);
    });

    it('waits in the retry queue as RETRYABLE (a mapping fixes it, the data is not wrong), with the same sentence', async () => {
      await run();

      expect(failedRecords._rows).toEqual([expect.objectContaining({ sourceId: 1, entityType: MM, externalId: 'mm-1', retryable: true })]);
      expect(failedRecords._rows[0].errorMessage).toMatch(/Meter type "BTU" has no mapping/);
      expect(failedMessage().retryable).toBe(true);
    });

    it('meeting the same word again only counts it — one line however many runs and meters', async () => {
      fetchPage.mockResolvedValue(answer([{ id: 'mm-1', parentId: 'prop-1', fields: SUPABASE_METER }, { id: 'mm-2', parentId: 'prop-1', fields: { ...SUPABASE_METER, serialNumber: 'SN-101' } }]) as never);

      await run();
      await run();

      expect(values.issues._rows).toHaveLength(1);
      expect(values.issues._rows[0].occurrences).toBe(4);
      expect(masterMeters.createCalls).toHaveLength(0);
    });

    it('a mapping that is switched OFF fails it the same way, saying so', async () => {
      await mapBtu({ isActive: false });

      await run();

      expect(failedMessage().errorMessage).toMatch(/mapped to "thermal-energy", but that mapping is switched off/);
      expect(values.issues._rows[0].reason).toBe('inactive_mapping');
      expect(masterMeters.createCalls).toHaveLength(0);
    });

    it('a mapping to a list value that is NO LONGER ACTIVE fails it, and the meter is not given a code that is not active', async () => {
      await mapBtu();
      lov.entries.find((entry) => entry.code === 'thermal-energy')!.isActive = false;

      await run();

      expect(failedMessage().errorMessage).toMatch(/mapped to "thermal-energy", which is not an active value of the meter type list/);
      expect(values.issues._rows[0].reason).toBe('invalid_code');
      expect(masterMeters.createCalls).toHaveLength(0);
    });

    it('a record with a word that fails does not stop the records beside it', async () => {
      fetchPage.mockResolvedValue(answer([
        { id: 'mm-1', parentId: 'prop-1', fields: SUPABASE_METER },
        { id: 'mm-2', parentId: 'prop-1', fields: { serialNumber: 'SN-OK', meterType: 'Water', meterSize: 'DN20', communicationType: 'M-BUS', unitOfMeasure: 'kWh' } },
      ]) as never);

      const execution = await run();

      expect(execution).toMatchObject({ recordsCreated: 1, recordsFailed: 1 });
      expect(masterMeters.createCalls).toEqual([expect.objectContaining({ serialNumber: 'SN-OK', meterType: 'water' })]);
    });
  });

  describe('RETRY after the administrator states the mapping', () => {
    it('brings the failed record in with the canonical codes, and empties the retry queue and the list of unmapped words', async () => {
      await run();
      expect(failedRecords._rows).toHaveLength(1);

      const saved = await mapBtu();
      expect(saved.clearedOccurrences).toBe(1); // the word leaves the administrator's list the moment it is mapped
      const execution = await service.retryRecord(1, MM, 'mm-1', 7);

      expect(execution).toMatchObject({ status: SyncExecutionStatus.SUCCEEDED, recordsCreated: 1, recordsFailed: 0 });
      expect(masterMeters.createCalls).toEqual([expect.objectContaining({ serialNumber: 'SN-100', ...CANONICAL })]);
      expect(failedRecords._rows).toHaveLength(0);
      expect(values.issues._rows).toHaveLength(0);
      expect(mappings._rows.find((m: any) => m.entityType === MM && m.externalId === 'mm-1').externalValues).toMatchObject({ meterType: 'BTU' });
    });

    it('retrying WITHOUT a mapping fails again and counts the attempt — it never succeeds by guessing', async () => {
      await run();
      await service.retryRecord(1, MM, 'mm-1', 7);

      expect(masterMeters.createCalls).toHaveLength(0);
      expect(failedRecords._rows[0].attempts).toBe(2);
      expect(values.issues._rows[0].occurrences).toBe(2);
    });

    it('an incremental run steps back to the failed record, so the next scheduled sync brings it in once the mapping exists', async () => {
      await run();
      await mapBtu();

      const execution = await run({ syncType: SyncType.INCREMENTAL });

      expect(execution.recordsCreated).toBe(1);
      expect(failedRecords._rows).toHaveLength(0);
    });
  });

  describe('an UPDATE of a meter the source already supplied', () => {
    const seedLinkedMeter = () => {
      const id = masterMeters.seed({ serialNumber: 'SN-100', meterType: 'water', meterSize: 'dn20', communicationType: 'm-bus', unitOfMeasure: 'kwh' });
      mappings.save({ entityType: MM, entityId: id, source: { id: 1 }, externalId: 'mm-1', externalUpdatedAt: null, syncHash: 'stale', externalParentId: null, sourceStatus: 'present', reviewReason: null, externalValues: { meterType: 'Water' } });
      return id;
    };

    it('an unmapped new word fails the record BEFORE anything is written: the meter keeps the code it has, and so does the mapping', async () => {
      const id = seedLinkedMeter();

      const execution = await run();

      expect(execution).toMatchObject({ status: SyncExecutionStatus.FAILED, recordsFailed: 1 });
      expect(masterMeters.updateCalls).toHaveLength(0);
      expect(masterMeters.rows[id]).toMatchObject({ meterType: 'water' });
      const link = mappings._rows.find((m: any) => m.entityType === MM && m.externalId === 'mm-1');
      expect(link.syncHash).toBe('stale'); // not marked as applied: the next run looks again
      expect(link.externalValues).toEqual({ meterType: 'Water' });
      expect(failedRecords._rows).toEqual([expect.objectContaining({ retryable: true })]);
    });

    it('once the word is mapped, a retry writes the canonical code and refreshes the words kept from the source', async () => {
      const id = seedLinkedMeter();
      await run();
      await mapBtu();

      const execution = await service.retryRecord(1, MM, 'mm-1', 7);

      expect(execution.recordsUpdated).toBe(1);
      expect(masterMeters.updateCalls[0].dto).toMatchObject({ meterType: 'thermal-energy' });
      expect(masterMeters.rows[id]).toMatchObject({ meterType: 'thermal-energy' });
      expect(mappings._rows.find((m: any) => m.entityType === MM && m.externalId === 'mm-1').externalValues).toEqual({ meterType: 'BTU', meterSize: 'DN20', communicationType: 'M-BUS', unitOfMeasure: 'kWh' });
      expect(failedRecords._rows).toHaveLength(0);
    });
  });

  describe('a PREVIEW', () => {
    it('reports the record as one that would fail, with the word named — and writes NOTHING (no queue entry, no unmapped-word row, no run)', async () => {
      const preview = await service.previewSync(1, { syncType: SyncType.FULL });

      expect(preview.totals).toMatchObject({ fetched: 1, failed: 1, create: 0 });
      expect(preview.entities[0].samples).toEqual([expect.objectContaining({ action: 'failed', externalId: 'mm-1', reason: expect.stringMatching(/Meter type "BTU" has no mapping/) })]);
      expect(values.issues._rows).toHaveLength(0);
      expect(failedRecords._rows).toHaveLength(0);
      expect(executions._rows).toHaveLength(0);
      expect(masterMeters.createCalls).toHaveLength(0);
    });

    it('counts it as a create once the word is mapped', async () => {
      await mapBtu();

      const preview = await service.previewSync(1, { syncType: SyncType.FULL });

      expect(preview.totals).toMatchObject({ create: 1, failed: 0 });
    });
  });
});
