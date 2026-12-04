import { BadRequestException, ConflictException } from '@nestjs/common';
import { SyncOrchestratorService, backoffDelayMs } from './sync-orchestrator.service';
import { GenericRestAdapter } from '../adapters/generic-rest.adapter';
import { MockAdapter } from '../adapters/mock.adapter';
import { IntegrationSourceType } from '../entities/integration-source.entity';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { SyncExecutionStatus, SyncTriggerType, SyncType } from '../entities/sync-execution.entity';
import { SyncRecordAction } from '../entities/sync-record-result.entity';
import { encryptSecret } from '../../../common/utils/encryption.util';
import { ProviderProfileRegistry } from '../provider-profile/provider-profile.registry';
import { AdoptionAmbiguityError, DuplicateSourceRecordError } from '../master-data/master-data-adoption.service';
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
  fakeValueMappings,
  realLockService,
} from './testing/sync-test-doubles';
import { buildParentResolutionService } from '../parent-resolution/testing/parent-resolution-test-doubles';

/**
 * What the engine does for master data beyond "create and update": the retry queue and the window an incremental run looks back over, a configuration that is broken before a run can start, a run that starts
 * in the background, validation, adoption, deleted / inactive / stale records, parent changes, and the lifecycle of records that left the source. The fakes are the shared in-memory doubles; the page fetch is the
 * one thing replaced (the REST adapter's own behaviour has its own specs).
 */
describe('SyncOrchestratorService — master data lifecycle, retry queue, preflight and background runs', () => {
  const NOW = new Date('2026-11-29T10:00:00.000Z');
  let sources: ReturnType<typeof fakeRepo<any>>;
  let mappings: ReturnType<typeof fakeMappingsRepo>;
  let executions: ReturnType<typeof fakeExecutionsRepo>;
  let recordResults: ReturnType<typeof fakeRepo<any>>;
  let sourceLocks: ReturnType<typeof fakeSourceLocksRepo>;
  let communities: ReturnType<typeof fakeHierarchyService>;
  let properties: ReturnType<typeof fakeHierarchyService>;
  let units: ReturnType<typeof fakeHierarchyService>;
  let failedRecords: ReturnType<typeof fakeFailedRecords>;
  let adoption: ReturnType<typeof fakeAdoption>;
  let lifecycle: ReturnType<typeof fakeLifecycle>;
  let dataSource: ReturnType<typeof fakeDataSource>;
  let restAdapter: GenericRestAdapter;
  let service: SyncOrchestratorService;
  let fetchPage: jest.SpyInstance;
  let originalKey: string | undefined;

  beforeAll(() => {
    originalKey = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64');
  });
  afterAll(() => {
    if (originalKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = originalKey;
  });

  const restConfig = (over: Record<string, unknown> = {}) => encryptSecret(JSON.stringify({ baseUrl: 'https://api.provider.example', authType: 'none', ...over }));
  const makeSource = (over: Record<string, unknown> = {}) => ({
    id: 1,
    name: 'Estate DB',
    code: 'ESTATE_DB',
    sourceType: IntegrationSourceType.PMS,
    providerKey: 'custom_pms',
    profileVersion: null,
    enabled: true,
    supportedEntities: [MappedEntityType.COMMUNITY],
    fieldMapping: null,
    ownershipRules: null,
    syncFrequency: null,
    authConfigEncrypted: restConfig(),
    lastSyncedAt: null,
    consecutiveFailures: 0,
    connectorSettings: null,
    ...over,
  });
  type Rec = { id: string; fields?: Record<string, unknown>; updatedAt?: string; parentId?: string; state?: { deleted: boolean; inactive: boolean; reason?: string } };
  const page = (records: Rec[], extra: Record<string, unknown> = {}) => ({
    records: records.map((r) => ({ externalId: r.id, externalUpdatedAt: r.updatedAt ? new Date(r.updatedAt) : undefined, fields: r.fields ?? {}, parentExternalId: r.parentId, ...(r.state ? { sourceState: r.state } : {}) })),
    nextCursor: null,
    hasMore: false,
    ...extra,
  });
  const run = (options: Record<string, unknown> = {}) => service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL, ...options });
  const seedMapping = (entityType: MappedEntityType, entityId: number, externalId: string, over: Record<string, unknown> = {}) =>
    mappings.save({ entityType, entityId, source: { id: 1 }, externalId, externalUpdatedAt: null, syncHash: 'old', externalParentId: null, sourceStatus: 'present', reviewReason: null, ...over });

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] }).setSystemTime(NOW);
    sources = fakeRepo();
    mappings = fakeMappingsRepo();
    sourceLocks = fakeSourceLocksRepo();
    executions = fakeExecutionsRepo(sourceLocks._rows);
    recordResults = fakeRepo();
    communities = fakeHierarchyService();
    properties = fakeHierarchyService();
    units = fakeHierarchyService();
    failedRecords = fakeFailedRecords();
    adoption = fakeAdoption();
    lifecycle = fakeLifecycle();
    dataSource = fakeDataSource();
    restAdapter = new GenericRestAdapter();
    fetchPage = jest.spyOn(restAdapter, 'fetchPage').mockResolvedValue(page([{ id: 'c-1', fields: { name: 'Palm Tower', communityCode: 'PT-1' } }]) as never);
    service = new SyncOrchestratorService(
      sources as never, mappings as never, executions as never, recordResults as never,
      realLockService(sourceLocks, executions), failedRecords as never, adoption as never, lifecycle as never, dataSource as never,
      restAdapter, new MockAdapter(),
      communities as never, properties as never, units as never,
      fakeMeterHandler() as never, fakeMeterHandler() as never, fakeReviewService() as never,
      new ProviderProfileRegistry(), fakeValueMappings() as never, buildParentResolutionService({ mappings, sources }).service,
    );
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('the retry queue: an incremental run never steps past a record that failed', () => {
    const propertySource = (over: Record<string, unknown> = {}) => makeSource({ supportedEntities: [MappedEntityType.PROPERTY], connectorSettings: { overlapSeconds: 0 }, ...over });

    it('queues a record whose parent has not arrived, and the next incremental run reaches back to ITS time, not the newest', async () => {
      sources.save(propertySource());
      seedMapping(MappedEntityType.PROPERTY, 50, 'p-0', { externalUpdatedAt: new Date('2026-01-10T00:00:00Z') });
      fetchPage.mockResolvedValueOnce(page([{ id: 'p-1', updatedAt: '2026-01-05T00:00:00Z', parentId: 'c-missing', fields: { name: 'Tower A', propertyCode: 'TA' } }]) as never);

      const first = await run({ syncType: SyncType.INCREMENTAL });

      expect(first).toMatchObject({ status: SyncExecutionStatus.FAILED, recordsFailed: 1 });
      expect(failedRecords._rows).toEqual([expect.objectContaining({ sourceId: 1, entityType: 'properties', externalId: 'p-1', retryable: true, externalUpdatedAt: new Date('2026-01-05T00:00:00Z') })]);
      expect(fetchPage.mock.calls[0][0].updatedSince).toEqual(new Date('2026-01-10T00:00:00Z')); // the mark of what was applied

      fetchPage.mockResolvedValueOnce(page([]) as never);
      await run({ syncType: SyncType.INCREMENTAL });
      expect(fetchPage.mock.calls[1][0].updatedSince).toEqual(new Date('2026-01-05T00:00:00Z')); // reaches back to the failed record
    });

    it('lets go of it once the record is processed — the window returns to the newest applied change', async () => {
      sources.save(propertySource());
      const community = communities.seed({ name: 'C', communityCode: 'C' });
      seedMapping(MappedEntityType.COMMUNITY, community, 'c-1');
      seedMapping(MappedEntityType.PROPERTY, 50, 'p-0', { externalUpdatedAt: new Date('2026-01-10T00:00:00Z') });
      failedRecords._rows.push({ id: 1, sourceId: 1, entityType: 'properties', externalId: 'p-1', externalUpdatedAt: new Date('2026-01-05T00:00:00Z'), retryable: true, attempts: 1 });
      fetchPage.mockResolvedValueOnce(page([{ id: 'p-1', updatedAt: '2026-01-05T00:00:00Z', parentId: 'c-1', fields: { name: 'Tower A', propertyCode: 'TA' } }]) as never);

      const result = await run({ syncType: SyncType.INCREMENTAL });

      expect(result).toMatchObject({ status: SyncExecutionStatus.SUCCEEDED, recordsCreated: 1 });
      expect(fetchPage.mock.calls[0][0].updatedSince).toEqual(new Date('2026-01-05T00:00:00Z')); // it was asked for…
      expect(failedRecords._rows).toHaveLength(0); // …and is no longer queued
      fetchPage.mockResolvedValueOnce(page([]) as never);
      await run({ syncType: SyncType.INCREMENTAL });
      expect(fetchPage.mock.calls[1][0].updatedSince).toEqual(new Date('2026-01-10T00:00:00Z'));
    });

    it('reads the entity in FULL when a queued failure has no change time (nothing can bound it)', async () => {
      sources.save(propertySource());
      seedMapping(MappedEntityType.PROPERTY, 50, 'p-0', { externalUpdatedAt: new Date('2026-01-10T00:00:00Z') });
      failedRecords._rows.push({ id: 1, sourceId: 1, entityType: 'properties', externalId: 'p-9', externalUpdatedAt: null, retryable: true, attempts: 2 });
      fetchPage.mockResolvedValueOnce(page([]) as never);

      await run({ syncType: SyncType.INCREMENTAL });

      expect(fetchPage.mock.calls[0][0].updatedSince).toBeNull();
    });

    it('does not let a failure that no retry can cure drag the window back (it needs a source change or a mapping change, then "Retry failed records")', async () => {
      sources.save(propertySource());
      seedMapping(MappedEntityType.PROPERTY, 50, 'p-0', { externalUpdatedAt: new Date('2026-01-10T00:00:00Z') });
      failedRecords._rows.push({ id: 1, sourceId: 1, entityType: 'properties', externalId: 'p-bad', externalUpdatedAt: new Date('2026-01-02T00:00:00Z'), retryable: false, attempts: 3 });
      fetchPage.mockResolvedValueOnce(page([]) as never);

      await run({ syncType: SyncType.INCREMENTAL });

      expect(fetchPage.mock.calls[0][0].updatedSince).toEqual(new Date('2026-01-10T00:00:00Z'));
    });

    it('one record that keeps failing is ONE queue row with a growing attempt count', async () => {
      sources.save(propertySource());
      fetchPage.mockResolvedValue(page([{ id: 'p-1', updatedAt: '2026-01-05T00:00:00Z', parentId: 'c-missing', fields: { name: 'Tower A', propertyCode: 'TA' } }]) as never);
      await run();
      await run();
      await run();
      expect(failedRecords._rows).toHaveLength(1);
      expect(failedRecords._rows[0].attempts).toBe(3);
    });

    it('retryQueuedFailures re-reads, in full and in the background, the entity types that have queued records and the levels above them (a record waiting for a new parent needs it read first)', async () => {
      sources.save(makeSource({ supportedEntities: [MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY, MappedEntityType.UNIT] }));
      await expect(service.retryQueuedFailures(1, 5)).rejects.toThrow(BadRequestException);
      failedRecords._rows.push({ id: 1, sourceId: 1, entityType: 'properties', externalId: 'p-1', retryable: false, attempts: 1 });
      fetchPage.mockResolvedValue(page([]) as never);

      const started = await service.retryQueuedFailures(1, 5);
      await service.whenIdle();

      expect(started).toMatchObject({ syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL, triggeredBy: 5, entityTypes: ['communities', 'properties'] });
      expect(fetchPage.mock.calls.map((c) => c[0].entityType)).toEqual(['communities', 'properties']);
    });

    it('a queued unit reads the whole hierarchy above it; a community alone reads only communities; a level the source does not supply is never read', async () => {
      fetchPage.mockResolvedValue(page([]) as never);
      sources.save(makeSource({ supportedEntities: [MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY, MappedEntityType.UNIT] }));
      failedRecords._rows.push({ id: 1, sourceId: 1, entityType: 'units', externalId: 'u-1', retryable: true, attempts: 1 });
      expect((await service.retryQueuedFailures(1, 5)).entityTypes).toEqual(['communities', 'properties', 'units']);
      await service.whenIdle();

      failedRecords._rows.length = 0;
      failedRecords._rows.push({ id: 2, sourceId: 1, entityType: 'communities', externalId: 'c-1', retryable: true, attempts: 1 });
      expect((await service.retryQueuedFailures(1, 5)).entityTypes).toEqual(['communities']);
      await service.whenIdle();

      // a source that supplies no communities (its properties hang under communities CCB already holds): the missing level is not invented
      sources.save(makeSource({ supportedEntities: [MappedEntityType.PROPERTY, MappedEntityType.UNIT] }));
      failedRecords._rows.length = 0;
      failedRecords._rows.push({ id: 3, sourceId: 1, entityType: 'units', externalId: 'u-2', retryable: true, attempts: 1 });
      expect((await service.retryQueuedFailures(1, 5)).entityTypes).toEqual(['properties', 'units']);
      await service.whenIdle();
    });
  });

  describe('a configuration that is broken before a run can start is a FAILED RUN, recorded and backed off — not an error thrown at whoever started it', () => {
    // factories, not values: the encryption key is set in beforeAll, after the table below is built
    it.each([
      ['connector settings that are not valid', () => ({ connectorSettings: { apiStyle: 'graphql' } }), /connector settings are not valid: The API style must be/],
      ['a connection with no Base URL', () => ({ authConfigEncrypted: restConfig({ baseUrl: '' }) }), /no usable Base URL/],
      ['a connection that cannot be read', () => ({ authConfigEncrypted: 'not.a.ciphertext' }), /could not be read/],
    ])('%s', async (_name, over, message) => {
      sources.save(makeSource({ syncFrequency: '* * * * *', ...over() }));

      const execution = await run();

      expect(execution).toMatchObject({ status: SyncExecutionStatus.FAILED, recordsFetched: 0, errorSummary: expect.stringMatching(message) });
      expect(executions._rows).toHaveLength(1); // it is in the history, with its reason
      expect(sourceLocks.insert).not.toHaveBeenCalled(); // no lock was taken for a run that could not start
      expect(fetchPage).not.toHaveBeenCalled();
      expect(sources._rows[0]).toMatchObject({ consecutiveFailures: 1, lastSyncStatus: 'failed', lastError: expect.stringMatching(message) });
      expect(sources._rows[0].lastFailureAt).toBeInstanceOf(Date);
    });

    it('moves the next scheduled attempt out by the back-off, so a source scheduled every minute is not retried every minute for ever', async () => {
      sources.save(makeSource({ syncFrequency: '* * * * *', connectorSettings: { apiStyle: 'graphql' } }));

      await run();
      const afterFirst = sources._rows[0].nextScheduledSyncAt as Date;
      expect(afterFirst.getTime() - NOW.getTime()).toBe(backoffDelayMs(1)); // 2 minutes, not the 1 minute of its schedule

      await run();
      const afterSecond = sources._rows[0].nextScheduledSyncAt as Date;
      expect(sources._rows[0].consecutiveFailures).toBe(2);
      expect(afterSecond.getTime() - NOW.getTime()).toBe(backoffDelayMs(2)); // 4 minutes
    });

    it('grows 2, 4, 8 … minutes and never beyond six hours', () => {
      expect([1, 2, 3, 4].map(backoffDelayMs)).toEqual([2, 4, 8, 16].map((m) => m * 60_000));
      expect(backoffDelayMs(50)).toBe(6 * 60 * 60 * 1000);
    });

    it('a manual-only source has no next attempt to move, but the failure is still counted and shown', async () => {
      sources.save(makeSource({ syncFrequency: 'manual', connectorSettings: { apiStyle: 'graphql' } }));
      await run();
      expect(sources._rows[0]).toMatchObject({ consecutiveFailures: 1, nextScheduledSyncAt: null });
    });

    it('a run that gets through resets the count and clears the last error; a scheduled start that cannot happen is counted by noteScheduledStartFailure', async () => {
      sources.save(makeSource({ consecutiveFailures: 3, lastError: 'old', syncFrequency: 'hourly' }));
      const done = await run();
      expect(done.status).toBe(SyncExecutionStatus.SUCCEEDED);
      expect(sources._rows[0]).toMatchObject({ consecutiveFailures: 0, lastError: null, lastSyncStatus: 'succeeded' });

      await service.noteScheduledStartFailure(1, 'This source has no supported entities configured to sync.');
      expect(sources._rows[0]).toMatchObject({ consecutiveFailures: 1, lastError: 'This source has no supported entities configured to sync.' });
    });

    it('a fetch that fails for good (a refused key) fails the run once — it is not asked three times', async () => {
      sources.save(makeSource());
      const { ExternalFetchError } = await import('../adapters/external-fetch.error');
      fetchPage.mockRejectedValue(new ExternalFetchError('The external system responded with HTTP 401 while fetching communities.', 'unauthorized', false, 401));

      const execution = await run();

      expect(execution).toMatchObject({ status: SyncExecutionStatus.FAILED, errorSummary: expect.stringContaining('HTTP 401') });
      expect(fetchPage).toHaveBeenCalledTimes(1);
      expect(sources._rows[0].consecutiveFailures).toBe(1);
    });

    it('a SCHEDULED source whose credentials are refused stops its schedule — a refusal is never retried on a timer because that can lock the account — and says so', async () => {
      sources.save(makeSource({ syncFrequency: 'hourly' }));
      const { ExternalFetchError } = await import('../adapters/external-fetch.error');
      fetchPage.mockRejectedValue(new ExternalFetchError('HTTP 403', 'forbidden', false, 403));

      await run();

      expect(sources._rows[0]).toMatchObject({ consecutiveFailures: 1, nextScheduledSyncAt: null, lastSyncStatus: 'failed', lastError: expect.stringMatching(/refused the credentials.*paused/) });
      expect(fetchPage).toHaveBeenCalledTimes(1);
    });

    it('an ordinary failure (a server error) still only backs off — the schedule keeps its next attempt', async () => {
      sources.save(makeSource({ syncFrequency: 'hourly' }));
      const { ExternalFetchError } = await import('../adapters/external-fetch.error');
      fetchPage.mockRejectedValue(new ExternalFetchError('HTTP 500', 'server', false, 500));

      await run();

      expect(sources._rows[0].nextScheduledSyncAt).toBeInstanceOf(Date);
      expect(sources._rows[0].lastError).not.toMatch(/credentials/);
    });

    it('scrubs a credential and an address out of an error before it is stored (a second layer behind the adapter’s own)', async () => {
      sources.save(makeSource({ authConfigEncrypted: restConfig({ authType: 'api_key', apiKey: 'SECRETKEY123456' }) }));
      const { ExternalFetchError } = await import('../adapters/external-fetch.error');
      fetchPage.mockRejectedValue(new ExternalFetchError('failed calling https://api.provider.example/x?apikey=SECRETKEY123456 with Bearer abcdefghijklmnop', 'config', false));

      const execution = await run();

      expect(execution.errorSummary).not.toMatch(/SECRETKEY123456|api\.provider\.example|abcdefghijklmnop/);
      expect(sources._rows[0].lastError).not.toMatch(/SECRETKEY123456|api\.provider\.example|abcdefghijklmnop/);
    });
  });

  describe('a manual sync runs in the BACKGROUND, under the same lock', () => {
    it('answers at once with the RUNNING execution while the run goes on, then finishes and releases the lock', async () => {
      sources.save(makeSource());
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      fetchPage.mockImplementation(async () => { await gate; return page([{ id: 'c-1', fields: { name: 'Palm Tower', communityCode: 'PT-1' } }]); });

      const started = await service.startSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL, triggeredByUserId: 7 });

      expect(started).toMatchObject({ status: SyncExecutionStatus.RUNNING, triggeredBy: 7 });
      expect(sourceLocks._rows).toHaveLength(1); // held while it runs
      expect(sourceLocks._rows[0].executionId).toBe(started.id);

      release();
      await service.whenIdle();

      expect(executions._rows[0]).toMatchObject({ status: SyncExecutionStatus.SUCCEEDED, recordsCreated: 1 });
      expect(executions._rows[0].finishedAt).toBeInstanceOf(Date);
      expect(sourceLocks._rows).toHaveLength(0);
    });

    it('refuses a second run of the same source while one is running — manual or scheduled', async () => {
      sources.save(makeSource());
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      fetchPage.mockImplementation(async () => { await gate; return page([]); });

      await service.startSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });

      await expect(service.startSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL })).rejects.toThrow(ConflictException);
      await expect(run()).rejects.toThrow('A sync is already running for this source.');
      release();
      await service.whenIdle();
      await expect(run()).resolves.toBeDefined(); // free again
    });

    it('a background run that fails is a failed execution — never an unhandled rejection — and still releases the lock', async () => {
      sources.save(makeSource());
      fetchPage.mockRejectedValue(new (await import('../adapters/external-fetch.error')).ExternalFetchError('Not found.', 'not_found', false, 404));

      const started = await service.startSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });
      await service.whenIdle();

      expect(started.id).toBe(executions._rows[0].id);
      expect(executions._rows[0].status).toBe(SyncExecutionStatus.FAILED);
      expect(sourceLocks._rows).toHaveLength(0);
    });

    it('a manual start with a broken configuration answers with the failed execution, not an error', async () => {
      sources.save(makeSource({ connectorSettings: { apiStyle: 'graphql' } }));
      const result = await service.startSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL });
      expect(result.status).toBe(SyncExecutionStatus.FAILED);
      expect(sourceLocks.insert).not.toHaveBeenCalled();
    });
  });

  describe('every record is validated before anything is written — and never silently dropped', () => {
    it('fails a record whose value does not fit, naming the field and the limit, with no retry — and still creates the others of the page', async () => {
      sources.save(makeSource());
      fetchPage.mockResolvedValue(page([
        { id: 'c-1', fields: { name: 'Palm Tower', communityCode: 'PT-1' } },
        { id: 'c-2', fields: { name: 'x'.repeat(200), communityCode: 'PT-2' } },
        { id: 'c-3', fields: { name: 'Marina', communityCode: 'MR-3' } },
      ]) as never);

      const execution = await run();

      expect(execution).toMatchObject({ status: SyncExecutionStatus.PARTIALLY_FAILED, recordsCreated: 2, recordsFailed: 1 });
      expect(communities.createCalls.map((c) => c.communityCode)).toEqual(['PT-1', 'MR-3']);
      const failed = recordResults._rows.find((r) => r.action === SyncRecordAction.FAILED);
      expect(failed).toMatchObject({ externalId: 'c-2', retryable: false, errorMessage: 'name is too long (200 characters; at most 160).' });
      expect(failedRecords._rows).toEqual([expect.objectContaining({ externalId: 'c-2', retryable: false })]);
    });

    it('writes the values as the source sent them — spaces kept, a blank text kept — and a field it did not send as NULL, not as the column default', async () => {
      sources.save(makeSource({ supportedEntities: [MappedEntityType.COMMUNITY] }));
      fetchPage.mockResolvedValue(page([{ id: 'c-1', fields: { name: '  Palm Tower ', communityCode: ' PT-1 ', city: '  ' } }]) as never);
      await run();
      expect(communities.createCalls[0]).toEqual({ name: '  Palm Tower ', communityCode: ' PT-1 ', city: '  ', country: null });
    });

    it('reports a row the source sent that could not be read — with its id when it has one — as a failed record that is not retried, and counts it as fetched', async () => {
      sources.save(makeSource());
      fetchPage.mockResolvedValue(page([{ id: 'c-1', fields: { name: 'Palm Tower', communityCode: 'PT-1' } }], { invalid: [{ externalId: 'bad-1', message: 'communities record at index 1 is missing a string/number "id".' }, { externalId: null, message: 'communities record at index 2 is not an object.' }] }) as never);

      const execution = await run();

      expect(execution).toMatchObject({ recordsFetched: 3, recordsCreated: 1, recordsFailed: 2, status: SyncExecutionStatus.PARTIALLY_FAILED });
      expect(recordResults._rows.filter((r) => r.action === SyncRecordAction.FAILED).map((r) => [r.externalId, r.retryable])).toEqual([['bad-1', false], ['(no id, page 1)', false]]);
      expect(failedRecords._rows.map((r) => r.externalId)).toEqual(['bad-1']); // a row with no id cannot be queued, but it is in the history
    });
  });

  describe('adoption — a record CCB already holds is linked, not created a second time', () => {
    it('links the existing record to the external one, brings its owned fields up to date, audits it, and counts it as updated', async () => {
      sources.save(makeSource());
      const existing = communities.seed({ name: 'Old Name', communityCode: 'PT-1' });
      adoption.findCandidate.mockResolvedValue({ entityId: existing, matchedBy: 'community code "PT-1"' } as never);
      fetchPage.mockResolvedValue(page([{ id: 'c-1', updatedAt: '2026-11-20T00:00:00Z', fields: { name: 'Palm Tower', communityCode: 'PT-1' } }]) as never);

      const execution = await run();

      expect(communities.createCalls).toHaveLength(0); // nothing created twice
      expect(communities.updateCalls).toEqual([{ id: existing, dto: { name: 'Palm Tower' } }]);
      expect(mappings._rows).toEqual([expect.objectContaining({ entityType: 'communities', entityId: existing, externalId: 'c-1', sourceStatus: 'present', syncHash: expect.any(String) })]);
      expect(adoption.recordAdoption).toHaveBeenCalledTimes(1);
      expect(recordResults._rows[0]).toMatchObject({ action: SyncRecordAction.ADOPTED, ccbEntityId: existing, errorMessage: expect.stringContaining('Linked to the existing record by community code "PT-1" and brought up to date') });
      expect(execution).toMatchObject({ status: SyncExecutionStatus.SUCCEEDED, recordsUpdated: 1, recordsCreated: 0 });

      const again = await run(); // linked now: unchanged is skipped
      expect(again).toMatchObject({ recordsSkipped: 1, recordsUpdated: 0 });
    });

    it.each([
      ['two source rows describe the same record', new DuplicateSourceRecordError('already linked to another record of this source')],
      ['two CCB records could be meant', new AdoptionAmbiguityError('More than one community has the code "PT-1".')],
    ])('refuses, without writing anything and without a retry, when %s', async (_name, error) => {
      sources.save(makeSource());
      adoption.findCandidate.mockRejectedValue(error);
      const execution = await run();
      expect(execution).toMatchObject({ status: SyncExecutionStatus.FAILED, recordsFailed: 1 });
      expect(communities.createCalls).toHaveLength(0);
      expect(mappings._rows).toHaveLength(0);
      expect(recordResults._rows[0]).toMatchObject({ action: SyncRecordAction.FAILED, retryable: false });
    });

    it('says what happened when the entity’s own unique key refuses a create (a deleted record may still hold the code) — never "benign"', async () => {
      sources.save(makeSource());
      communities.create.mockRejectedValueOnce({ code: 'ER_DUP_ENTRY' });
      const execution = await run();
      expect(execution.recordsFailed).toBe(1);
      expect(recordResults._rows[0]).toMatchObject({ action: SyncRecordAction.FAILED, retryable: false, errorMessage: expect.stringContaining('may be a deleted record that still holds the key') });
    });
  });

  describe('a record that says it is deleted or inactive at the source', () => {
    it('is never created when CCB does not know it', async () => {
      sources.save(makeSource());
      fetchPage.mockResolvedValue(page([{ id: 'c-1', fields: { name: 'Palm Tower', communityCode: 'PT-1' }, state: { deleted: true, inactive: false, reason: 'deleted at the source (2026-11-01)' } }]) as never);
      const execution = await run();
      expect(communities.createCalls).toHaveLength(0);
      expect(lifecycle.markGone).not.toHaveBeenCalled();
      expect(recordResults._rows[0]).toMatchObject({ action: SyncRecordAction.SKIPPED, errorMessage: expect.stringContaining('Not created: deleted at the source') });
      expect(execution).toMatchObject({ status: SyncExecutionStatus.SUCCEEDED, recordsSkipped: 1 });
    });

    it('is handed to the lifecycle step when it is linked — deleted → "deleted", inactive → "inactive" — and the outcome is the history’s', async () => {
      sources.save(makeSource());
      const a = communities.seed({ communityCode: 'A' });
      const b = communities.seed({ communityCode: 'B' });
      seedMapping(MappedEntityType.COMMUNITY, a, 'c-1');
      seedMapping(MappedEntityType.COMMUNITY, b, 'c-2');
      lifecycle.markGone.mockResolvedValueOnce({ action: SyncRecordAction.ARCHIVED, entityId: a, message: 'archived' } as never);
      lifecycle.markGone.mockResolvedValueOnce({ action: SyncRecordAction.REVIEW, entityId: b, message: 'in use' } as never);
      fetchPage.mockResolvedValue(page([
        { id: 'c-1', fields: { name: 'A', communityCode: 'A' }, state: { deleted: true, inactive: false, reason: 'deleted' } },
        { id: 'c-2', fields: { name: 'B', communityCode: 'B' }, state: { deleted: false, inactive: true, reason: 'closed' } },
      ]) as never);

      const execution = await run();

      expect(lifecycle.markGone.mock.calls.map((c) => c[3])).toEqual(['deleted', 'inactive']);
      expect(recordResults._rows.map((r) => r.action)).toEqual([SyncRecordAction.ARCHIVED, SyncRecordAction.REVIEW]);
      expect(execution).toMatchObject({ recordsUpdated: 1, recordsSkipped: 1, status: SyncExecutionStatus.SUCCEEDED });
      expect(communities.updateCalls).toHaveLength(0); // a record that left the source is not "updated" from its stale fields
    });
  });

  describe('an older version never overwrites a newer one (a late or replayed delivery)', () => {
    it('skips a record older than what CCB already applied, writing nothing', async () => {
      sources.save(makeSource());
      const id = communities.seed({ name: 'Newer', communityCode: 'PT-1' });
      seedMapping(MappedEntityType.COMMUNITY, id, 'c-1', { externalUpdatedAt: new Date('2026-11-20T00:00:00Z') });
      fetchPage.mockResolvedValue(page([{ id: 'c-1', updatedAt: '2026-11-01T00:00:00Z', fields: { name: 'Stale', communityCode: 'PT-1' } }]) as never);

      const execution = await run();

      expect(communities.updateCalls).toHaveLength(0);
      expect(recordResults._rows[0]).toMatchObject({ action: SyncRecordAction.SKIPPED, errorMessage: expect.stringContaining('Older than the version CCB already holds') });
      expect(mappings._rows[0].externalUpdatedAt).toEqual(new Date('2026-11-20T00:00:00Z')); // the mark never moves backwards
      expect(execution.recordsSkipped).toBe(1);
    });

    it('moves the mark forward for a newer record and never back', async () => {
      sources.save(makeSource());
      const id = communities.seed({ name: 'Old', communityCode: 'PT-1' });
      seedMapping(MappedEntityType.COMMUNITY, id, 'c-1', { externalUpdatedAt: new Date('2026-11-10T00:00:00Z') });
      fetchPage.mockResolvedValue(page([{ id: 'c-1', updatedAt: '2026-11-25T00:00:00Z', fields: { name: 'New', communityCode: 'PT-1' } }]) as never);
      await run();
      expect(mappings._rows[0].externalUpdatedAt).toEqual(new Date('2026-11-25T00:00:00Z'));
      expect(communities.updateCalls).toEqual([{ id, dto: { name: 'New' } }]);
    });
  });

  describe('a parent that changed at the source', () => {
    const arrange = (over: { current?: number; verdict?: Record<string, unknown> } = {}) => {
      sources.save(makeSource({ supportedEntities: [MappedEntityType.PROPERTY] }));
      seedMapping(MappedEntityType.COMMUNITY, 1, 'c-1');
      seedMapping(MappedEntityType.COMMUNITY, 2, 'c-2');
      const property = properties.seed({ name: 'Tower A', propertyCode: 'TA' });
      seedMapping(MappedEntityType.PROPERTY, property, 'p-1', { externalParentId: 'c-1' });
      dataSource.parents[`properties:${property}`] = over.current ?? 1;
      if (over.verdict) lifecycle.checkReparent.mockResolvedValue(over.verdict as never);
      fetchPage.mockResolvedValue(page([{ id: 'p-1', parentId: 'c-2', fields: { name: 'Tower A (renamed)', propertyCode: 'TA' } }]) as never);
      return property;
    };

    it('is followed: the property moves to the new community and the move is audited', async () => {
      const property = arrange();
      const execution = await run();

      expect(properties.updateCalls).toEqual([{ id: property, dto: { communityId: 2, name: 'Tower A (renamed)' } }]);
      expect(lifecycle.recordReparent).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }), 'properties', property, 1, 2, 'c-2', expect.anything());
      expect(mappings._rows.find((m) => m.externalId === 'p-1')).toMatchObject({ externalParentId: 'c-2' });
      expect(recordResults._rows[0]).toMatchObject({ action: SyncRecordAction.UPDATED, errorMessage: 'Moved to the parent the source names.' });
      expect(execution.recordsUpdated).toBe(1);
    });

    it('is NOT followed when the unit is in use: the move is held for a person, flagged, and looked at again next run', async () => {
      const property = arrange({ verdict: { allowed: false, hold: true, reason: 'Its property changed at the source, but it has an open meter assignment: the unit was not moved. A person has to move it.' } });
      const execution = await run();

      expect(properties.updateCalls).toEqual([{ id: property, dto: { name: 'Tower A (renamed)' } }]); // the other fields still follow; the parent does not
      expect(lifecycle.flagForReview).toHaveBeenCalledWith(expect.anything(), 'properties', expect.anything(), expect.stringMatching(/^Parent changed at the source: /), expect.anything());
      const mapping = mappings._rows.find((m) => m.externalId === 'p-1');
      expect(mapping).toMatchObject({ syncHash: null, reviewReason: expect.stringMatching(/^Parent changed at the source: /) });
      expect(recordResults._rows.find((r) => r.action === SyncRecordAction.REVIEW)).toBeDefined();
      expect(execution.status).toBe(SyncExecutionStatus.SUCCEEDED);
    });

    it('clears the hold when the person has moved it (the parents agree again)', async () => {
      const property = arrange({ current: 2 }); // already under c-2
      mappings._rows.find((m) => m.externalId === 'p-1')!.reviewReason = 'Parent changed at the source: held earlier';
      await run();
      expect(properties.updateCalls[0].dto).not.toHaveProperty('communityId');
      expect(mappings._rows.find((m) => m.externalId === 'p-1')).toMatchObject({ reviewReason: null, externalParentId: 'c-2' });
      expect(property).toBeDefined();
    });

    it('fails, without a retry, when the new parent already has a unit with that number', async () => {
      arrange({ verdict: { allowed: false, hold: false, reason: 'Its property changed at the source, but the new property already has a unit with this number, so it was not moved.' } });
      const execution = await run();
      expect(execution).toMatchObject({ status: SyncExecutionStatus.FAILED });
      expect(recordResults._rows[0]).toMatchObject({ action: SyncRecordAction.FAILED, retryable: false });
    });

    it('fails with a retry when the new parent has not been synced yet (a sequencing problem)', async () => {
      arrange();
      fetchPage.mockResolvedValue(page([{ id: 'p-1', parentId: 'c-new', fields: { name: 'Tower A', propertyCode: 'TA' } }]) as never);
      const execution = await run();
      expect(execution.status).toBe(SyncExecutionStatus.FAILED);
      expect(recordResults._rows[0]).toMatchObject({ action: SyncRecordAction.FAILED, retryable: true, errorMessage: expect.stringContaining('was not found among the communities') });
    });
  });

  describe('records that left the source are judged after a COMPLETE listing only', () => {
    const three = [MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY, MappedEntityType.UNIT];

    it('runs the lifecycle for each listed type, children first, with every id the listing offered', async () => {
      sources.save(makeSource({ supportedEntities: three }));
      fetchPage.mockImplementation(async (params: { entityType: string }) => page(params.entityType === 'communities' ? [{ id: 'c-1', fields: { name: 'C', communityCode: 'C1' } }] : []));

      await run();

      expect(lifecycle.reconcileMissing.mock.calls.map((c) => c[1])).toEqual(['units', 'properties', 'communities']);
      const communitiesCall = lifecycle.reconcileMissing.mock.calls.find((c) => c[1] === 'communities')!;
      expect([...(communitiesCall[2] as Set<string>)]).toEqual(['c-1']);
    });

    it('does not run it after an INCREMENTAL listing (a window is not the whole list), nor when the source says to ignore vanished records', async () => {
      sources.save(makeSource({ connectorSettings: { overlapSeconds: 0 } }));
      seedMapping(MappedEntityType.COMMUNITY, 1, 'c-9', { externalUpdatedAt: new Date('2026-01-01T00:00:00Z') });
      await run({ syncType: SyncType.INCREMENTAL });
      expect(lifecycle.reconcileMissing).not.toHaveBeenCalled();

      sources._rows[0].connectorSettings = { lifecycle: { missingRecords: 'ignore' } };
      await run();
      expect(lifecycle.reconcileMissing).not.toHaveBeenCalled();
    });

    it('does not run it when a page failed — a partial listing proves nothing is missing', async () => {
      sources.save(makeSource());
      const { ExternalFetchError } = await import('../adapters/external-fetch.error');
      fetchPage.mockRejectedValue(new ExternalFetchError('HTTP 503', 'server', false, 503));
      await run();
      expect(lifecycle.reconcileMissing).not.toHaveBeenCalled();
    });

    it('writes what it did into the history and the counters, and keeps its safety notices on the run', async () => {
      sources.save(makeSource());
      lifecycle.reconcileMissing.mockResolvedValue({
        mapped: 10,
        missing: 3,
        outcomes: [
          { externalId: 'c-8', action: SyncRecordAction.ARCHIVED, entityId: 8, message: 'Community archived.' },
          { externalId: 'c-9', action: SyncRecordAction.REVIEW, entityId: 9, message: 'in use' },
          { externalId: 'c-7', action: SyncRecordAction.REVIEW, entityId: 7, message: 'still held', quiet: true },
        ],
        suppressed: 'The source returned no communities at all while CCB holds 10 linked record(s): nothing was archived.',
      } as never);

      const execution = await run();

      expect(recordResults._rows.filter((r) => ['c-8', 'c-9'].includes(r.externalId)).map((r) => r.action)).toEqual([SyncRecordAction.ARCHIVED, SyncRecordAction.REVIEW]);
      expect(recordResults._rows.find((r) => r.externalId === 'c-7')).toBeUndefined(); // quiet: already flagged, no new row
      expect(execution.recordsUpdated).toBeGreaterThanOrEqual(1);
      expect((execution.checkpoint as { lifecycleWarnings: string[] }).lifecycleWarnings).toEqual([expect.stringContaining('nothing was archived')]);
    });
  });

  describe('a source whose system is a Table-Based REST API (stored under the identifier it had before the style had a neutral one) — still a Generic REST source, on the same profile', () => {
    const tableSource = (over: Record<string, unknown> = {}) => makeSource({ connectorSettings: { apiStyle: 'postgrest' }, ...over });

    it('hands the engine its API style with the profile it is bound to (the PMS category — nothing dedicated)', async () => {
      sources.save(tableSource({ supportedEntities: [MappedEntityType.COMMUNITY, MappedEntityType.UNIT], authConfigEncrypted: restConfig({ baseUrl: 'https://p.example/rest/v1', authType: 'api_key', apiKey: 'k', apiKeyHeader: 'apikey' }) }));
      fetchPage.mockResolvedValue(page([]) as never);
      await run();
      expect(fetchPage.mock.calls.map((c) => c[0].entityType)).toEqual(['communities', 'units']);
      expect(fetchPage.mock.calls[0][0]).toMatchObject({ profile: expect.objectContaining({ key: 'custom_pms' }), settings: { apiStyle: 'postgrest' } });
    });

    it('reads the meters it is told to read, in hierarchy order after the units — and only the entity types the source lists', async () => {
      sources.save(tableSource({ supportedEntities: [MappedEntityType.UNIT, MappedEntityType.SUB_METER, MappedEntityType.MASTER_METER], authConfigEncrypted: restConfig({ baseUrl: 'https://p.example/rest/v1', authType: 'api_key', apiKey: 'k', apiKeyHeader: 'apikey' }) }));
      fetchPage.mockResolvedValue(page([]) as never);
      await run();
      expect(fetchPage.mock.calls.map((c) => c[0].entityType)).toEqual(['units', 'master_meters', 'sub_meters']);
      expect(fetchPage.mock.calls[1][0]).toMatchObject({ settings: { apiStyle: 'postgrest' } });
    });

    it('is read by schedule or by hand — a webhook delivery is refused', async () => {
      sources.save(tableSource());
      await expect(service.processWebhookEvent(1, MappedEntityType.COMMUNITY, { id: 'x' })).rejects.toThrow(/read by schedule or by hand; it does not take webhook deliveries/);
    });

    it('fetches incrementally through its change-time column, and reads in full when it has none', async () => {
      sources.save(tableSource({ connectorSettings: { apiStyle: 'postgrest', overlapSeconds: 0 } }));
      seedMapping(MappedEntityType.COMMUNITY, 1, 'c-1', { externalUpdatedAt: new Date('2026-01-01T00:00:00Z') });
      fetchPage.mockResolvedValue(page([]) as never);
      await run({ syncType: SyncType.INCREMENTAL });
      expect(fetchPage.mock.calls[0][0].updatedSince).toEqual(new Date('2026-01-01T00:00:00Z'));

      sources._rows[0].connectorSettings = { apiStyle: 'postgrest', entities: { communities: { updatedAtField: '' } } };
      await run({ syncType: SyncType.INCREMENTAL });
      expect(fetchPage.mock.calls[1][0].updatedSince).toBeNull();
    });
  });

  it('keeps writing nothing outside what a source owns: occupancy is not a field a sync can carry', async () => {
    sources.save(makeSource({ supportedEntities: [MappedEntityType.UNIT] }));
    seedMapping(MappedEntityType.PROPERTY, 5, 'p-1');
    fetchPage.mockResolvedValue(page([{ id: 'u-1', parentId: 'p-1', fields: { unitNumber: '1204', floorNumber: 12, unitType: 'apartment', occupancyStatus: 'occupied', tenantId: 'T-1', status: 'archived' } }]) as never);
    await run();
    expect(units.createCalls).toEqual([{ unitNumber: '1204', floorNumber: 12, unitType: 'apartment', propertyId: 5 }]);
  });
});
