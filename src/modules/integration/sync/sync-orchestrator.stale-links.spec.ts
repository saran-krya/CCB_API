import { GenericRestAdapter } from '../adapters/generic-rest.adapter';
import { MockAdapter } from '../adapters/mock.adapter';
import { IntegrationSourceType } from '../entities/integration-source.entity';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { SyncExecutionStatus, SyncTriggerType, SyncType } from '../entities/sync-execution.entity';
import { SyncRecordAction } from '../entities/sync-record-result.entity';
import { encryptSecret } from '../../../common/utils/encryption.util';
import { ProviderProfileRegistry } from '../provider-profile/provider-profile.registry';
import { fakeLiveRecords } from '../parent-resolution/testing/parent-resolution-test-doubles';
import { ParentResolutionService } from '../parent-resolution/parent-resolution.service';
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
  fakeValueMappings,
  realLockService,
} from './testing/sync-test-doubles';

const CM = MappedEntityType.COMMUNITY;
const PR = MappedEntityType.PROPERTY;
const NOW = new Date('2026-12-04T10:00:00.000Z');
const AT = new Date('2026-12-01T09:00:00.000Z');

/**
 * STALE SOURCE LINKS, end to end through the engine. A mapping whose CCB record was deleted is detected before it is used; the record is created again by the normal workflow and THE SAME mapping row is
 * pointed at it — no second mapping, no second CCB record, valid mappings untouched, the source's values exactly as sent, parents before children, and a failed record that waited for its parent works on retry.
 * The REAL engine, validation and parent resolver over in-memory stores (the live-record double answers "is the CCB record still there?"); only the page fetch is replaced.
 */
describe('SyncOrchestratorService — stale source links are repaired', () => {
  let sources: ReturnType<typeof fakeRepo<any>>;
  let mappings: ReturnType<typeof fakeMappingsRepo>;
  let executions: ReturnType<typeof fakeExecutionsRepo>;
  let recordResults: ReturnType<typeof fakeRepo<any>>;
  let sourceLocks: ReturnType<typeof fakeSourceLocksRepo>;
  let failedRecords: ReturnType<typeof fakeFailedRecords>;
  let communities: ReturnType<typeof fakeHierarchyService>;
  let properties: ReturnType<typeof fakeHierarchyService>;
  let live: ReturnType<typeof fakeLiveRecords>;
  let restAdapter: GenericRestAdapter;
  let service: SyncOrchestratorService;
  let answers: Record<string, Array<Record<string, unknown>>>;
  let originalKey: string | undefined;

  beforeAll(() => {
    originalKey = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64');
  });
  afterAll(() => {
    if (originalKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = originalKey;
  });

  const restConfig = () => encryptSecret(JSON.stringify({ baseUrl: 'https://p.example/fn', authType: 'api_key', apiKey: 'k', apiKeyHeader: 'apikey' }));
  const source = () => ({
    id: 4, name: 'Master data', code: 'GENERIC_REST_API_TEST', supportedEntities: [CM, PR], authConfigEncrypted: restConfig(),
    profileVersion: null, enabled: true, fieldMapping: null, ownershipRules: null, syncFrequency: null, lastSyncedAt: null, consecutiveFailures: 0, connectorSettings: null,
    sourceType: IntegrationSourceType.OTHER_EXTERNAL, providerKey: 'generic_rest_api',
  });

  const run = (entityTypes: MappedEntityType[], options: Record<string, unknown> = {}) => service.runSync(4, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL, entityTypes, ...options } as never);
  const rowsOf = (entityType: MappedEntityType) => mappings._rows.filter((row: any) => row.source.id === 4 && row.entityType === entityType);
  const mappingOf = (entityType: MappedEntityType, externalId: string) => rowsOf(entityType).find((row: any) => row.externalId === externalId);
  const fetchCalls = () => (restAdapter.fetchPage as unknown as jest.Mock).mock.calls.map((call) => call[0] as { entityType: string; updatedSince: Date | null });
  const community = (externalId: string, fields: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ externalId, fields, ...extra });
  const property = (externalId: string, parent: string, fields: Record<string, unknown>) => ({ externalId, parentExternalId: parent, fields });

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] }).setSystemTime(NOW);
    answers = {};
    sources = fakeRepo();
    mappings = fakeMappingsRepo();
    sourceLocks = fakeSourceLocksRepo();
    executions = fakeExecutionsRepo(sourceLocks._rows);
    recordResults = fakeRepo();
    failedRecords = fakeFailedRecords();
    communities = fakeHierarchyService();
    properties = fakeHierarchyService();
    live = fakeLiveRecords(mappings);
    restAdapter = new GenericRestAdapter();
    jest.spyOn(restAdapter, 'fetchPage').mockImplementation(async (params: { entityType: string }) => ({ records: answers[params.entityType] ?? [], nextCursor: null, hasMore: false }) as never);
    sources._rows.push(source());
    service = new SyncOrchestratorService(
      sources as never, mappings as never, executions as never, recordResults as never,
      realLockService(sourceLocks, executions), failedRecords as never, fakeAdoption() as never, fakeLifecycle() as never,
      fakeDataSource({}) as never,
      restAdapter, new MockAdapter(),
      communities as never, properties as never, fakeHierarchyService() as never,
      fakeMeterHandler(mappings) as never, fakeMeterHandler(mappings) as never, fakeReviewService() as never,
      new ProviderProfileRegistry(), fakeValueMappings() as never, new ParentResolutionService(mappings as never, live as never),
    );
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('a record whose CCB record was deleted', () => {
    it('is created again and the SAME mapping row is pointed at it — one mapping, the external id untouched, the source\'s values exactly as sent', async () => {
      answers.communities = [community('AZ', { name: '  Azure ', communityCode: 'AZ' })];
      await run([CM]);
      const first = { ...mappingOf(CM, 'AZ') };
      live.markGone('communities', first.entityId);

      const execution = await run([CM]);

      expect(execution).toMatchObject({ status: SyncExecutionStatus.SUCCEEDED, recordsCreated: 1, recordsUpdated: 0, recordsSkipped: 0, recordsFailed: 0 });
      expect(communities.createCalls).toHaveLength(2);
      expect(communities.createCalls[1]).toMatchObject({ name: '  Azure ', communityCode: 'AZ' });
      expect(rowsOf(CM)).toHaveLength(1);
      expect(mappingOf(CM, 'AZ')).toMatchObject({ id: first.id, externalId: 'AZ', sourceStatus: 'present' });
      expect(mappingOf(CM, 'AZ').entityId).not.toBe(first.entityId);
      const [created] = recordResults._rows.filter((row: any) => row.action === SyncRecordAction.CREATED).slice(-1);
      expect(created.errorMessage).toContain(`The link to CCB record #${first.entityId} was stale`);
    });

    it('is then an ordinary valid mapping: the next run reuses it and writes nothing', async () => {
      answers.communities = [community('AZ', { name: 'Azure', communityCode: 'AZ' })];
      await run([CM]);
      live.markGone('communities', mappingOf(CM, 'AZ').entityId);
      await run([CM]);

      const execution = await run([CM]);

      expect(execution).toMatchObject({ recordsCreated: 0, recordsUpdated: 0, recordsSkipped: 1, recordsFailed: 0 });
      expect(communities.createCalls).toHaveLength(2);
      expect(rowsOf(CM)).toHaveLength(1);
    });

    it('leaves every VALID mapping exactly as it was — only the stale one is repaired', async () => {
      answers.communities = [community('A', { name: 'Alpha', communityCode: 'A' }), community('B', { name: 'Beta', communityCode: 'B' })];
      await run([CM]);
      const valid = { ...mappingOf(CM, 'B') };
      live.markGone('communities', mappingOf(CM, 'A').entityId);

      const execution = await run([CM]);

      expect(execution).toMatchObject({ recordsCreated: 1, recordsSkipped: 1, recordsFailed: 0 });
      expect(communities.createCalls).toHaveLength(3); // A, B, then A again — B was not created again
      expect(mappingOf(CM, 'B')).toMatchObject({ id: valid.id, entityId: valid.entityId, syncHash: valid.syncHash });
      expect(rowsOf(CM)).toHaveLength(2);
    });

    it('is not held back by an "older version" comparison: a stale link has no version to protect', async () => {
      answers.communities = [community('AZ', { name: 'Azure', communityCode: 'AZ' }, { externalUpdatedAt: AT })];
      await run([CM]);
      live.markGone('communities', mappingOf(CM, 'AZ').entityId);

      const execution = await run([CM]);

      expect(execution).toMatchObject({ recordsCreated: 1, recordsSkipped: 0, recordsFailed: 0 });
    });

    it('is a source that said the record is deleted: nothing is created for it', async () => {
      answers.communities = [community('AZ', { name: 'Azure', communityCode: 'AZ' })];
      await run([CM]);
      live.markGone('communities', mappingOf(CM, 'AZ').entityId);
      answers.communities = [community('AZ', { name: 'Azure', communityCode: 'AZ' }, { sourceState: { deleted: true, inactive: false, reason: 'removed at the source' } })];

      const execution = await run([CM]);

      expect(execution).toMatchObject({ recordsCreated: 0, recordsFailed: 0 });
      expect(communities.createCalls).toHaveLength(1);
    });
  });

  describe('the preview', () => {
    it('plans "create" for a stale link, says why — and writes nothing: the mapping row is not touched', async () => {
      answers.communities = [community('AZ', { name: 'Azure', communityCode: 'AZ' }), community('BL', { name: 'Blue', communityCode: 'BL' })];
      await run([CM]);
      live.markGone('communities', mappingOf(CM, 'AZ').entityId);
      const before = JSON.stringify(mappings._rows);

      const preview = await service.previewSync(4, { syncType: SyncType.FULL, entityTypes: [CM] });

      expect(preview.totals).toMatchObject({ fetched: 2, create: 1, skip: 1, failed: 0 });
      expect(preview.entities[0].samples).toEqual([expect.objectContaining({ action: 'create', externalId: 'AZ', reason: expect.stringContaining('no longer exists: it would be created again and the link repaired') })]);
      expect(JSON.stringify(mappings._rows)).toBe(before);
      expect(communities.createCalls).toHaveLength(2); // the two of the first run — the preview created nothing
    });
  });

  describe('an incremental run', () => {
    it('reads the entity in full while a stale link exists — otherwise a record the source has not changed would never be offered again — and goes back to the window once it is repaired', async () => {
      answers.communities = [community('AZ', { name: 'Azure', communityCode: 'AZ' }, { externalUpdatedAt: AT })];
      await run([CM]);

      await run([CM], { syncType: SyncType.INCREMENTAL });
      expect(fetchCalls().slice(-1)[0].updatedSince).toBeInstanceOf(Date); // nothing stale: the window applies

      live.markGone('communities', mappingOf(CM, 'AZ').entityId);
      const repaired = await run([CM], { syncType: SyncType.INCREMENTAL });
      expect(fetchCalls().slice(-1)[0].updatedSince).toBeNull(); // stale: read in full
      expect(repaired).toMatchObject({ recordsCreated: 1, recordsFailed: 0 });

      await run([CM], { syncType: SyncType.INCREMENTAL });
      expect(fetchCalls().slice(-1)[0].updatedSince).toBeInstanceOf(Date); // repaired: the window again
    });
  });

  describe('parents and children', () => {
    it('repairs a stale community before its stale property, and the property is created under the NEW community', async () => {
      answers.communities = [community('AZR', { name: 'Azure', communityCode: 'AZR' })];
      answers.properties = [property('P1', 'AZR', { name: 'Tower', propertyCode: 'P1' })];
      await run([CM, PR]);
      const oldCommunity = mappingOf(CM, 'AZR').entityId;
      const oldProperty = mappingOf(PR, 'P1').entityId;
      live.markGone('communities', oldCommunity);
      live.markGone('properties', oldProperty);

      const execution = await run([CM, PR]);

      expect(execution).toMatchObject({ recordsCreated: 2, recordsFailed: 0 });
      expect(mappingOf(CM, 'AZR').entityId).not.toBe(oldCommunity);
      expect(mappingOf(PR, 'P1').entityId).not.toBe(oldProperty);
      expect(properties.createCalls[1].communityId).toBe(mappingOf(CM, 'AZR').entityId);
      expect(rowsOf(CM)).toHaveLength(1);
      expect(rowsOf(PR)).toHaveLength(1);
    });

    it('a property that waited for its stale community fails retryably — and the retry works once the community is repaired', async () => {
      answers.communities = [community('AZR', { name: 'Azure', communityCode: 'AZR' })];
      answers.properties = [property('P1', 'AZR', { name: 'Tower', propertyCode: 'P1' })];
      await run([CM, PR]);
      live.markGone('communities', mappingOf(CM, 'AZR').entityId);
      live.markGone('properties', mappingOf(PR, 'P1').entityId);

      const waiting = await run([PR]); // the community was not part of this run
      expect(waiting).toMatchObject({ recordsCreated: 0, recordsFailed: 1 });
      expect(failedRecords._rows.some((row: any) => row.externalId === 'P1' && row.retryable)).toBe(true);

      const repaired = await run([CM, PR]);

      expect(repaired).toMatchObject({ recordsCreated: 2, recordsFailed: 0 });
      expect(failedRecords._rows.some((row: any) => row.externalId === 'P1')).toBe(false);
      expect(rowsOf(PR)).toHaveLength(1);
      expect(properties.createCalls.slice(-1)[0].communityId).toBe(mappingOf(CM, 'AZR').entityId);
    });
  });
});
