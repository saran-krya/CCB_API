import { GenericRestAdapter } from '../adapters/generic-rest.adapter';
import { buildPageRequest, definitionFor, previewRequest } from '../adapters/profile-request';
import { parsePage } from '../adapters/profile-response';
import { prepareConnectionTest } from '../connection-test/connection-test.config';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { API_STYLE, apiStyleSpec, connectionTestDefaults } from '../provider-profile/api-styles';
import { BUILT_IN_PROVIDER_PROFILES } from '../provider-profile/built-in-profiles';
import { ConnectorSettings } from '../provider-profile/connector-settings';
import { ProviderProfileRegistry } from '../provider-profile/provider-profile.registry';
import { ProviderProfile } from '../provider-profile/provider-profile.types';
import { SyncContractService } from './sync-contract.service';

/**
 * THE METER INVENTORY'S ADDRESSES. A system that serves master data through the CCB contract (`{Base URL}?entityType=communities`) and its meter inventory as plain lists BELOW the Base URL
 * (`{Base URL}/master_meters`, `{Base URL}/sub_meters`, direct JSON arrays) is read by the Custom API Contract style. These specs pin, with a made-up address, what is asked for each entity type, how the answer is
 * read, that the request preview and the request the engine builds come from the same definition, that the connection test stays a check of the Base URL itself, and that a style the engine does not know is
 * never silently read as the default (which would send the meters to the Base URL, with the entity type as a parameter). Nothing here sends a request: the real-socket proof is api-styles.e2e.spec.ts.
 */
const registry = new ProviderProfileRegistry([...BUILT_IN_PROVIDER_PROFILES]);
const GENERIC = registry.latest('generic_rest_api') as ProviderProfile;
const { COMMUNITY, PROPERTY, UNIT, MASTER_METER, SUB_METER } = MappedEntityType;

const BASE = 'https://api.provider.test/functions/v1/ccb-master-data';
const CUSTOM: ConnectorSettings = { apiStyle: API_STYLE.CONTRACT_AND_TABLES };
const SINCE = new Date('2026-10-01T00:00:00.000Z');

const request = (type: MappedEntityType, settings: ConnectorSettings | undefined, extra: { baseUrl?: string; cursor?: string | null; updatedSince?: Date | null; pageSize?: number } = {}) =>
  buildPageRequest({ baseUrl: extra.baseUrl ?? BASE, authHeaders: { apikey: 'test-key' }, entityType: type, definition: definitionFor(type, GENERIC, settings), pageSize: extra.pageSize ?? 100, cursor: extra.cursor, updatedSince: extra.updatedSince });

describe('the meter inventory under the Custom API Contract — the address of each request', () => {
  it.each([
    [MASTER_METER, 'master_meters'],
    [SUB_METER, 'sub_meters'],
  ])('asks %s at its own path below the Base URL, as a plain GET with limit and offset — and nothing else', (type, path) => {
    const sent = request(type, CUSTOM);

    expect(sent.method).toBe('GET');
    expect(sent.url).toBe(`${BASE}/${path}?limit=100&offset=0`);
    expect(sent.body).toBeUndefined();
    expect(sent.headers).toEqual({ apikey: 'test-key' });
    // the label of a report: the method and the path, never the host and never a query string
    expect(sent.label).toBe(`GET /functions/v1/ccb-master-data/${path}`);
    const query = [...new URL(sent.url).searchParams.keys()];
    expect(query).toEqual(['limit', 'offset']);
    for (const never of ['entityType', 'select', 'order', 'updatedSince', 'pageSize', 'cursor']) expect(query).not.toContain(never);
  });

  it.each([
    ['the Base URL as it is', BASE, `${BASE}/master_meters?limit=100&offset=0`],
    ['a trailing slash on the Base URL', `${BASE}/`, `${BASE}/master_meters?limit=100&offset=0`],
    ['a query string on the Base URL (kept, in front)', `${BASE}?v=1`, `${BASE}/master_meters?v=1&limit=100&offset=0`],
  ])('joins the path BELOW the Base URL — %s', (_label, baseUrl, expected) => {
    expect(request(MASTER_METER, CUSTOM, { baseUrl }).url).toBe(expected);
  });

  it('pages by offset, and reads a meter list in full every time: a change filter is never sent to a list that did not promise one', () => {
    expect(request(SUB_METER, CUSTOM, { cursor: '200', pageSize: 50 }).url).toBe(`${BASE}/sub_meters?limit=50&offset=200`);
    expect(request(MASTER_METER, CUSTOM, { updatedSince: SINCE }).url).toBe(`${BASE}/master_meters?limit=100&offset=0`);
    expect(new GenericRestAdapter().incrementalFor(MASTER_METER, GENERIC, CUSTOM)).toBe(false);
  });

  it('follows the table name a source states, and only that: the path is metadata, never a branch in the engine', () => {
    const own: ConnectorSettings = { ...CUSTOM, entities: { [MASTER_METER]: { table: 'meters_master' } } };

    expect(request(MASTER_METER, own).url).toBe(`${BASE}/meters_master?limit=100&offset=0`);
    expect(request(SUB_METER, own).url).toBe(`${BASE}/sub_meters?limit=100&offset=0`);
    expect(previewRequest(MASTER_METER, definitionFor(MASTER_METER, GENERIC, own)).text).toBe('GET {Base URL}/meters_master');
  });

  it('leaves master data exactly as the contract asks it — the entity type is a parameter of the Base URL itself', () => {
    expect(request(COMMUNITY, CUSTOM).url).toBe(`${BASE}?entityType=communities&pageSize=100`);
    expect(request(PROPERTY, CUSTOM, { cursor: 'c2' }).url).toBe(`${BASE}?entityType=properties&pageSize=100&cursor=c2`);
    expect(request(UNIT, CUSTOM, { updatedSince: SINCE }).url).toBe(`${BASE}?entityType=units&pageSize=100&updatedSince=2026-10-01T00%3A00%3A00.000Z`);
    expect(request(COMMUNITY, CUSTOM, { baseUrl: `${BASE}/` }).url).toBe(`${BASE}/?entityType=communities&pageSize=100`);
    expect(request(COMMUNITY, CUSTOM, { baseUrl: `${BASE}?v=1` }).url).toBe(`${BASE}?v=1&entityType=communities&pageSize=100`);
  });

  it('is what a source that never chose the style does NOT get: the default pattern asks the Base URL, with the entity type as a parameter', () => {
    // the Generic REST API pattern is ONE address that takes the entity type as a parameter — for the meters too. A system that serves them below the Base URL needs the Custom API Contract.
    expect(request(MASTER_METER, undefined).url).toBe(`${BASE}?entityType=master_meters&pageSize=100`);
    expect(request(SUB_METER, { apiStyle: API_STYLE.CCB_CONTRACT }).url).toBe(`${BASE}?entityType=sub_meters&pageSize=100`);
  });
});

describe('the meter inventory under the Custom API Contract — how the answer is read', () => {
  const masterRows = [
    { id: 7001, property_id: 10, serial_number: 'MM-7001', updated_at: '2026-11-01T00:00:00.000Z' },
    { id: 7002, property_id: 10, serial_number: 'MM-7002', updated_at: '2026-11-01T00:00:00.000Z' },
  ];
  const subRows = [
    { id: 8001, master_meter_id: 7001, property_id: 10, unit_id: 100, serial_number: 'SM-8001', updated_at: '2026-11-01T00:00:00.000Z' },
    { id: 8002, master_meter_id: 7001, property_id: 10, unit_id: null, serial_number: 'SM-8002', updated_at: '2026-11-01T00:00:00.000Z' },
  ];
  const read = (type: MappedEntityType, body: unknown, input: { cursor?: string | null; pageSize: number }) => parsePage(body, type, definitionFor(type, GENERIC, CUSTOM), input);

  it('reads a master meter list that is the whole answer — a direct JSON array', () => {
    const page = read(MASTER_METER, masterRows, { pageSize: 100 });

    // a master meter has no parent: the property its row names is the provider's own idea, not read
    expect(page.records.map((record) => [record.externalId, record.parentExternalId])).toEqual([['7001', undefined], ['7002', undefined]]);
    expect(page.records[0].fields).toMatchObject({ serial_number: 'MM-7001', serialNumber: 'MM-7001' });
    expect(page.invalid).toEqual([]);
  });

  it('reads a sub meter list the same way, with its master meter as the parent — and nothing of the unit or the property it reports', () => {
    const page = read(SUB_METER, subRows, { pageSize: 100 });

    expect(page.records.map((record) => [record.externalId, record.parentExternalId])).toEqual([
      ['8001', '7001'],
      ['8002', '7001'],
    ]);
    expect(page.records.every((record) => !('propertyExternalId' in record) && !('unitExternalId' in record))).toBe(true);
  });

  it('follows the list by offset: a full page means there is more, a short or an empty one ends it', () => {
    expect(read(MASTER_METER, masterRows, { pageSize: 2 })).toMatchObject({ hasMore: true, nextCursor: '2' });
    expect(read(MASTER_METER, masterRows, { pageSize: 2, cursor: '2' })).toMatchObject({ hasMore: true, nextCursor: '4' });
    expect(read(MASTER_METER, masterRows.slice(0, 1), { pageSize: 2, cursor: '4' })).toMatchObject({ hasMore: false, nextCursor: null });
    expect(read(SUB_METER, [], { pageSize: 2 })).toMatchObject({ records: [], hasMore: false, nextCursor: null });
  });

  it('refuses an answer that is not a direct list, and says what was expected', () => {
    for (const type of [MASTER_METER, SUB_METER]) {
      expect(() => read(type, { records: masterRows, nextCursor: null, hasMore: false }, { pageSize: 100 })).toThrow('Unexpected response shape — expected the list of records as the whole answer.');
      expect(() => read(type, { error: 'not found' }, { pageSize: 100 })).toThrow('Unexpected response shape — expected the list of records as the whole answer.');
    }
  });

  it('reads master data as the contract answers it — records, a cursor and a flag', () => {
    const page = read(COMMUNITY, { records: [{ id: 1, updatedAt: '2026-11-01T00:00:00.000Z', parentId: null, fields: { communityCode: 'COM-01', name: 'Community 1' } }], nextCursor: 'c1', hasMore: true }, { pageSize: 1 });

    expect(page).toMatchObject({ hasMore: true, nextCursor: 'c1' });
    expect(page.records[0]).toMatchObject({ externalId: '1', fields: { communityCode: 'COM-01' } });
    // …and a bare list is NOT what the contract answers
    expect(() => read(COMMUNITY, masterRows, { pageSize: 100 })).toThrow('Unexpected response shape — expected { records: [...], nextCursor, hasMore }.');
  });

  it('reports a meter that is identified by a code instead of a numeric id as a problem of THAT record, and still reads the rest', () => {
    const page = read(MASTER_METER, [{ id: 'MM-7001', property_id: 10 }, masterRows[1]], { pageSize: 100 });

    expect(page.records.map((record) => record.externalId)).toEqual(['7002']);
    expect(page.invalid).toHaveLength(1);
    expect(page.invalid?.[0].message).toMatch(/not a whole number/);
  });
});

describe('the request preview, the connection test and the Sync Contract — one set of definitions', () => {
  const inspect = jest.fn();
  const service = new SyncContractService(registry, { inspectPage: inspect } as unknown as GenericRestAdapter);
  beforeEach(() => inspect.mockReset());

  it('shows the very request the engine builds: the preview of a meter is its path and the parameters that name what is asked, nothing written out anywhere else', () => {
    for (const [type, path] of [[MASTER_METER, '/master_meters'], [SUB_METER, '/sub_meters'], [COMMUNITY, '']] as const) {
      const listed = previewRequest(type, definitionFor(type, GENERIC, CUSTOM));
      const sent = new URL(request(type, CUSTOM).url);

      expect(listed.path).toBe(path);
      expect(sent.pathname).toBe(`/functions/v1/ccb-master-data${path}`);
      for (const { name, value } of listed.query) expect(sent.searchParams.get(name)).toBe(value);
    }
    const result = service.preview({ providerKey: 'generic_rest_api', connectorSettings: CUSTOM, entityTypes: [MASTER_METER, SUB_METER, COMMUNITY] });
    expect(result.requests.map((listed) => listed.text)).toEqual(['GET {Base URL}?entityType=communities', 'GET {Base URL}/master_meters', 'GET {Base URL}/sub_meters']);
  });

  it('keeps the connection test a check of the Base URL itself — it never takes an entity path, whatever the entity types read', () => {
    for (const settings of [undefined, CUSTOM, { ...CUSTOM, entities: { [MASTER_METER]: { table: 'meters_master' } } } as ConnectorSettings]) {
      expect(connectionTestDefaults(apiStyleSpec(settings?.apiStyle), GENERIC).endpoint).toBeUndefined();
    }
    // with no endpoint named, the test is built on the Base URL as it is: no entity path, no entity type
    const prepared = prepareConnectionTest({ baseUrl: BASE, authType: 'api_key', apiKey: 'test-key', apiKeyHeader: 'apikey' });
    expect(prepared.ok).toBe(true);
    if (prepared.ok) {
      expect(prepared.test.url.href).toBe(BASE);
      expect(prepared.test.method).toBe('GET');
      expect(prepared.test.label).toBe('GET /functions/v1/ccb-master-data');
    }
  });

  it('never reads an API style it does not know as the default: a Sync Contract and its preview refuse it and name the styles there are', async () => {
    // the default would send the meters to the Base URL (`?entityType=master_meters`) and report that as the request — so an identifier that is misspelled, or that no release knows, is a configuration problem.
    for (const apiStyle of ['contract_tables', 'Contract_And_Tables', ' contract_and_tables', 'contract-and-tables', '']) {
      const listed = service.preview({ providerKey: 'generic_rest_api', connectorSettings: { apiStyle } });
      expect(listed.requests).toEqual([]);
      expect(listed.problem).toBe('The connector settings are not valid: The API style must be "ccb_contract", "table_based" or "contract_and_tables".');

      const validated = await service.validate({ providerKey: 'generic_rest_api', connection: { baseUrl: BASE, authType: 'api_key', apiKey: 'test-key' }, connectorSettings: { apiStyle } });
      expect(validated).toMatchObject({ valid: false, code: 'CONFIGURATION_ERROR', entities: [] });
      expect(validated.message).toBe(listed.problem);
    }
    // nothing was asked of any system
    expect(inspect).not.toHaveBeenCalled();
  });

  it('asks the validation for the meters with the SAME settings the sync is built from, so what it checks is what a sync reads', async () => {
    inspect.mockResolvedValue({ status: 200, json: true, request: '', checks: [], sampleFieldNames: [], recordCount: 1, latencyMs: 1 });

    const result = await service.validate({ providerKey: 'generic_rest_api', connection: { baseUrl: BASE, authType: 'api_key', apiKey: 'test-key' }, connectorSettings: CUSTOM, entityTypes: [MASTER_METER, SUB_METER] });

    expect(result.valid).toBe(true);
    expect(inspect.mock.calls.map(([params]) => [params.entityType, params.settings, params.profile.key])).toEqual([
      [MASTER_METER, CUSTOM, 'generic_rest_api'],
      [SUB_METER, CUSTOM, 'generic_rest_api'],
    ]);
    expect(result.entities.map((entity) => entity.testedRequest)).toEqual(['GET /master_meters', 'GET /sub_meters']);
  });
});
