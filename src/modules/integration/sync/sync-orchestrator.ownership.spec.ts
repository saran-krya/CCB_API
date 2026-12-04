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

/**
 * FIELD OWNERSHIP AS SAVED IS FIELD OWNERSHIP AS SYNCHRONIZED. A source's ownership rules have three states that a sync must never turn into each other:
 *   - an entity with NO ENTRY: nothing was chosen — the source may write every field it may;
 *   - an entity with an EMPTY LIST: the person chose none — the source writes nothing of it, and nothing falls back to "every field";
 *   - an entity with a LIST: only those fields.
 * Whatever the rules say, what is not an ownership choice is not touched: the link to the parent (Property → Community, Unit → Property) and the parent checks stay as they are.
 * The REAL engine, validation and parent resolver over in-memory stores; only the page fetch is replaced.
 */
describe('SyncOrchestratorService — ownership rules as saved decide what a sync writes', () => {
  let sources: ReturnType<typeof fakeRepo<any>>;
  let mappings: ReturnType<typeof fakeMappingsRepo>;
  let recordResults: ReturnType<typeof fakeRepo<any>>;
  let failedRecords: ReturnType<typeof fakeFailedRecords>;
  let communities: ReturnType<typeof fakeHierarchyService>;
  let properties: ReturnType<typeof fakeHierarchyService>;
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
  const makeSource = (ownershipRules: Record<string, string[]> | null) => ({
    id: 4, name: 'Master data', code: 'GENERIC_REST_API_TEST', supportedEntities: [CM, PR], authConfigEncrypted: restConfig(),
    profileVersion: null, enabled: true, fieldMapping: null, ownershipRules, syncFrequency: null, lastSyncedAt: null, consecutiveFailures: 0, connectorSettings: null,
    sourceType: IntegrationSourceType.OTHER_EXTERNAL, providerKey: 'generic_rest_api',
  });
  /** What the source is saved with: the rules the screen saved (null: none were ever chosen). */
  const saveRules = (rules: Record<string, string[]> | null) => { sources._rows[0] = { ...sources._rows[0], ownershipRules: rules }; };

  const run = (entityTypes: MappedEntityType[]) => service.runSync(4, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL, entityTypes } as never);
  const community = (externalId: string, fields: Record<string, unknown>) => ({ externalId, fields });
  const property = (externalId: string, parent: string, fields: Record<string, unknown>) => ({ externalId, parentExternalId: parent, fields });
  const ALL_FIELDS = { name: 'Azure', communityCode: 'AZ', city: 'Dubai', description: 'Waterfront', address: '1 Marina Walk' };

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] }).setSystemTime(NOW);
    answers = {};
    sources = fakeRepo();
    mappings = fakeMappingsRepo();
    const sourceLocks = fakeSourceLocksRepo();
    const executions = fakeExecutionsRepo(sourceLocks._rows);
    recordResults = fakeRepo();
    failedRecords = fakeFailedRecords();
    communities = fakeHierarchyService();
    properties = fakeHierarchyService();
    restAdapter = new GenericRestAdapter();
    jest.spyOn(restAdapter, 'fetchPage').mockImplementation(async (params: { entityType: string }) => ({ records: answers[params.entityType] ?? [], nextCursor: null, hasMore: false }) as never);
    sources._rows.push(makeSource(null));
    service = new SyncOrchestratorService(
      sources as never, mappings as never, executions as never, recordResults as never,
      realLockService(sourceLocks, executions), failedRecords as never, fakeAdoption() as never, fakeLifecycle() as never,
      fakeDataSource({}) as never,
      restAdapter, new MockAdapter(),
      communities as never, properties as never, fakeHierarchyService() as never,
      fakeMeterHandler(mappings) as never, fakeMeterHandler(mappings) as never, fakeReviewService() as never,
      new ProviderProfileRegistry(), fakeValueMappings() as never, new ParentResolutionService(mappings as never, fakeLiveRecords(mappings) as never),
    );
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('nothing chosen (no rules, or an entity left out)', () => {
    it('no rules at all: the source writes every field it may', async () => {
      answers.communities = [community('AZ', ALL_FIELDS)];

      await run([CM]);

      expect(communities.createCalls[0]).toMatchObject({ name: 'Azure', communityCode: 'AZ', city: 'Dubai', description: 'Waterfront', address: '1 Marina Walk' });
    });

    it('rules for ANOTHER entity only: an entity that is left out is still "no choice" — every field of it', async () => {
      saveRules({ properties: ['name', 'propertyCode'] });
      answers.communities = [community('AZ', ALL_FIELDS)];

      await run([CM]);

      expect(communities.createCalls[0]).toMatchObject({ city: 'Dubai', description: 'Waterfront' });
    });
  });

  describe('none chosen (an empty list)', () => {
    it('writes nothing and does NOT fall back to every field: the record is not created, and says what it lacks', async () => {
      saveRules({ communities: [] });
      answers.communities = [community('AZ', ALL_FIELDS)];

      const execution = await run([CM]);

      expect(communities.createCalls).toHaveLength(0);
      expect(execution).toMatchObject({ recordsCreated: 0, recordsFailed: 1 });
      const failed = recordResults._rows.find((row: any) => row.action === SyncRecordAction.FAILED);
      expect(failed.errorMessage).toMatch(/Missing required field\(s\) for communities/);
      expect(mappings._rows.filter((row: any) => row.entityType === CM)).toHaveLength(0);
    });

    it('leaves a record CCB already holds exactly as it is: nothing is updated, whatever the source now says', async () => {
      answers.communities = [community('AZ', ALL_FIELDS)];
      await run([CM]); // created while nothing was chosen
      const id = mappings._rows[0].entityId;
      const before = { ...communities.rows[id] };

      saveRules({ communities: [] }); // the person then unticked every field of it
      answers.communities = [community('AZ', { ...ALL_FIELDS, name: 'Azure Bay', city: 'Abu Dhabi' })];
      const execution = await run([CM]);

      expect(execution).toMatchObject({ recordsFailed: 0 });
      expect(communities.updateCalls.filter((call) => call.id === id)).toHaveLength(0);
      expect(communities.rows[id]).toEqual(before);
    });

    it('the entities beside it keep their own choice: only the emptied entity is locked', async () => {
      saveRules({ communities: [], properties: ['name', 'propertyCode', 'city'] });
      await mappings.save({ entityType: CM, entityId: 7, source: { id: 4 }, externalId: 'AZR', externalUpdatedAt: null, syncHash: 'parent', externalParentId: null, sourceStatus: 'present', reviewReason: null });
      answers.properties = [property('P1', 'AZR', { name: 'Tower', propertyCode: 'P1', city: 'Dubai', description: 'not chosen' })];

      await run([PR]);

      expect(properties.createCalls[0]).toMatchObject({ name: 'Tower', propertyCode: 'P1', city: 'Dubai' });
      expect(properties.createCalls[0]).not.toHaveProperty('description');
    });
  });

  describe('a list', () => {
    it('writes only the fields chosen — the ones unticked are never written', async () => {
      saveRules({ communities: ['name', 'communityCode'] });
      answers.communities = [community('AZ', ALL_FIELDS)];

      await run([CM]);

      expect(communities.createCalls[0]).toMatchObject({ name: 'Azure', communityCode: 'AZ' });
      for (const unticked of ['city', 'description', 'address']) expect(communities.createCalls[0]).not.toHaveProperty(unticked);
    });

    it('a field outside the allow-list is never written, even if the saved rules somehow name it (CCB-owned fields stay CCB\'s)', async () => {
      saveRules({ communities: ['name', 'communityCode', 'status', 'monthlyRent'] });
      answers.communities = [community('AZ', { ...ALL_FIELDS, status: 'archived', monthlyRent: 9 })];

      await run([CM]);

      expect(communities.createCalls[0]).not.toHaveProperty('status');
      expect(communities.createCalls[0]).not.toHaveProperty('monthlyRent');
    });
  });

  describe('what is not an ownership choice is not touched by one', () => {
    it('a property is still created UNDER the community its source names, whatever its ownership list leaves out — and the community may be one that owns nothing', async () => {
      saveRules({ communities: [], properties: ['name', 'propertyCode'] });
      await mappings.save({ entityType: CM, entityId: 7, source: { id: 4 }, externalId: 'AZR', externalUpdatedAt: null, syncHash: 'parent', externalParentId: null, sourceStatus: 'present', reviewReason: null });
      answers.properties = [property('P1', 'AZR', { name: 'Tower', propertyCode: 'P1' })];

      const execution = await run([PR]);

      expect(execution).toMatchObject({ status: SyncExecutionStatus.SUCCEEDED, recordsCreated: 1, recordsFailed: 0 });
      expect(properties.createCalls[0].communityId).toBe(7);
    });

    it('a property whose community this source has not supplied still fails, retryably — the relationship check is not an ownership matter', async () => {
      saveRules({ properties: ['name', 'propertyCode'] });
      answers.properties = [property('P1', 'NO-SUCH-COMMUNITY', { name: 'Tower', propertyCode: 'P1' })];

      const execution = await run([PR]);

      expect(execution).toMatchObject({ recordsCreated: 0, recordsFailed: 1 });
      expect(properties.createCalls).toHaveLength(0);
      expect(failedRecords._rows.some((row: any) => row.externalId === 'P1' && row.retryable)).toBe(true);
    });

    it('the required fields are still required: a list that leaves one out cannot create a record', async () => {
      saveRules({ communities: ['city'] });
      answers.communities = [community('AZ', ALL_FIELDS)];

      const execution = await run([CM]);

      expect(execution).toMatchObject({ recordsCreated: 0, recordsFailed: 1 });
      expect(communities.createCalls).toHaveLength(0);
    });
  });
});
