import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GenericRestAdapter } from '../adapters/generic-rest.adapter';
import { runConnectionTest } from '../connection-test/connection-test.runner';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { apiStyleSpec, connectionTestDefaults } from '../provider-profile/api-styles';
import { BUILT_IN_PROVIDER_PROFILES } from '../provider-profile/built-in-profiles';
import { ConnectorSettings, withStyleAuthDefaults } from '../provider-profile/connector-settings';
import { ProviderProfileRegistry } from '../provider-profile/provider-profile.registry';
import { ProviderProfile } from '../provider-profile/provider-profile.types';
import { SyncContractService } from './sync-contract.service';
import { SYNC_CONTRACT_CODE } from './sync-contract.types';

/**
 * The CONTRACT-AND-TABLES API style end to end, with REAL sockets: one address that answers master data through the CCB contract (`?entityType=…`, cursor paging) and the meter inventory as plain lists below it
 * (`/master_meters`, `/sub_meters`: a bare array, `limit` / `offset`) — the shape of a custom API that serves master data and a meter inventory from one address. The real adapter, the real SSRF guard, the real
 * request builder, the real parser, the real contract service and the real connection test talk to a stand-in server (a made-up address, a made-up key); nothing here touches a real system.
 *
 * What it proves: the connection test, the sync contract validation and a sync are built from the SAME metadata — the same address, the same key header, the same paging parameters — and the style decides, entity
 * type by entity type, how each is asked. The engine knows no provider: every path and parameter below comes from provider-profile/api-styles.ts.
 *
 * Only two things are scripted, exactly as in profile-sync.e2e.spec.ts: DNS answers with a public address and `http.request` is pointed at the local server.
 */
jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));
const { lookup } = jest.requireMock('node:dns/promises') as { lookup: jest.Mock };

const mockProvider = { port: 0 };
jest.mock('node:http', () => {
  const actual = jest.requireActual('node:http');
  return {
    ...actual,
    request: (options: Record<string, unknown>, callback: unknown) => actual.request({ ...options, host: '127.0.0.1', port: mockProvider.port }, callback),
  };
});

jest.setTimeout(30_000);

const KEY = 'sk-live-E2E-STYLE-KEY';
const BASE = 'http://api.provider.test';
const PATH = '/functions/v1/ccb-master-data';
const BASE_URL = `${BASE}${PATH}`;

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
}

let server: Server;
const seen: Seen[] = [];
const sockets = new Set<import('node:net').Socket>();
/** Make the stand-in answer the way a system that still identifies master data by its business codes does. */
let businessCodeIds = false;

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const numbers = (count: number, first: number): number[] => Array.from({ length: count }, (_, i) => first + i);

/** Master data as the CCB contract answers it: `id` and `parentId` are the numeric ids of the rows, the business codes are ordinary fields. Communities are built per request so a test can switch the stand-in to business-code ids. */
function masterData(type: string): Array<Record<string, unknown>> | undefined {
  if (type === 'communities') {
    return numbers(5, 1).map((n) => ({ id: businessCodeIds ? `COM-0${n}` : n, updatedAt: '2026-11-01T00:00:00.000Z', parentId: null, fields: { communityCode: `COM-0${n}`, name: `Community ${n}` } }));
  }
  if (type === 'properties') return numbers(4, 10).map((n) => ({ id: n, updatedAt: '2026-11-01T00:00:00.000Z', parentId: 1, fields: { propertyCode: `PRP-${n}`, name: `Property ${n}` } }));
  if (type === 'units') return numbers(3, 100).map((n) => ({ id: n, updatedAt: '2026-11-01T00:00:00.000Z', parentId: 10, fields: { unit_code: `U-${n}`, unit_number: `${n}` } }));
  return undefined;
}

/** The meter inventory as raw rows — numeric ids and numeric references, bare arrays. */
const MASTER_METERS = numbers(5, 7001).map((id) => ({ id, property_id: 10, serial_number: `MM-${id}`, updated_at: '2026-11-01T00:00:00.000Z' }));
const SUB_METERS = [
  { id: 8001, master_meter_id: 7001, property_id: 10, unit_id: 100, serial_number: 'SM-8001', updated_at: '2026-11-01T00:00:00.000Z' },
  { id: 8002, master_meter_id: 7001, property_id: 10, unit_id: null, serial_number: 'SM-8002', updated_at: '2026-11-01T00:00:00.000Z' },
  { id: 8003, master_meter_id: 7002, property_id: 10, unit_id: 101, serial_number: 'SM-8003', updated_at: '2026-11-01T00:00:00.000Z' },
];

function provider(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://provider.local');
  const query = url.searchParams;
  // the key travels in `apikey`; a request without it (or with another) is refused, so authentication is genuinely enforced
  if (req.headers.apikey !== KEY) return json(res, 401, { error: 'invalid apikey' });

  if (url.pathname === PATH) {
    const type = query.get('entityType');
    // the root: connection status and the entity types it supports
    if (type === null) return json(res, 200, { status: 'connected', supportedEntities: ['communities', 'properties', 'units', 'master_meters', 'sub_meters'] });
    const list = masterData(type);
    if (!list) return json(res, 400, { error: 'unknown entityType' });
    const size = Number(query.get('pageSize') ?? 100);
    const start = query.get('cursor') ? Number((query.get('cursor') as string).slice(1)) : 0;
    const next = start + size < list.length ? `c${start + size}` : null;
    return json(res, 200, { records: list.slice(start, start + size), nextCursor: next, hasMore: next !== null });
  }
  if (url.pathname === `${PATH}/master_meters` || url.pathname === `${PATH}/sub_meters`) {
    const rows = url.pathname.endsWith('master_meters') ? MASTER_METERS : SUB_METERS;
    const limit = Number(query.get('limit') ?? 100);
    const offset = Number(query.get('offset') ?? 0);
    return json(res, 200, rows.slice(offset, offset + limit));
  }
  return json(res, 404, { error: 'not found' });
}

const listen = (): Promise<void> =>
  new Promise((resolve) => {
    const { createServer } = jest.requireActual('node:http') as typeof import('node:http');
    server = createServer((req, res) => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
      provider(req, res);
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    server.listen(0, '127.0.0.1', () => {
      mockProvider.port = (server.address() as AddressInfo).port;
      resolve();
    });
  });

const registry = new ProviderProfileRegistry([...BUILT_IN_PROVIDER_PROFILES]);
const GENERIC = registry.latest('generic_rest_api') as ProviderProfile;
const SETTINGS: ConnectorSettings = { apiStyle: 'contract_and_tables' };
const AUTH = { baseUrl: BASE_URL, authType: 'api_key', apiKey: KEY };

describe('the contract-and-tables API style — one address, five entity types, real sockets', () => {
  const adapter = new GenericRestAdapter();
  const contract = new SyncContractService(registry, adapter);

  beforeAll(listen);
  afterAll(async () => {
    sockets.forEach((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(() => {
    seen.length = 0;
    businessCodeIds = false;
    lookup.mockReset();
    lookup.mockResolvedValue([{ address: '93.184.216.34' }]);
  });

  /** Every page of one entity type, the way a sync pages through it. */
  async function readAll(entityType: MappedEntityType, pageSize: number, updatedSince: Date | null = null) {
    const records = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await adapter.fetchPage({ authConfig: AUTH, entityType, pageSize, cursor, updatedSince, profile: GENERIC, settings: SETTINGS });
      records.push(...page.records);
      cursor = page.hasMore ? page.nextCursor : null;
      pages += 1;
    } while (cursor !== null && pages < 10);
    return { records, pages };
  }

  const pathsOf = (): string[] => seen.map((request) => request.url);

  it('reads master data through the contract and the meters as lists — each entity type the way its own kind is asked', async () => {
    const communities = await readAll(MappedEntityType.COMMUNITY, 2);
    const meters = await readAll(MappedEntityType.MASTER_METER, 2);

    expect(communities.records.map((record) => record.externalId)).toEqual(['1', '2', '3', '4', '5']);
    expect(communities.pages).toBe(3);
    expect(meters.records.map((record) => record.externalId)).toEqual(['7001', '7002', '7003', '7004', '7005']);
    expect(meters.pages).toBe(3);

    expect(pathsOf()).toEqual([
      `${PATH}?entityType=communities&pageSize=2`,
      `${PATH}?entityType=communities&pageSize=2&cursor=c2`,
      `${PATH}?entityType=communities&pageSize=2&cursor=c4`,
      // a plain list: exactly the two parameters it documents — no select, no order, no change filter
      `${PATH}/master_meters?limit=2&offset=0`,
      `${PATH}/master_meters?limit=2&offset=2`,
      `${PATH}/master_meters?limit=2&offset=4`,
    ]);
  });

  it('identifies every record of all five entity types by its numeric id and names its parent by the numeric id of the parent', async () => {
    const properties = await readAll(MappedEntityType.PROPERTY, 100);
    const units = await readAll(MappedEntityType.UNIT, 100);
    const masters = await readAll(MappedEntityType.MASTER_METER, 100);
    const subs = await readAll(MappedEntityType.SUB_METER, 100);
    expect(properties.records[0]).toMatchObject({ externalId: '10', parentExternalId: '1' });
    expect(units.records[0]).toMatchObject({ externalId: '100', parentExternalId: '10' });
    // a master meter has no parent: the property its row names is the meter provider's own idea, not read
    expect(masters.records[0]).toMatchObject({ externalId: '7001' });
    expect(masters.records[0].parentExternalId).toBeUndefined();
    expect(subs.records[0]).toMatchObject({ externalId: '8001', parentExternalId: '7001' });
    // a master meter has no parent: the meter provider's property is not read as one
    expect(masters.records[0].parentExternalId).toBeUndefined();
    // a code stays an ordinary field, never the identity
    expect(properties.records[0].fields.propertyCode).toBe('PRP-10');
    expect(subs.records[0].fields.serialNumber).toBe('SM-8001');
  });

  it('does not read a sub meter’s unit or property at all: only its master meter is its parent', async () => {
    const { records } = await readAll(MappedEntityType.SUB_METER, 100);
    expect(records.every((record) => record.parentExternalId !== undefined)).toBe(true);
    expect(records.every((record) => !('unitExternalId' in record) && !('propertyExternalId' in record))).toBe(true);
  });

  it('sends the key in the header the style names — for every request, never in the engine’s own header', async () => {
    await readAll(MappedEntityType.UNIT, 100);
    await readAll(MappedEntityType.SUB_METER, 100);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((request) => request.headers.apikey === KEY && request.headers['x-api-key'] === undefined && request.method === 'GET')).toBe(true);
  });

  it('reads master data incrementally and a meter list in full: a change filter is sent only where the style has one', async () => {
    expect(adapter.incrementalFor(MappedEntityType.COMMUNITY, GENERIC, SETTINGS)).toBe(true);
    expect(adapter.incrementalFor(MappedEntityType.MASTER_METER, GENERIC, SETTINGS)).toBe(false);
    const since = new Date('2026-10-01T00:00:00.000Z');
    await readAll(MappedEntityType.COMMUNITY, 100, since);
    await readAll(MappedEntityType.MASTER_METER, 100, since);
    expect(pathsOf()).toEqual([`${PATH}?entityType=communities&pageSize=100&updatedSince=2026-10-01T00%3A00%3A00.000Z`, `${PATH}/master_meters?limit=100&offset=0`]);
  });

  describe('the connection test, the sync contract validation and a sync are built from the same metadata', () => {
    it('tests the connection at the Base URL itself with the key where the sync will send it, and verifies that authentication is enforced', async () => {
      const style = apiStyleSpec(SETTINGS.apiStyle);
      const defaults = connectionTestDefaults(style, GENERIC);
      const connection = withStyleAuthDefaults({ ...AUTH, ...(defaults.endpoint ? { testEndpoint: defaults.endpoint } : {}) }, SETTINGS);

      const result = await runConnectionTest(connection);

      expect(result).toMatchObject({ reachable: true, code: 'SUCCESS' });
      // the root, GET, no entity type, with the key — then the same address again WITHOUT it (and with a wrong one), which is how enforcement is shown
      expect(new Set(pathsOf())).toEqual(new Set([PATH]));
      expect(seen[0].headers.apikey).toBe(KEY);
      expect(seen.slice(1).length).toBeGreaterThan(0);
      expect(seen.slice(1).every((request) => request.headers.apikey !== KEY)).toBe(true);
    });

    it('validates all five entity types against the addresses a sync reads, and reports what each was asked', async () => {
      const result = await contract.validate({ providerKey: 'generic_rest_api', connection: AUTH, connectorSettings: SETTINGS });

      expect(result).toMatchObject({ valid: true, code: 'VALID' });
      expect(result.entities.map((entity) => [entity.entityType, entity.valid, entity.testedRequest])).toEqual([
        [MappedEntityType.COMMUNITY, true, `GET ${PATH}`],
        [MappedEntityType.PROPERTY, true, `GET ${PATH}`],
        [MappedEntityType.UNIT, true, `GET ${PATH}`],
        [MappedEntityType.MASTER_METER, true, `GET ${PATH}/master_meters`],
        [MappedEntityType.SUB_METER, true, `GET ${PATH}/sub_meters`],
      ]);
      // the key went in the style's header although the validation was given no header name
      expect(seen.every((request) => request.headers.apikey === KEY)).toBe(true);
    });

    it('shows what a meter request that reaches the Base URL IS: a source left on the default pattern asks the meters there, with the entity type as a parameter — which a system serving them below it refuses', async () => {
      // no API style chosen = the Generic REST API pattern: ONE address that takes the entity type as a parameter, for every entity type (the key header is named, as a source without the style must name it)
      const result = await contract.validate({ providerKey: 'generic_rest_api', connection: { ...AUTH, apiKeyHeader: 'apikey' }, entityTypes: [MappedEntityType.COMMUNITY, MappedEntityType.MASTER_METER, MappedEntityType.SUB_METER] });

      expect(pathsOf()).toEqual([`${PATH}?entityType=communities&pageSize=5`, `${PATH}?entityType=master_meters&pageSize=5`, `${PATH}?entityType=sub_meters&pageSize=5`]);
      expect(result.valid).toBe(false);
      expect(result.entities.map((entity) => [entity.entityType, entity.valid])).toEqual([
        [MappedEntityType.COMMUNITY, true],
        [MappedEntityType.MASTER_METER, false],
        [MappedEntityType.SUB_METER, false],
      ]);
      expect(result.entities[1]).toMatchObject({ code: SYNC_CONTRACT_CODE.UNEXPECTED_STATUS, statusCode: 400, testedRequest: `GET ${PATH}` });

      // the same connection with the Custom API Contract asks the lists below the Base URL, and they answer
      seen.length = 0;
      const custom = await contract.validate({ providerKey: 'generic_rest_api', connection: AUTH, connectorSettings: SETTINGS, entityTypes: [MappedEntityType.MASTER_METER, MappedEntityType.SUB_METER] });
      expect(custom.valid).toBe(true);
      expect(pathsOf()).toEqual([`${PATH}/master_meters?limit=5&offset=0`, `${PATH}/sub_meters?limit=5&offset=0`]);
    });

    it('asks a validation and a sync the same question: same address, same parameter names — only the page size differs', async () => {
      await contract.validate({ providerKey: 'generic_rest_api', connection: AUTH, connectorSettings: SETTINGS, entityTypes: [MappedEntityType.UNIT, MappedEntityType.SUB_METER] });
      const validation = pathsOf();
      seen.length = 0;
      await readAll(MappedEntityType.UNIT, 100);
      await readAll(MappedEntityType.SUB_METER, 100);
      const sync = pathsOf();
      expect(validation).toEqual([`${PATH}?entityType=units&pageSize=5`, `${PATH}/sub_meters?limit=5&offset=0`]);
      expect(sync).toEqual([`${PATH}?entityType=units&pageSize=100`, `${PATH}/sub_meters?limit=100&offset=0`]);
    });

    it('does not take a passing root test for proof of the entity endpoints: a missing list is found by the validation, not by the test', async () => {
      const connection = withStyleAuthDefaults({ ...AUTH }, SETTINGS);
      expect(await runConnectionTest(connection)).toMatchObject({ reachable: true });
      // a different style of the same address that asks for tables the system does not serve answers 404 for them — the root is still fine
      const result = await contract.validate({
        providerKey: 'generic_rest_api',
        connection: { ...AUTH, baseUrl: `${BASE_URL}/missing` },
        connectorSettings: SETTINGS,
        entityTypes: [MappedEntityType.MASTER_METER],
      });
      expect(result.valid).toBe(false);
      expect(result.entities[0]).toMatchObject({ code: SYNC_CONTRACT_CODE.ENDPOINT_NOT_FOUND });
      expect(result.entities[0].message).toMatch(/own address was not found/);
    });
  });

  it('lists exactly what the sync sends: the preview of every entity type equals the request the server RECEIVED, paging aside', async () => {
    const listed = contract.preview({ providerKey: 'generic_rest_api', connectorSettings: SETTINGS });
    expect(listed.problem).toBeNull();
    // the words the wizard shows for the current client's contract
    expect(listed.requests.map((request) => request.text)).toEqual([
      'GET {Base URL}?entityType=communities',
      'GET {Base URL}?entityType=properties',
      'GET {Base URL}?entityType=units',
      'GET {Base URL}/master_meters',
      'GET {Base URL}/sub_meters',
    ]);

    const paging = new Set(['pageSize', 'cursor', 'updatedSince', 'limit', 'offset']);
    for (const entity of listed.requests) {
      seen.length = 0;
      await readAll(entity.entityType, 100);
      const received = new URL(seen[0].url, 'http://provider.local');
      expect({ method: seen[0].method, path: received.pathname.slice(PATH.length), query: [...received.searchParams].filter(([name]) => !paging.has(name)).map(([name, value]) => ({ name, value })) }).toEqual({
        method: entity.method,
        path: entity.path,
        query: entity.query,
      });
    }
  });

  describe('numeric identity — never silently assumed', () => {
    it('refuses master data that is identified by business codes, in a validation and in a sync, and names what is wrong', async () => {
      businessCodeIds = true;

      const result = await contract.validate({ providerKey: 'generic_rest_api', connection: AUTH, connectorSettings: SETTINGS });
      const communities = result.entities.find((entity) => entity.entityType === MappedEntityType.COMMUNITY);
      expect(result.valid).toBe(false);
      expect(communities).toMatchObject({ valid: false, code: SYNC_CONTRACT_CODE.INVALID_STRUCTURE });
      expect(communities?.message).toMatch(/not a whole number/);
      expect(communities?.checks.find((item) => item.id === 'record-id-format')).toMatchObject({ ok: false, severity: 'error' });
      // the other entity types of the same address are fine: the report says which ones
      expect(result.entities.filter((entity) => entity.valid).map((entity) => entity.entityType)).toEqual([MappedEntityType.PROPERTY, MappedEntityType.UNIT, MappedEntityType.MASTER_METER, MappedEntityType.SUB_METER]);

      await expect(readAll(MappedEntityType.COMMUNITY, 100)).rejects.toThrow(/not a whole number/);
    });
  });

  describe('authentication', () => {
    it('is refused for every entity type without the key, and the report says so', async () => {
      const result = await contract.validate({ providerKey: 'generic_rest_api', connection: { ...AUTH, apiKey: 'a-key-nobody-issued' }, connectorSettings: SETTINGS });
      expect(result.valid).toBe(false);
      expect(result.entities.map((entity) => entity.code)).toEqual(Array(5).fill(SYNC_CONTRACT_CODE.AUTHENTICATION_FAILED));
      expect(JSON.stringify(result)).not.toContain('a-key-nobody-issued');
    });
  });
});
