import { MockAdapter } from '../adapters/mock.adapter';
import { GenericRestAdapter } from '../adapters/generic-rest.adapter';
import type { NormalizedExternalRecord } from '../adapters/provider-adapter.interface';
import { IntegrationSourceType } from '../entities/integration-source.entity';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { SyncExecutionStatus, SyncTriggerType, SyncType } from '../entities/sync-execution.entity';
import { SyncRecordAction } from '../entities/sync-record-result.entity';
import { ProviderProfileRegistry } from '../provider-profile/provider-profile.registry';
import { encryptSecret } from '../../../common/utils/encryption.util';
import { buildParentResolutionService } from '../parent-resolution/testing/parent-resolution-test-doubles';
import { SyncOrchestratorService } from './sync-orchestrator.service';
import { fakeAdoption, fakeDataSource, fakeExecutionsRepo, fakeFailedRecords, fakeHierarchyService, fakeLifecycle, fakeMappingsRepo, fakeMeterHandler, fakeRepo, fakeReviewService, fakeSourceLocksRepo, fakeValueMappings, realLockService } from './testing/sync-test-doubles';

const COMMUNITY = MappedEntityType.COMMUNITY;
const PROPERTY = MappedEntityType.PROPERTY;
const UNIT = MappedEntityType.UNIT;
const MM = MappedEntityType.MASTER_METER;
const SM = MappedEntityType.SUB_METER;
const ALL = [COMMUNITY, PROPERTY, UNIT, MM, SM];

/**
 * A provider that identifies every record by a NUMERIC id (`records[].id`, kept as the external id) and gives it a code of its own kind under `fields`: communityCode, propertyCode, unitCode, masterMeterCode,
 * subMeterCode. A child names its parent by `parentId`. The entity-specific codes are stored, updated when the provider changes them, and never confused with the id, the unit number or the serial number.
 */
describe('SyncOrchestratorService — the entity-specific codes a provider sends', () => {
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
  let dataSource: ReturnType<typeof fakeDataSource>;
  let service: SyncOrchestratorService;
  let fetchSpy: jest.SpyInstance;
  let originalKey: string | undefined;
  /** What the provider answers, per entity type. */
  let provider: Record<string, NormalizedExternalRecord[]>;

  const record = (id: number, fields: Record<string, unknown>, parentId?: number): NormalizedExternalRecord => ({
    externalId: String(id),
    fields,
    ...(parentId !== undefined ? { parentExternalId: String(parentId) } : {}),
  });

  /** The provider's first answer: one of each, ids 1 / 10 / 100 / 200 / 300, a unit in the property, a sub meter under the master meter. */
  const firstAnswer = (): Record<string, NormalizedExternalRecord[]> => ({
    [COMMUNITY]: [record(1, { name: 'Azizi Rivera', communityCode: 'AZR' })],
    [PROPERTY]: [record(10, { name: 'Tower A', propertyCode: 'RIV-T01', numberOfFloors: 10 }, 1)],
    [UNIT]: [record(100, { unitNumber: '101', floorNumber: 1, unitType: 'apartment', unitCode: 'RIV-T01-101' }, 10)],
    [MM]: [record(200, { serialNumber: 'SN-MM-200', masterMeterCode: 'MM-RIV-001' })],
    [SM]: [record(300, { serialNumber: 'SN-SM-300', subMeterCode: 'SM-RIV-001' }, 200)],
  });

  /** The same records, every code changed by the provider. */
  const changedAnswer = (): Record<string, NormalizedExternalRecord[]> => ({
    [COMMUNITY]: [record(1, { name: 'Azizi Rivera', communityCode: 'AZR-2' })],
    [PROPERTY]: [record(10, { name: 'Tower A', propertyCode: 'RIV-T01-B', numberOfFloors: 10 }, 1)],
    [UNIT]: [record(100, { unitNumber: '101', floorNumber: 1, unitType: 'apartment', unitCode: 'RIV-T01-101-B' }, 10)],
    [MM]: [record(200, { serialNumber: 'SN-MM-200', masterMeterCode: 'MM-RIV-001-B' })],
    [SM]: [record(300, { serialNumber: 'SN-SM-300', subMeterCode: 'SM-RIV-001-B' }, 200)],
  });

  const run = (options: Record<string, unknown> = {}) => service.runSync(1, { syncType: SyncType.FULL, triggerType: SyncTriggerType.MANUAL, ...options } as never);
  const mappingOf = (type: MappedEntityType, externalId: string) => mappings._rows.find((m: any) => m.entityType === type && m.externalId === externalId);
  /** The id of the CCB record a provider record is linked to. */
  const entityIdOf = (type: MappedEntityType, externalId: string): number => mappingOf(type, externalId)?.entityId;
  /** Every record is where the provider says it is: nothing is moved (a unit and a property are checked against the table's own parent). */
  const settleParents = () => {
    dataSource.parents[`properties:${entityIdOf(PROPERTY, '10')}`] = entityIdOf(COMMUNITY, '1');
    dataSource.parents[`units:${entityIdOf(UNIT, '100')}`] = entityIdOf(PROPERTY, '10');
  };

  beforeAll(() => {
    originalKey = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64');
  });
  afterAll(() => {
    if (originalKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = originalKey;
  });

  beforeEach(async () => {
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
    dataSource = fakeDataSource();
    // every fake counts its ids from 1: start each kind of record at a different number, so a child that took another kind's id could not pass by luck
    properties.seed({});
    for (let i = 0; i < 2; i++) units.seed({});
    for (let i = 0; i < 3; i++) masterMeters.seed({});
    for (let i = 0; i < 4; i++) subMeters.seed({});
    service = new SyncOrchestratorService(
      sources as never, mappings as never, executions as never, recordResults as never,
      realLockService(sourceLocks, executions), fakeFailedRecords() as never, fakeAdoption() as never, fakeLifecycle() as never, dataSource as never,
      new GenericRestAdapter(), new MockAdapter(),
      communities as never, properties as never, units as never,
      masterMeters as never, subMeters as never, fakeReviewService() as never,
      new ProviderProfileRegistry(), fakeValueMappings() as never, buildParentResolutionService({ mappings, sources }).service,
    );
    await sources.save({
      id: 1, name: 'Provider', code: 'PROVIDER_1', sourceType: IntegrationSourceType.TEST_MOCK, enabled: true, supportedEntities: ALL,
      fieldMapping: null, ownershipRules: null, syncFrequency: null, authConfigEncrypted: encryptSecret(JSON.stringify({ mockRecordCount: 1 })), lastSyncedAt: null,
    });
    provider = firstAnswer();
    fetchSpy = jest.spyOn(MockAdapter.prototype, 'fetchPage').mockImplementation(async (params) => ({ records: provider[params.entityType] ?? [], nextCursor: null, hasMore: false }));
  });
  afterEach(() => fetchSpy.mockRestore());

  it('1. the first sync saves all five codes exactly as the provider sent them', async () => {
    const execution = await run();

    expect(execution.status).toBe(SyncExecutionStatus.SUCCEEDED);
    expect(execution.recordsFailed).toBe(0);
    expect(execution.recordsCreated).toBe(5);
    // a community's and a property's code are the columns they have always had (communities.code, properties.property_code), under the property names communityCode / propertyCode
    expect(communities.createCalls[0]).toMatchObject({ name: 'Azizi Rivera', communityCode: 'AZR' });
    expect(properties.createCalls[0]).toMatchObject({ name: 'Tower A', propertyCode: 'RIV-T01' });
    // no entity is given a generic `code` or `businessCode`
    for (const created of [communities.createCalls[0], properties.createCalls[0]]) {
      expect(created).not.toHaveProperty('code');
      expect(created).not.toHaveProperty('businessCode');
    }
    // a unit and the two meters have a column of their own (units.unit_code, master_meters.master_meter_code, sub_meters.sub_meter_code)
    expect(units.createCalls[0]).toMatchObject({ unitNumber: '101', unitCode: 'RIV-T01-101' });
    expect(masterMeters.createCalls[0]).toMatchObject({ serialNumber: 'SN-MM-200', masterMeterCode: 'MM-RIV-001' });
    expect(subMeters.createCalls[0]).toMatchObject({ serialNumber: 'SN-SM-300', subMeterCode: 'SM-RIV-001' });
  });

  it('3. a unit keeps its own unitCode — never its unit number, the provider id or a generic business code', async () => {
    await run();

    const unit = units.createCalls[0];
    expect(unit.unitCode).toBe('RIV-T01-101');
    expect(unit.unitCode).not.toBe(unit.unitNumber);
    expect(unit.unitCode).not.toBe('100');
    // the provider's numeric id is the record's EXTERNAL id, and only that: no generic business code is made of it for anything
    expect(mappingOf(UNIT, '100')).toBeDefined();
    for (const created of [communities.createCalls[0], properties.createCalls[0], units.createCalls[0], masterMeters.createCalls[0], subMeters.createCalls[0]]) expect(created.businessCode ?? null).toBeNull();
  });

  it('a unit the provider sent without a unitCode is created without one — the unit number is not a code', async () => {
    provider[UNIT] = [record(100, { unitNumber: '101', floorNumber: 1, unitType: 'apartment' }, 10)];

    await run();

    expect(units.createCalls[0].unitNumber).toBe('101');
    expect(units.createCalls[0].unitCode ?? null).toBeNull();
  });

  it('4. a unit finds its property, and a property its community, through `parentId` — not by the order the provider lists them in', async () => {
    provider[COMMUNITY] = [record(1, { name: 'Azizi Rivera', communityCode: 'AZR' }), record(2, { name: 'Azizi Beach', communityCode: 'AZB' })];
    provider[PROPERTY] = [
      record(10, { name: 'Tower A', propertyCode: 'RIV-T01', numberOfFloors: 10 }, 2), // Tower A is in the SECOND community
      record(11, { name: 'Tower B', propertyCode: 'RIV-T02', numberOfFloors: 8 }, 1),
    ];
    provider[UNIT] = [
      record(100, { unitNumber: '101', floorNumber: 1, unitType: 'apartment', unitCode: 'RIV-T01-101' }, 11), // in the property listed SECOND
      record(101, { unitNumber: '102', floorNumber: 1, unitType: 'apartment', unitCode: 'RIV-T02-102' }, 10),
    ];

    const execution = await run();

    expect(execution.recordsFailed).toBe(0);
    const propertyCoded = (code: string) => properties.createCalls.find((p) => p.propertyCode === code);
    const unitCoded = (code: string) => units.createCalls.find((u) => u.unitCode === code);
    expect(propertyCoded('RIV-T01').communityId).toBe(entityIdOf(COMMUNITY, '2'));
    expect(propertyCoded('RIV-T02').communityId).toBe(entityIdOf(COMMUNITY, '1'));
    expect(unitCoded('RIV-T01-101').propertyId).toBe(entityIdOf(PROPERTY, '11'));
    expect(unitCoded('RIV-T02-102').propertyId).toBe(entityIdOf(PROPERTY, '10'));
    // the parent is the provider's own id of it, kept with the child's link
    expect(mappingOf(UNIT, '100').externalParentId).toBe('11');
    expect(mappingOf(PROPERTY, '10').externalParentId).toBe('2');
  });

  it('5. a sub meter finds its master meter through `parentId`', async () => {
    provider[MM] = [record(200, { serialNumber: 'SN-MM-200', masterMeterCode: 'MM-RIV-001' }), record(201, { serialNumber: 'SN-MM-201', masterMeterCode: 'MM-RIV-002' })];
    provider[SM] = [
      record(300, { serialNumber: 'SN-SM-300', subMeterCode: 'SM-RIV-001' }, 201), // under the master meter listed SECOND
      record(301, { serialNumber: 'SN-SM-301', subMeterCode: 'SM-RIV-002' }, 200),
    ];

    const execution = await run();

    expect(execution.recordsFailed).toBe(0);
    const subCoded = (code: string) => subMeters.createCalls.find((s) => s.subMeterCode === code);
    expect(subCoded('SM-RIV-001').masterMeterId).toBe(entityIdOf(MM, '201'));
    expect(subCoded('SM-RIV-002').masterMeterId).toBe(entityIdOf(MM, '200'));
    expect(mappingOf(SM, '300').externalParentId).toBe('201');
  });

  it('a sub meter whose master meter the provider has not sent fails on its own, naming the missing parent, and nothing is guessed', async () => {
    provider[MM] = [];

    const execution = await run();

    expect(execution.recordsFailed).toBe(1);
    expect(subMeters.createCalls).toHaveLength(0);
    const failed = recordResults._rows.find((r: any) => r.action === SyncRecordAction.FAILED);
    expect(failed.retryable).toBe(true);
    expect(failed.errorMessage).toMatch(/200/);
    expect(failed.errorMessage).toMatch(/not found/);
  });

  it('2. a later sync updates every code the provider changed, on the same records', async () => {
    await run();
    settleParents();
    provider = changedAnswer();

    const execution = await run();

    expect(execution.recordsFailed).toBe(0);
    expect(execution.recordsCreated).toBe(0);
    expect(execution.recordsUpdated).toBe(5);
    expect(communities.updateCalls[0].dto).toMatchObject({ communityCode: 'AZR-2' });
    expect(properties.updateCalls[0].dto).toMatchObject({ propertyCode: 'RIV-T01-B' });
    expect(units.updateCalls[0].dto).toMatchObject({ unitCode: 'RIV-T01-101-B' });
    expect(masterMeters.updateCalls[0].dto).toMatchObject({ masterMeterCode: 'MM-RIV-001-B' });
    expect(subMeters.updateCalls[0].dto).toMatchObject({ subMeterCode: 'SM-RIV-001-B' });
    expect(communities.rows[entityIdOf(COMMUNITY, '1')].communityCode).toBe('AZR-2');
    expect(properties.rows[entityIdOf(PROPERTY, '10')].propertyCode).toBe('RIV-T01-B');
    expect(units.rows[entityIdOf(UNIT, '100')].unitCode).toBe('RIV-T01-101-B');
    expect(masterMeters.rows[entityIdOf(MM, '200')].masterMeterCode).toBe('MM-RIV-001-B');
    expect(subMeters.rows[entityIdOf(SM, '300')].subMeterCode).toBe('SM-RIV-001-B');
  });

  it('10. syncing the same answer again creates nothing twice: one record and one link per provider record', async () => {
    await run();
    settleParents();

    const again = await run();

    expect(again.recordsCreated).toBe(0);
    expect(again.recordsUpdated).toBe(0);
    expect(again.recordsSkipped).toBe(5);
    for (const writer of [communities, properties, units, masterMeters, subMeters]) expect(writer.createCalls).toHaveLength(1);
    expect(mappings._rows).toHaveLength(5);
  });

  it('9. a sync updating a meter changes its code and never what CCB decides: property, unit, status, installation', async () => {
    const masterMeterId = masterMeters.seed({ serialNumber: 'OLD-MM', masterMeterCode: 'OLD-MM-CODE', status: 'active', propertyId: 5, installationDate: '2026-01-02' });
    await mappings.save({ entityType: MM, entityId: masterMeterId, source: sources._rows[0], externalId: '200', lastSyncedAt: new Date(), syncHash: 'stale', externalUpdatedAt: null });
    const subMeterId = subMeters.seed({ serialNumber: 'OLD-SM', subMeterCode: 'OLD-SM-CODE', status: 'inactive', unitId: 7, masterMeterId, installationDate: '2026-01-03' });
    await mappings.save({ entityType: SM, entityId: subMeterId, source: sources._rows[0], externalId: '300', externalParentId: '200', lastSyncedAt: new Date(), syncHash: 'stale', externalUpdatedAt: null });

    const execution = await run({ entityTypes: [MM, SM] });

    expect(execution.recordsUpdated).toBe(2);
    expect(masterMeters.updateCalls[0].dto).toMatchObject({ masterMeterCode: 'MM-RIV-001', serialNumber: 'SN-MM-200' });
    expect(subMeters.updateCalls[0].dto).toMatchObject({ subMeterCode: 'SM-RIV-001', serialNumber: 'SN-SM-300' });
    for (const forbidden of ['propertyId', 'unitId', 'status', 'installationDate', 'origin']) {
      expect(masterMeters.updateCalls[0].dto).not.toHaveProperty(forbidden);
      expect(subMeters.updateCalls[0].dto).not.toHaveProperty(forbidden);
    }
    // what CCB decided is still there
    expect(masterMeters.rows[masterMeterId]).toMatchObject({ masterMeterCode: 'MM-RIV-001', status: 'active', propertyId: 5, installationDate: '2026-01-02' });
    expect(subMeters.rows[subMeterId]).toMatchObject({ subMeterCode: 'SM-RIV-001', status: 'inactive', unitId: 7, installationDate: '2026-01-03', masterMeterId });
  });

  it('a code is an ordinary ownable field: a source whose saved ownership list does not tick it does not write it — nothing is written implicitly', async () => {
    sources._rows[0].ownershipRules = {
      [UNIT]: ['unitNumber', 'floorNumber', 'unitType'],
      [MM]: ['serialNumber'],
      [SM]: ['serialNumber'],
    };

    const execution = await run();

    expect(execution.recordsFailed).toBe(0);
    expect(units.createCalls[0]).toMatchObject({ unitNumber: '101' });
    expect(units.createCalls[0]).not.toHaveProperty('unitCode');
    expect(masterMeters.createCalls[0]).toMatchObject({ serialNumber: 'SN-MM-200' });
    expect(masterMeters.createCalls[0]).not.toHaveProperty('masterMeterCode');
    expect(subMeters.createCalls[0]).toMatchObject({ serialNumber: 'SN-SM-300' });
    expect(subMeters.createCalls[0]).not.toHaveProperty('subMeterCode');
  });

  it('a code the source owns is written; one it ticked for another entity is not', async () => {
    sources._rows[0].ownershipRules = {
      [UNIT]: ['unitNumber', 'floorNumber', 'unitType', 'unitCode'],
      [MM]: ['serialNumber', 'masterMeterCode'],
      [SM]: ['serialNumber'],
    };

    await run();

    expect(units.createCalls[0]).toMatchObject({ unitNumber: '101', unitCode: 'RIV-T01-101' });
    expect(masterMeters.createCalls[0]).toMatchObject({ masterMeterCode: 'MM-RIV-001' });
    expect(subMeters.createCalls[0]).not.toHaveProperty('subMeterCode');
  });

  it('a source saved with the retired `code` / `businessCode` ownership names still works: `code` reads as the community\'s own code, `businessCode` as nothing', async () => {
    sources._rows[0].ownershipRules = { [COMMUNITY]: ['name', 'code', 'businessCode'], [PROPERTY]: ['name', 'code', 'numberOfFloors'] };

    await run({ entityTypes: [COMMUNITY, PROPERTY] });

    expect(communities.createCalls[0]).toMatchObject({ name: 'Azizi Rivera', communityCode: 'AZR' });
    expect(properties.createCalls[0]).toMatchObject({ name: 'Tower A', propertyCode: 'RIV-T01', numberOfFloors: 10 });
    for (const created of [communities.createCalls[0], properties.createCalls[0]]) {
      expect(created).not.toHaveProperty('code');
      expect(created).not.toHaveProperty('businessCode');
    }
  });

  it('a provider that sends no code for a community or a property is refused with the code named — never given another entity\'s, an id or a generic code', async () => {
    provider[COMMUNITY] = [record(1, { name: 'Azizi Rivera' })];

    const execution = await run({ entityTypes: [COMMUNITY] });

    expect(execution.recordsFailed).toBe(1);
    expect(communities.createCalls).toHaveLength(0);
    const failed = recordResults._rows.find((r: any) => r.action === SyncRecordAction.FAILED);
    expect(failed.errorMessage).toMatch(/communityCode/);
  });

  it('a provider that sends the retired generic names (`code`, `businessCode`) instead of the entity\'s own code gets no code stored from them', async () => {
    provider[COMMUNITY] = [record(1, { name: 'Azizi Rivera', code: 'AZR', businessCode: 'AZR-BC' })];

    const execution = await run({ entityTypes: [COMMUNITY] });

    expect(execution.recordsFailed).toBe(1);
    expect(communities.createCalls).toHaveLength(0);
  });

  it('the preview reads a code attribute whatever the field mapping says — it is never listed as unread — while an attribute nothing reads is', async () => {
    sources._rows[0].fieldMapping = { name: 'name', unitNumber: 'unitNumber', floorNumber: 'floorNumber', unitType: 'unitType' };
    provider[UNIT] = [record(100, { unitNumber: '101', floorNumber: 1, unitType: 'apartment', unitCode: 'RIV-T01-101', colour: 'red' }, 10)];

    const preview = await service.previewSync(1, { syncType: SyncType.FULL, entityTypes: [UNIT] });

    const listed = preview.fieldUse.flatMap((entry) => entry.fields).map((fieldRow) => fieldRow.field);
    expect(listed).toContain('colour');
    expect(listed).not.toContain('unitCode');
  });
});
