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
import { readFileRows } from '../file-import/file-import.layout';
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
const MM = MappedEntityType.MASTER_METER;
const SM = MappedEntityType.SUB_METER;
const NOW = new Date('2026-12-02T10:00:00.000Z');

/**
 * THE SOURCE'S SECOND IDENTIFIER, end to end through the engine, plus the meter source's own hierarchy. Source 4 (Company A) supplies properties whose API id is a business code (RIV-T01) and whose own database key is 23; source 8
 * (Company B) supplies master meters and sub meters. A run keeps both identifiers on the identity row (the external id untouched, the CCB id its own), learns an alias a record did not report before, never forgets one a
 * later answer omits and refuses a record that would make an identifier mean two records. Company B's master meters stand alone (no property, nothing looked up in Company A) and its sub meters hang on their OWN master
 * meter. The REAL engine and resolver over in-memory stores; only the page fetch is replaced.
 */
describe('SyncOrchestratorService — the source\'s second identifier (alias)', () => {
  let sources: ReturnType<typeof fakeRepo<any>>;
  let mappings: ReturnType<typeof fakeMappingsRepo>;
  let executions: ReturnType<typeof fakeExecutionsRepo>;
  let recordResults: ReturnType<typeof fakeRepo<any>>;
  let sourceLocks: ReturnType<typeof fakeSourceLocksRepo>;
  let properties: ReturnType<typeof fakeHierarchyService>;
  let masterMeters: ReturnType<typeof fakeMeterHandler>;
  let subMeters: ReturnType<typeof fakeMeterHandler>;
  let failedRecords: ReturnType<typeof fakeFailedRecords>;
  let restAdapter: GenericRestAdapter;
  let live: ReturnType<typeof fakeLiveRecords>;
  let parents: ParentResolutionService;
  let service: SyncOrchestratorService;
  /** What the provider answers, per entity type (the two sources supply disjoint types). */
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
  const baseSource = { profileVersion: null, enabled: true, fieldMapping: null, ownershipRules: null, syncFrequency: null, lastSyncedAt: null, consecutiveFailures: 0, connectorSettings: null, sourceType: IntegrationSourceType.OTHER_EXTERNAL, providerKey: 'generic_rest_api' };
  const propertySource = () => ({ ...baseSource, id: 4, name: 'Master data', code: 'GENERIC_REST_API_TEST', supportedEntities: [CM, PR], authConfigEncrypted: restConfig() });
  const meterSource = () => ({ ...baseSource, id: 8, name: 'Meters', code: 'GENERIC_REST_API', supportedEntities: [MM, SM], authConfigEncrypted: restConfig() });

  const PROPERTY_FIELDS = (name: string, code: string) => ({ name, propertyCode: code, propertyType: 'residential' });
  const property = (externalId: string, alias: string | undefined, community: string, name = `Property ${externalId}`) => ({
    externalId,
    ...(alias !== undefined ? { aliasExternalId: alias } : {}),
    parentExternalId: community,
    fields: PROPERTY_FIELDS(name, externalId),
  });
  const METER_FIELDS = { meterType: 'Electricity', meterSize: 'DN20', communicationType: 'M-BUS', unitOfMeasure: 'kWh' };
  const subMeter = (externalId: string, masterId: string) => ({ externalId, parentExternalId: masterId, fields: { serialNumber: `SM-${externalId}`, meterType: 'Electricity' } });

  const seedCommunities = () => Promise.all([link(4, CM, 'AZR', 7), link(4, CM, 'AZP', 8)]);
  const link = (sourceId: number, entityType: MappedEntityType, externalId: string, entityId: number) =>
    mappings.save({ entityType, entityId, source: { id: sourceId }, externalId, externalUpdatedAt: null, syncHash: 'parent', externalParentId: null, sourceStatus: 'present', reviewReason: null });
  const run = (sourceId: number, options: Record<string, unknown> = {}) => service.runSync(sourceId, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL, ...options } as never);
  const runProperties = (options: Record<string, unknown> = {}) => run(4, { entityTypes: [PR], ...options });
  const mappingOf = (sourceId: number, entityType: MappedEntityType, externalId: string) => mappings._rows.find((row: any) => row.source.id === sourceId && row.entityType === entityType && row.externalId === externalId);
  const resultsOf = (entityType: MappedEntityType, action: SyncRecordAction) => recordResults._rows.filter((row: any) => row.entityType === entityType && row.action === action);

  beforeEach(async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] }).setSystemTime(NOW);
    answers = {};
    sources = fakeRepo();
    mappings = fakeMappingsRepo();
    sourceLocks = fakeSourceLocksRepo();
    executions = fakeExecutionsRepo(sourceLocks._rows);
    recordResults = fakeRepo();
    properties = fakeHierarchyService();
    masterMeters = fakeMeterHandler(mappings);
    subMeters = fakeMeterHandler(mappings);
    failedRecords = fakeFailedRecords();
    live = fakeLiveRecords();
    restAdapter = new GenericRestAdapter();
    jest.spyOn(restAdapter, 'fetchPage').mockImplementation(async (params: { entityType: string }) => ({ records: answers[params.entityType] ?? [], nextCursor: null, hasMore: false }) as never);
    sources._rows.push(propertySource(), meterSource());
    parents = new ParentResolutionService(mappings as never, live as never);
    service = new SyncOrchestratorService(
      sources as never, mappings as never, executions as never, recordResults as never,
      realLockService(sourceLocks, executions), failedRecords as never, fakeAdoption() as never, fakeLifecycle() as never,
      // the community each created property sits under (property 1 is Rivera in community 7, property 2 Pearl in community 8): an update finds nothing to move
      fakeDataSource({ 'properties:1': 7, 'properties:2': 8 }) as never,
      restAdapter, new MockAdapter(),
      fakeHierarchyService() as never, properties as never, fakeHierarchyService() as never,
      masterMeters as never, subMeters as never, fakeReviewService() as never,
      new ProviderProfileRegistry(), fakeValueMappings() as never, parents,
    );
    await seedCommunities();
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('what a run stores', () => {
    it('keeps the API id in external_id, the source\'s own key in external_alias and CCB\'s own primary key in entity_id — three different things', async () => {
      answers.properties = [property('RIV-T01', '23', 'AZR', 'Rivera Tower 01'), property('AZP-T01', '24', 'AZP', 'Pearl Tower A')];

      const execution = await runProperties();

      expect(execution).toMatchObject({ status: SyncExecutionStatus.SUCCEEDED, recordsCreated: 2, recordsFailed: 0 });
      expect(mappingOf(4, PR, 'RIV-T01')).toMatchObject({ externalId: 'RIV-T01', externalAlias: '23', entityId: 1 });
      expect(mappingOf(4, PR, 'AZP-T01')).toMatchObject({ externalId: 'AZP-T01', externalAlias: '24', entityId: 2 });
      // the alias is an identity of the source: it never reaches the CCB record, which has no such field
      for (const dto of properties.createCalls) expect(JSON.stringify(dto)).not.toContain('"23"');
      expect(properties.createCalls[0]).toMatchObject({ name: 'Rivera Tower 01', propertyCode: 'RIV-T01', communityId: 7 });
    });

    it('keeps NO alias for a record that reports none, and none when the alias is the external id itself — an identifier is never stored twice', async () => {
      answers.properties = [property('RIV-T01', undefined, 'AZR'), property('AZP-T01', 'AZP-T01', 'AZP')];

      await runProperties();

      expect(mappingOf(4, PR, 'RIV-T01')?.externalAlias).toBeNull();
      expect(mappingOf(4, PR, 'AZP-T01')?.externalAlias).toBeNull();
    });

    it('LEARNS an alias for a record that is already mapped without one — a full run records it and changes nothing else about the CCB record', async () => {
      answers.properties = [property('RIV-T01', undefined, 'AZR')];
      await runProperties();
      expect(mappingOf(4, PR, 'RIV-T01')?.externalAlias).toBeNull();
      properties.updateCalls.length = 0;
      recordResults._rows.length = 0;

      answers.properties = [property('RIV-T01', '23', 'AZR')];
      const execution = await runProperties();

      expect(mappingOf(4, PR, 'RIV-T01')).toMatchObject({ externalAlias: '23', entityId: 1 });
      expect(properties.updateCalls).toEqual([]);
      expect(execution).toMatchObject({ recordsUpdated: 1, recordsSkipped: 0, recordsFailed: 0 });
      const learned = resultsOf(PR, SyncRecordAction.UPDATED);
      expect(learned).toHaveLength(1);
      expect(learned[0].errorMessage).toContain('alias "23"');
    });

    it('an incremental run learns it too — the record the provider offers again is not skipped as unchanged while it still lacks the alias', async () => {
      answers.properties = [property('RIV-T01', undefined, 'AZR')];
      await runProperties();
      answers.properties = [property('RIV-T01', '23', 'AZR')];

      await runProperties({ syncType: SyncType.INCREMENTAL });

      expect(mappingOf(4, PR, 'RIV-T01')?.externalAlias).toBe('23');
    });

    it('skips a record whose payload AND alias are unchanged — a second run, full or incremental, writes nothing', async () => {
      answers.properties = [property('RIV-T01', '23', 'AZR')];
      await runProperties();
      recordResults._rows.length = 0;

      for (const syncType of [SyncType.FULL, SyncType.INCREMENTAL]) {
        const execution = await runProperties({ syncType });
        expect(execution).toMatchObject({ recordsCreated: 0, recordsUpdated: 0, recordsSkipped: 1, recordsFailed: 0 });
      }
      expect(resultsOf(PR, SyncRecordAction.UPDATED)).toEqual([]);
      expect(properties.updateCalls).toEqual([]);
    });

    it('never forgets an alias because a later answer omits it, and follows one the source changed', async () => {
      answers.properties = [property('RIV-T01', '23', 'AZR')];
      await runProperties();

      answers.properties = [property('RIV-T01', undefined, 'AZR')];
      await runProperties();
      expect(mappingOf(4, PR, 'RIV-T01')?.externalAlias).toBe('23');

      answers.properties = [property('RIV-T01', '99', 'AZR')];
      await runProperties();
      expect(mappingOf(4, PR, 'RIV-T01')?.externalAlias).toBe('99');
    });
  });

  describe('an identifier means ONE record — the record that would bring a second meaning is refused, in words', () => {
    it('refuses a second record that carries an alias another record already carries', async () => {
      answers.properties = [property('RIV-T01', '23', 'AZR'), property('AZP-T01', '23', 'AZP')];

      const execution = await runProperties();

      expect(execution).toMatchObject({ recordsCreated: 1, recordsFailed: 1 });
      expect(mappingOf(4, PR, 'RIV-T01')?.externalAlias).toBe('23');
      expect(mappingOf(4, PR, 'AZP-T01')).toBeUndefined();
      const failed = resultsOf(PR, SyncRecordAction.FAILED);
      expect(failed[0]).toMatchObject({ externalId: 'AZP-T01', retryable: false });
      expect(failed[0].errorMessage).toContain('already carries');
      expect(properties.createCalls).toHaveLength(1);
    });

    it('refuses a record whose alias is ANOTHER record\'s external id', async () => {
      answers.properties = [property('23', undefined, 'AZR'), property('RIV-T01', '23', 'AZP')];

      await runProperties();

      expect(mappingOf(4, PR, '23')).toBeDefined();
      expect(mappingOf(4, PR, 'RIV-T01')).toBeUndefined();
      expect(resultsOf(PR, SyncRecordAction.FAILED)[0].errorMessage).toContain('is the id of the');
    });

    it('refuses a NEW record whose external id another record already carries as its alias — whichever of the two arrives first', async () => {
      answers.properties = [property('RIV-T01', '23', 'AZR'), property('23', undefined, 'AZP')];

      await runProperties();

      expect(mappingOf(4, PR, 'RIV-T01')?.externalAlias).toBe('23');
      expect(mappingOf(4, PR, '23')).toBeUndefined();
      expect(resultsOf(PR, SyncRecordAction.FAILED)[0].errorMessage).toContain('carries as its alias');
    });

    it('refuses an alias that does not fit its column instead of cutting it off', async () => {
      answers.properties = [property('RIV-T01', 'x'.repeat(151), 'AZR')];

      const execution = await runProperties();

      expect(execution.recordsFailed).toBe(1);
      expect(mappingOf(4, PR, 'RIV-T01')).toBeUndefined();
      expect(resultsOf(PR, SyncRecordAction.FAILED)[0].errorMessage).toContain('longer than 150 characters');
    });
  });

  describe('Company B: master meters stand alone, sub meters hang on their own master meter', () => {
    const idsOf = (rows: Record<number, any>): number[] => Object.keys(rows).map(Number);

    it('creates every master meter WITHOUT a parent or a property, whatever the provider says about a property — Company A is never asked', async () => {
      answers.master_meters = [
        { externalId: 'MM-1', fields: { serialNumber: 'MM-S1', propertyId: 23, property_id: 23, ...METER_FIELDS } },
        { externalId: 'MM-2', fields: { serialNumber: 'MM-S2', ...METER_FIELDS } },
      ];
      const execution = await run(8, { entityTypes: [MM] });

      expect(execution.status).toBe(SyncExecutionStatus.SUCCEEDED);
      expect(execution.recordsCreated).toBe(2);
      expect(masterMeters.createCalls).toHaveLength(2);
      for (const call of masterMeters.createCalls) {
        expect(call).not.toHaveProperty('propertyId');
        expect(call).not.toHaveProperty('property');
        expect(call).toMatchObject({ originSourceId: 8 });
      }
      expect(mappingOf(8, MM, 'MM-1')).toBeDefined();
    });

    it('creates a sub meter under the master meter of ITS OWN source, by that source\'s external id', async () => {
      answers.master_meters = [{ externalId: 'MM-1', fields: { serialNumber: 'MM-S1', ...METER_FIELDS } }];
      await run(8, { entityTypes: [MM] });
      const masterId = mappingOf(8, MM, 'MM-1').entityId;
      answers.sub_meters = [subMeter('SM-1', 'MM-1'), subMeter('SM-2', 'MM-1')];
      const execution = await run(8, { entityTypes: [SM] });

      expect(execution.recordsCreated).toBe(2);
      expect(subMeters.createCalls.map((call: any) => call.masterMeterId)).toEqual([masterId, masterId]);
      expect(subMeters.createCalls.every((call: any) => !('propertyId' in call) && !('unitId' in call))).toBe(true);
    });

    it('a sub meter whose master meter is missing FAILS in words and is queued — nothing is created, and another source\'s record with that id is not used', async () => {
      // Company A happens to hold a master meter with the same external id
      await link(4, MM, 'MM-9', 4242);
      answers.sub_meters = [subMeter('SM-1', 'MM-9')];
      const execution = await run(8, { entityTypes: [SM] });

      expect(execution.status).toBe(SyncExecutionStatus.FAILED);
      expect(subMeters.createCalls).toHaveLength(0);
      const failed = resultsOf(SM, SyncRecordAction.FAILED)[0];
      expect(failed.errorMessage).toContain('was not found among the master meters of "Meters"');
      expect(failed.retryable).toBe(true);
      expect(failedRecords._rows).toHaveLength(1);
      expect(failedRecords._rows[0]).toMatchObject({ sourceId: 8, entityType: SM, externalId: 'SM-1', failureKind: 'parent_not_synced', parentExternalId: 'MM-9' });
    });

    it('a sub meter that names no master meter at all is a data problem that retrying cannot fix', async () => {
      answers.sub_meters = [{ externalId: 'SM-1', fields: { serialNumber: 'SM-S1', meterType: 'Electricity' } }];
      const execution = await run(8, { entityTypes: [SM] });

      expect(execution.status).toBe(SyncExecutionStatus.FAILED);
      expect(resultsOf(SM, SyncRecordAction.FAILED)[0].retryable).toBe(false);
    });

    it('the master meter arriving later in the same run (hierarchy order) is found: master meters are processed before sub meters', async () => {
      answers.master_meters = [{ externalId: 'MM-1', fields: { serialNumber: 'MM-S1', ...METER_FIELDS } }];
      answers.sub_meters = [subMeter('SM-1', 'MM-1')];
      const execution = await run(8);

      expect(execution.status).toBe(SyncExecutionStatus.SUCCEEDED);
      expect(execution.recordsCreated).toBe(2);
      expect(idsOf(subMeters.rows)).toHaveLength(1);
    });

    it('is idempotent: a second run creates nothing and duplicates no mapping', async () => {
      answers.master_meters = [{ externalId: 'MM-1', fields: { serialNumber: 'MM-S1', ...METER_FIELDS } }];
      answers.sub_meters = [subMeter('SM-1', 'MM-1')];
      await run(8);
      const again = await run(8);

      expect(again.recordsCreated).toBe(0);
      expect(again.recordsSkipped).toBe(2);
      expect(mappings._rows.filter((row: any) => row.source.id === 8)).toHaveLength(2);
    });

    it('the preview and the real run agree: a sub meter without its master meter cannot be created, with the same reason — and the preview writes nothing', async () => {
      answers.sub_meters = [subMeter('SM-1', 'MM-404')];
      const preview = await service.previewSync(8, { syncType: SyncType.FULL, entityTypes: [SM] });
      const entity = preview.entities[0];

      expect(entity).toMatchObject({ entityType: SM, fetched: 1, create: 0, failed: 1 });
      expect(entity.samples[0].reason).toContain('was not found among the master meters of "Meters"');
      expect(executions._rows).toHaveLength(0);
      expect(subMeters.createCalls).toHaveLength(0);
      expect(failedRecords._rows).toHaveLength(0);

      const real = await run(8, { entityTypes: [SM] });
      expect(resultsOf(SM, SyncRecordAction.FAILED)[0].errorMessage).toBe(entity.samples[0].reason);
      expect(real.recordsFailed).toBe(1);
    });

    it('the preview sees a sub meter whose master meter is created by the same run as creatable', async () => {
      answers.master_meters = [{ externalId: 'MM-1', fields: { serialNumber: 'MM-S1', ...METER_FIELDS } }];
      answers.sub_meters = [subMeter('SM-1', 'MM-1')];
      const preview = await service.previewSync(8, { syncType: SyncType.FULL });

      expect(preview.totals).toMatchObject({ fetched: 2, create: 2, failed: 0 });
    });
  });

  describe('File import — the same engine, fed by an uploaded file', () => {
    const FILE_SOURCE = 9;
    const rows = (...data: Array<Record<string, string>>) => data.map((row, index) => ({ ref: `row ${index + 2}`, data: row }));
    const input = (entityType: MappedEntityType, ...data: Array<Record<string, string>>) => ({ entityType, fileName: 'upload.csv', ...readFileRows(rows(...data), entityType, null) });
    const importFile = async (entityType: MappedEntityType, ...data: Array<Record<string, string>>) => {
      const started = await service.startImport(FILE_SOURCE, input(entityType, ...data), 5);
      await service.whenIdle();
      return executions._rows.find((row: any) => row.id === started.id);
    };
    const community = (id: string) => ({ id, name: `Community ${id}`, communityCode: id });
    const propertyRow = (id: string, parent: string) => ({ id, community_id: parent, name: `Property ${id}`, propertyCode: id, property_type: 'residential' });

    beforeEach(() => {
      sources._rows.push({ ...baseSource, id: FILE_SOURCE, name: 'Estate file', code: 'ESTATE_FILE', ingestionMethod: 'file', providerKey: null, supportedEntities: [CM, PR], authConfigEncrypted: null });
      mappings._rows.splice(0, mappings._rows.length); // no leftover communities of source 4: the file source brings its own
    });

    it('creates the records of each level, finds a property\'s community in the SAME source, and writes one history row for the file', async () => {
      const communities = await importFile(CM, community('C-1'), community('C-2'));
      expect(communities).toMatchObject({ triggerType: SyncTriggerType.FILE_IMPORT, status: SyncExecutionStatus.SUCCEEDED, recordsFetched: 2, recordsCreated: 2, recordsFailed: 0, triggeredBy: 5 });
      expect(communities.checkpoint.fileImport).toMatchObject({ fileName: 'upload.csv', rows: 2 });

      const props = await importFile(PR, propertyRow('P-1', 'C-1'), propertyRow('P-2', 'C-2'));
      expect(props).toMatchObject({ status: SyncExecutionStatus.SUCCEEDED, recordsCreated: 2 });
      expect(properties.createCalls.map((call: any) => call.communityId)).toEqual([mappingOf(FILE_SOURCE, CM, 'C-1').entityId, mappingOf(FILE_SOURCE, CM, 'C-2').entityId]);
      expect(mappings._rows.every((row: any) => row.source.id === FILE_SOURCE)).toBe(true);
    });

    it('is idempotent: importing the same file again creates nothing and duplicates no mapping', async () => {
      await importFile(CM, community('C-1'));
      const again = await importFile(CM, community('C-1'));
      expect(again).toMatchObject({ recordsCreated: 0, recordsSkipped: 1, status: SyncExecutionStatus.SUCCEEDED });
      expect(mappings._rows.filter((row: any) => row.entityType === CM)).toHaveLength(1);
    });

    it('applies the rows that are valid and reports each invalid one with its row number — a bad row never stops the rest', async () => {
      await importFile(CM, community('C-1'));
      const execution = await importFile(PR, propertyRow('P-1', 'C-1'), propertyRow('P-2', 'C-404'), { name: 'No id', propertyCode: 'X' }, { id: 'P-4', community_id: 'C-1', name: '', propertyCode: '', property_type: 'residential' });

      expect(execution).toMatchObject({ status: SyncExecutionStatus.PARTIALLY_FAILED, recordsFetched: 4, recordsCreated: 1, recordsFailed: 3 });
      const messages = resultsOf(PR, SyncRecordAction.FAILED).map((row: any) => row.errorMessage);
      expect(messages.some((m: string) => m.startsWith('Row 3:') && m.includes('was not found among the communities of "Estate file"'))).toBe(true);
      expect(messages.some((m: string) => m.startsWith('Row 4:') && m.includes('No id'))).toBe(true);
      expect(messages.some((m: string) => m.startsWith('Row 5:'))).toBe(true);
      expect(properties.createCalls).toHaveLength(1);
      expect(failedRecords._rows.map((row: any) => row.externalId).sort()).toEqual(['P-2', 'P-4']); // a row with no id has no identity to retry: it is reported in the run's results only
    });

    it('a corrected row imported later clears its failure from the retry queue', async () => {
      await importFile(CM, community('C-1'));
      await importFile(PR, propertyRow('P-2', 'C-404'));
      expect(failedRecords._rows.some((row: any) => row.externalId === 'P-2')).toBe(true);
      await importFile(PR, propertyRow('P-2', 'C-1'));
      expect(failedRecords._rows.some((row: any) => row.externalId === 'P-2')).toBe(false);
      expect(mappingOf(FILE_SOURCE, PR, 'P-2')).toBeDefined();
    });

    it('one id twice with DIFFERENT data applies neither row; the very same row twice is applied once', async () => {
      await importFile(CM, community('C-1'));
      const execution = await importFile(PR, propertyRow('P-1', 'C-1'), { ...propertyRow('P-1', 'C-1'), name: 'Other name' }, propertyRow('P-2', 'C-1'), propertyRow('P-2', 'C-1'));

      expect(properties.createCalls).toHaveLength(1);
      expect(mappingOf(FILE_SOURCE, PR, 'P-1')).toBeUndefined();
      expect(mappingOf(FILE_SOURCE, PR, 'P-2')).toBeDefined();
      expect(execution.recordsFailed).toBe(2);
      expect(resultsOf(PR, SyncRecordAction.FAILED)[0].errorMessage).toContain('appears 2 times in this file (row 2, row 3)');
    });

    it('a preview says what would happen and writes nothing — no history row, no mapping, no queue entry', async () => {
      await importFile(CM, community('C-1'));
      const before = { executions: executions._rows.length, mappings: mappings._rows.length };
      const preview = await service.previewImport(FILE_SOURCE, input(PR, propertyRow('P-1', 'C-1'), propertyRow('P-2', 'C-404')));

      expect(preview.entities[0]).toMatchObject({ entityType: PR, fetched: 2, create: 1, failed: 1 });
      expect(preview.entities[0].samples[0].reason).toMatch(/^Row 3: .*was not found among the communities/);
      expect({ executions: executions._rows.length, mappings: mappings._rows.length }).toEqual(before);
      expect(failedRecords._rows).toHaveLength(0);
    });

    it('never touches a source that is read from its API, and a file source is never synchronized', async () => {
      await expect(service.startImport(4, input(CM, community('C-1')))).rejects.toThrow(/read from its API/);
      await expect(service.previewImport(8, input(CM, community('C-1')))).rejects.toThrow(/read from its API/);
      await expect(run(FILE_SOURCE)).rejects.toThrow(/imports files/);
      await expect(service.previewSync(FILE_SOURCE, { syncType: SyncType.FULL })).rejects.toThrow(/imports files/);
      await expect(service.retryQueuedFailures(FILE_SOURCE)).rejects.toThrow();
    });

    it('refuses an entity type the file source does not import, and a disabled source', async () => {
      await expect(service.startImport(FILE_SOURCE, input(MM, { id: 'MM-1', serial_number: 'S' }))).rejects.toThrow(/not set up to import/);
      sources._rows.find((row: any) => row.id === FILE_SOURCE).enabled = false;
      await expect(service.startImport(FILE_SOURCE, input(CM, community('C-1')))).rejects.toThrow(/disabled/);
    });
  });
});
