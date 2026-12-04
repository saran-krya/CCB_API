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
 * THIRD-PARTY SOURCE DATA IS KEPT AS RECEIVED, end to end through the engine. What a source sends reaches the CCB record exactly (spaces, case, empty text), a field it did not send is not given a value it never sent,
 * the record itself is kept beside the CCB record (every attribute, whether or not CCB has a column for it), what CCB had to store differently is said in the history of the record, a missing field never clears a value
 * and the source's second identifier is kept exactly. The REAL engine, validation and resolver over in-memory stores; only the page fetch is replaced.
 */
describe('SyncOrchestratorService — source data is preserved as received', () => {
  let sources: ReturnType<typeof fakeRepo<any>>;
  let mappings: ReturnType<typeof fakeMappingsRepo>;
  let executions: ReturnType<typeof fakeExecutionsRepo>;
  let recordResults: ReturnType<typeof fakeRepo<any>>;
  let sourceLocks: ReturnType<typeof fakeSourceLocksRepo>;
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
  const source = () => ({
    id: 4, name: 'Master data', code: 'GENERIC_REST_API_TEST', supportedEntities: [CM, PR], authConfigEncrypted: restConfig(),
    profileVersion: null, enabled: true, fieldMapping: null, ownershipRules: null, syncFrequency: null, lastSyncedAt: null, consecutiveFailures: 0, connectorSettings: null,
    sourceType: IntegrationSourceType.OTHER_EXTERNAL, providerKey: 'generic_rest_api',
  });

  const run = (entityTypes: MappedEntityType[], options: Record<string, unknown> = {}) => service.runSync(4, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL, entityTypes, ...options } as never);
  const mappingOf = (entityType: MappedEntityType, externalId: string) => mappings._rows.find((row: any) => row.source.id === 4 && row.entityType === entityType && row.externalId === externalId);
  const resultsOf = (entityType: MappedEntityType, action: SyncRecordAction) => recordResults._rows.filter((row: any) => row.entityType === entityType && row.action === action);
  const community = (externalId: string, fields: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ externalId, fields, ...extra });
  const property = (externalId: string, fields: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ externalId, parentExternalId: 'AZR', fields, ...extra });

  beforeEach(async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] }).setSystemTime(NOW);
    answers = {};
    sources = fakeRepo();
    mappings = fakeMappingsRepo();
    sourceLocks = fakeSourceLocksRepo();
    executions = fakeExecutionsRepo(sourceLocks._rows);
    recordResults = fakeRepo();
    communities = fakeHierarchyService();
    properties = fakeHierarchyService();
    restAdapter = new GenericRestAdapter();
    jest.spyOn(restAdapter, 'fetchPage').mockImplementation(async (params: { entityType: string }) => ({ records: answers[params.entityType] ?? [], nextCursor: null, hasMore: false }) as never);
    sources._rows.push(source());
    service = new SyncOrchestratorService(
      sources as never, mappings as never, executions as never, recordResults as never,
      realLockService(sourceLocks, executions), fakeFailedRecords() as never, fakeAdoption() as never, fakeLifecycle() as never,
      fakeDataSource({ 'properties:1': 7 }) as never,
      restAdapter, new MockAdapter(),
      communities as never, properties as never, fakeHierarchyService() as never,
      fakeMeterHandler(mappings) as never, fakeMeterHandler(mappings) as never, fakeReviewService() as never,
      new ProviderProfileRegistry(), fakeValueMappings() as never, new ParentResolutionService(mappings as never, fakeLiveRecords() as never),
    );
    await mappings.save({ entityType: CM, entityId: 7, source: { id: 4 }, externalId: 'AZR', externalUpdatedAt: null, syncHash: 'parent', externalParentId: null, sourceStatus: 'present', reviewReason: null });
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('values reach the CCB record exactly as the source sent them', () => {
    it('keeps spaces, case and empty text — nothing is trimmed, re-cased or replaced', async () => {
      answers.communities = [community('AZP', { name: '  Azure   Pearl ', communityCode: 'azp-01 ', city: 'DUBAI', contactPerson: '', address: '  1 Palm Rd  ' })];

      const execution = await run([CM]);

      expect(execution).toMatchObject({ status: SyncExecutionStatus.SUCCEEDED, recordsCreated: 1, recordsFailed: 0 });
      expect(communities.createCalls[0]).toMatchObject({ name: '  Azure   Pearl ', communityCode: 'azp-01 ', city: 'DUBAI', contactPerson: '', address: '  1 Palm Rd  ' });
    });

    it('does not turn a country the source did not send into CCB\'s default: the community is written with NULL, and a country it did send — even an empty one — is kept', async () => {
      answers.communities = [community('C1', { name: 'One', communityCode: 'C1' }), community('C2', { name: 'Two', communityCode: 'C2', country: 'Oman' }), community('C3', { name: 'Three', communityCode: 'C3', country: '' })];

      await run([CM]);

      const [one, two, three] = communities.createCalls;
      expect(one).toHaveProperty('country', null);
      expect(two.country).toBe('Oman');
      expect(three.country).toBe('');
    });

    it('says which fields CCB\'s default stands in for when the column cannot be empty — and keeps what the source did send as it sent it', async () => {
      answers.properties = [property('P1', { name: 'Tower', propertyCode: 'P1' })];

      await run([PR]);

      expect(properties.createCalls[0]).toMatchObject({ name: 'Tower', propertyCode: 'P1' });
      expect(properties.createCalls[0]).not.toHaveProperty('propertyType');
      const [created] = resultsOf(PR, SyncRecordAction.CREATED);
      expect(created.errorMessage).toContain('The source did not send propertyType, numberOfFloors');
      expect(created.errorMessage).toContain("CCB's default stands in");
    });

    it('stores a category as CCB\'s own code and SAYS so in the history of the record, with the word the source sent kept in the source record', async () => {
      answers.properties = [property('P1', { name: 'Tower', propertyCode: 'P1', propertyType: 'Residential', numberOfFloors: 12 })];

      await run([PR]);

      expect(properties.createCalls[0]).toMatchObject({ propertyType: 'residential', numberOfFloors: 12 });
      const [created] = resultsOf(PR, SyncRecordAction.CREATED);
      expect(created.errorMessage).toContain('propertyType "Residential" is stored as CCB\'s category "residential"');
      expect(mappingOf(PR, 'P1')?.sourceRecord).toMatchObject({ propertyType: 'Residential', numberOfFloors: 12 });
    });
  });

  describe('the record as the source sent it is kept beside the CCB record', () => {
    it('keeps every attribute under the source\'s own names, including the ones CCB has no column for', async () => {
      const fields = { name: 'Azure', communityCode: 'AZ', region_manager: 'S. Rao', opened: '2019-02-30', extra: { floors: [1, 2, 3], note: null } };
      answers.communities = [community('AZ', fields)];

      await run([CM]);

      expect(mappingOf(CM, 'AZ')?.sourceRecord).toEqual(fields);
      // …and nothing of it reaches the CCB record that the source does not own
      expect(JSON.stringify(communities.createCalls[0])).not.toContain('S. Rao');
    });

    it('brings it up to date when the source changes an attribute CCB does not store — the CCB record is not touched and the run counts it as unchanged', async () => {
      answers.communities = [community('AZ', { name: 'Azure', communityCode: 'AZ', region_manager: 'S. Rao' })];
      await run([CM]);
      answers.communities = [community('AZ', { name: 'Azure', communityCode: 'AZ', region_manager: 'T. Iyer' })];

      const execution = await run([CM]);

      expect(mappingOf(CM, 'AZ')?.sourceRecord).toMatchObject({ region_manager: 'T. Iyer' });
      expect(communities.updateCalls).toEqual([]);
      expect(execution).toMatchObject({ recordsCreated: 0, recordsUpdated: 0, recordsSkipped: 1, recordsFailed: 0 });
    });

    it('fills it for a record mapped before the source record was kept, without changing the CCB record', async () => {
      answers.communities = [community('AZ', { name: 'Azure', communityCode: 'AZ' })];
      await run([CM]);
      delete mappingOf(CM, 'AZ').sourceRecord;

      await run([CM]);

      expect(mappingOf(CM, 'AZ')?.sourceRecord).toEqual({ name: 'Azure', communityCode: 'AZ' });
      expect(communities.updateCalls).toEqual([]);
    });

    it('is replaced by the newest answer when the record changes', async () => {
      answers.communities = [community('AZ', { name: 'Azure', communityCode: 'AZ', city: 'Dubai' })];
      await run([CM]);
      answers.communities = [community('AZ', { name: 'Azure One', communityCode: 'AZ', city: 'Dubai' })];

      await run([CM]);

      expect(communities.updateCalls[0].dto).toMatchObject({ name: 'Azure One' });
      expect(mappingOf(CM, 'AZ')?.sourceRecord).toEqual({ name: 'Azure One', communityCode: 'AZ', city: 'Dubai' });
    });
  });

  describe('a later answer', () => {
    it('never clears a value because the source stopped sending the field, and clears one the source sent as null', async () => {
      answers.communities = [community('AZ', { name: 'Azure', communityCode: 'AZ', city: 'Dubai', contactPerson: 'S. Rao' })];
      await run([CM]);
      answers.communities = [community('AZ', { name: 'Azure', communityCode: 'AZ', contactPerson: null })];

      await run([CM]);

      const [update] = communities.updateCalls;
      expect(update.dto).not.toHaveProperty('city');
      expect(update.dto).toHaveProperty('contactPerson', null);
    });
  });

  describe('the source\'s second identifier', () => {
    it('is kept exactly as sent — a space or a case is part of an identifier — and an empty one is none', async () => {
      answers.communities = [community('A1', { name: 'One', communityCode: 'A1' }, { aliasExternalId: ' x-23 ' }), community('A2', { name: 'Two', communityCode: 'A2' }, { aliasExternalId: '   ' })];

      await run([CM]);

      expect(mappingOf(CM, 'A1')?.externalAlias).toBe(' x-23 ');
      expect(mappingOf(CM, 'A2')?.externalAlias).toBeNull();
    });
  });
});
