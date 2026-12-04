import { GenericRestAdapter } from './generic-rest.adapter';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { IntegrationSourceType } from '../entities/integration-source.entity';
import { BUILT_IN_PROVIDER_PROFILES, ccbContractEntity } from '../provider-profile/built-in-profiles';
import { PROFILE_CONNECTOR, PROFILE_STATUS, ProfileEntityDefinition, ProviderProfile } from '../provider-profile/provider-profile.types';
import { validateProfile } from '../provider-profile/provider-profile.validation';

// The sync adapter's own logic, driven by provider profiles: the request each profile produces, how pages are walked, how answers are read, and the inspect path a contract validation uses. The network
// (safeFetch) and the credential header builder are doubles, exactly as in generic-rest.adapter.spec.ts, which keeps proving the original contract with no profile at all.
jest.mock('../../../common/utils/connection-test.util', () => ({
  safeFetch: jest.fn(),
  buildAuthHeaders: jest.fn(),
}));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { safeFetch, buildAuthHeaders } = require('../../../common/utils/connection-test.util') as { safeFetch: jest.Mock; buildAuthHeaders: jest.Mock };

const answer = (json: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => json });
const notJson = (status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => JSON.parse('<html>') });

const acme = (entities: Partial<Record<MappedEntityType, ProfileEntityDefinition>>): ProviderProfile => ({
  key: 'acme_pms',
  version: 1,
  name: 'Acme PMS',
  description: 'A test profile.',
  sourceType: IntegrationSourceType.PMS,
  connector: PROFILE_CONNECTOR.GENERIC_REST,
  status: PROFILE_STATUS.TEMPLATE,
  listed: true,
  logo: 'pms',
  auth: { methods: ['none', 'api_key', 'bearer', 'basic'], default: 'none' },
  connectionTest: {},
  syncDirections: ['inbound'],
  webhook: true,
  entities,
  defaults: {},
});

const nested: ProfileEntityDefinition = {
  method: 'GET',
  path: '/api/v2/units',
  params: { pageSize: { name: 'per_page' }, updatedSince: { name: 'modified_after', format: 'epoch_seconds' } },
  pagination: { type: 'page', pageParam: { name: 'page' }, hasMorePath: 'meta.has_next' },
  response: { recordsPath: 'data.items', idPath: 'key', updatedAtPath: 'modified', updatedAtFormat: 'epoch_seconds', parentIdPath: 'property.ref', fieldsPath: 'attributes' },
};

const search: ProfileEntityDefinition = {
  method: 'POST',
  path: '/api/v2/search',
  staticBody: { index: 'properties' },
  params: { pageSize: { name: 'size', in: 'body' }, updatedSince: { name: 'since', in: 'body', format: 'epoch_ms' } },
  pagination: { type: 'cursor', cursorParam: { name: 'after', in: 'body' }, nextCursorPath: 'page.next' },
  response: { recordsPath: 'hits', idPath: 'id', fieldsPath: 'source' },
};

const BASE = { baseUrl: 'https://api.example.com/pms' };
const GENERIC = BUILT_IN_PROVIDER_PROFILES.find((profile) => profile.key === 'generic_rest_api') as ProviderProfile;

describe('the profiles these specs run on are legal ones', () => {
  it('passes the registry’s own validation', () => {
    expect(validateProfile(acme({ [MappedEntityType.UNIT]: nested, [MappedEntityType.PROPERTY]: search }))).toEqual([]);
  });
});

describe('GenericRestAdapter — driven by a provider profile', () => {
  let adapter: GenericRestAdapter;

  beforeEach(() => {
    adapter = new GenericRestAdapter();
    safeFetch.mockReset();
    buildAuthHeaders.mockReset();
    buildAuthHeaders.mockReturnValue({});
  });

  describe('the built-in profiles ask exactly what no profile asks', () => {
    it.each(BUILT_IN_PROVIDER_PROFILES.filter((profile) => profile.listed && profile.status !== PROFILE_STATUS.PLANNED).map((profile) => [profile.key, profile] as const))('%s sends the original contract request', async (_key, profile) => {
      buildAuthHeaders.mockReturnValue({ 'X-Test': 'yes' });
      safeFetch.mockResolvedValue(answer({ records: [], nextCursor: null, hasMore: false }));
      const updatedSince = new Date('2024-01-15T10:00:00.000Z');

      for (const entityType of Object.values(MappedEntityType)) {
        await adapter.fetchPage({ authConfig: BASE, entityType, pageSize: 100, cursor: 'c-1', updatedSince });
        await adapter.fetchPage({ authConfig: BASE, entityType, pageSize: 100, cursor: 'c-1', updatedSince, profile });
      }

      const calls = safeFetch.mock.calls;
      expect(calls).toHaveLength(Object.values(MappedEntityType).length * 2);
      for (let i = 0; i < calls.length; i += 2) expect(calls[i + 1]).toEqual(calls[i]);
      expect(calls[0][0]).toBe('https://api.example.com/pms?entityType=communities&pageSize=100&cursor=c-1&updatedSince=2024-01-15T10%3A00%3A00.000Z');
      expect(calls[0][1]).toEqual({ headers: { 'X-Test': 'yes' }, timeoutMs: 20_000 });
    });
  });

  describe('the Table-Based REST API style of a Generic REST source — read-only', () => {
    const REST = { baseUrl: 'https://api.example.com/rest/v1', authType: 'api_key', apiKey: 'k', apiKeyHeader: 'apikey' };
    /** A page fetch for a Generic REST source whose settings say its system is a table API. */
    const fetchTable = (entityType: MappedEntityType, over: { cursor?: string; updatedSince?: Date; pageSize?: number; settings?: Record<string, unknown> } = {}) =>
      adapter.fetchPage({
        authConfig: REST, entityType, pageSize: over.pageSize ?? 100, cursor: over.cursor, updatedSince: over.updatedSince, profile: GENERIC,
        settings: { apiStyle: 'table_based', ...(over.settings ?? {}) } as never,
      });

    it('reads each entity type from its own table, offset-paged, in a stable order, as GET only', async () => {
      safeFetch.mockResolvedValue(answer([]));
      await fetchTable(MappedEntityType.UNIT, { cursor: '200' });

      const [url, init] = safeFetch.mock.calls[0];
      expect(url).toBe('https://api.example.com/rest/v1/units?select=*&order=id.asc&limit=100&offset=200');
      expect(init.method).toBeUndefined(); // a GET: nothing is ever written to the remote system
      expect(init.body).toBeUndefined();
    });

    it('sends the key in `apikey` when the source names no header — keeps one it names — and leaves the CCB contract exactly as it was', async () => {
      safeFetch.mockResolvedValue(answer([]));
      const keyed = { baseUrl: REST.baseUrl, authType: 'api_key', apiKey: 'k' };
      const read = (authConfig: Record<string, unknown>, settings?: Record<string, unknown>) =>
        adapter.fetchPage({ authConfig, entityType: MappedEntityType.UNIT, pageSize: 10, profile: GENERIC, ...(settings ? { settings: settings as never } : {}) });

      await read(keyed, { apiStyle: 'table_based' });
      expect(buildAuthHeaders.mock.calls[0][0]).toMatchObject({ authType: 'api_key', apiKey: 'k', apiKeyHeader: 'apikey' });
      await read({ ...keyed, apiKeyHeader: 'x-gateway-key' }, { apiStyle: 'table_based' });
      expect(buildAuthHeaders.mock.calls[1][0].apiKeyHeader).toBe('x-gateway-key');
      // the CCB contract answers an envelope, not a bare list
      safeFetch.mockResolvedValue(answer({ records: [], nextCursor: null, hasMore: false }));
      await read(keyed);
      expect(buildAuthHeaders.mock.calls[2][0].apiKeyHeader).toBeUndefined();
    });

    it('filters incrementally with the operator in the VALUE: updated_at=gte.<time> (never a bare updated_at=<time>, which means "equal to")', async () => {
      safeFetch.mockResolvedValue(answer([]));
      await fetchTable(MappedEntityType.PROPERTY, { pageSize: 50, updatedSince: new Date('2026-11-20T08:30:00.000Z') });

      const url = new URL(safeFetch.mock.calls[0][0] as string);
      expect(url.pathname).toBe('/rest/v1/properties');
      expect(url.searchParams.get('updated_at')).toBe('gte.2026-11-20T08:30:00.000Z');
      expect(url.searchParams.get('limit')).toBe('50');
      expect(url.searchParams.get('offset')).toBe('0'); // the first page
    });

    it('reads a bare JSON array, with the parent column as the parent id and every column as a field (snake_case also offered as camelCase)', async () => {
      safeFetch.mockResolvedValue(
        answer([
          { id: 7, property_id: 12, updated_at: '2026-11-20T08:30:00+00:00', unit_number: '1204', floor_number: 12, unit_type: 'apartment' },
          { id: 8, property_id: 12, updated_at: null, unit_number: '1205', floor_number: 12, unit_type: 'studio' },
        ]),
      );
      const page = await fetchTable(MappedEntityType.UNIT, { pageSize: 2 });

      expect(page.records.map((r) => [r.externalId, r.parentExternalId, r.externalUpdatedAt?.toISOString()])).toEqual([
        ['7', '12', '2026-11-20T08:30:00.000Z'],
        ['8', '12', undefined],
      ]);
      expect(page.records[0].fields).toMatchObject({ unit_number: '1204', unitNumber: '1204', floorNumber: 12, unitType: 'apartment' });
      expect(page.hasMore).toBe(true); // a full page: ask for the next offset
      expect(page.nextCursor).toBe('2');
    });

    it('stops at a short page and at an empty one', async () => {
      safeFetch.mockResolvedValueOnce(answer([{ id: 1 }]));
      expect(await fetchTable(MappedEntityType.COMMUNITY)).toMatchObject({ hasMore: false, nextCursor: null });
      safeFetch.mockResolvedValueOnce(answer([]));
      expect(await fetchTable(MappedEntityType.COMMUNITY, { cursor: '100' })).toMatchObject({ records: [], hasMore: false });
    });

    it('reports a row it cannot read (no id) instead of dropping it, still reads the rest of the page, and counts the row in the paging', async () => {
      safeFetch.mockResolvedValue(answer([{ id: 1, name: 'A' }, { name: 'no id here' }, { id: 3, name: 'C' }]));
      const page = await fetchTable(MappedEntityType.COMMUNITY, { pageSize: 3 });

      expect(page.records.map((r) => r.externalId)).toEqual(['1', '3']);
      expect(page.invalid).toEqual([{ externalId: null, message: expect.stringContaining('missing a string/number "id"') }]);
      // three rows were SENT: the next offset is 3, and a full page of three is not a short page
      expect(page).toMatchObject({ hasMore: true, nextCursor: '3' });
    });

    it('lets a source rename the table and the id / updated-at / parent columns, and turn the incremental filter off', async () => {
      safeFetch.mockResolvedValue(answer([]));
      const settings = { entities: { units: { table: 'master_units', idField: 'unit_uuid', updatedAtField: 'modified_at', parentIdField: 'building_id', orderBy: 'unit_uuid.asc' } } };
      await fetchTable(MappedEntityType.UNIT, { pageSize: 10, updatedSince: new Date('2026-01-01T00:00:00.000Z'), settings });
      const url = new URL(safeFetch.mock.calls[0][0] as string);
      expect(url.pathname).toBe('/rest/v1/master_units');
      expect(url.searchParams.get('order')).toBe('unit_uuid.asc');
      expect(url.searchParams.get('modified_at')).toBe('gte.2026-01-01T00:00:00.000Z');
      expect(url.searchParams.has('updated_at')).toBe(false);

      safeFetch.mockClear();
      safeFetch.mockResolvedValue(answer([{ unit_uuid: 'u-1', building_id: 'b-1' }]));
      const page = await fetchTable(MappedEntityType.UNIT, { pageSize: 10, settings });
      expect(page.records[0]).toMatchObject({ externalId: 'u-1', parentExternalId: 'b-1' });

      safeFetch.mockClear();
      safeFetch.mockResolvedValue(answer([]));
      await fetchTable(MappedEntityType.UNIT, { pageSize: 10, updatedSince: new Date('2026-01-01T00:00:00.000Z'), settings: { entities: { units: { updatedAtField: '' } } } });
      expect([...new URL(safeFetch.mock.calls[0][0] as string).searchParams.keys()]).toEqual(['select', 'order', 'limit', 'offset']); // no updated_at filter: the entity is read in full
    });

    it('reads a status column and a deleted-at column as the record’s standing at the source', async () => {
      safeFetch.mockResolvedValue(answer([{ id: 1, status: 'Archived' }, { id: 2, status: 'active', deleted_at: '2026-11-01T00:00:00Z' }, { id: 3, status: 'active', deleted_at: null }]));
      const page = await fetchTable(MappedEntityType.COMMUNITY, { pageSize: 10, settings: { entities: { communities: { statusField: 'status', deletedAtField: 'deleted_at' } } } });
      expect(page.records.map((r) => r.sourceState)).toEqual([
        { deleted: false, inactive: true, reason: 'status is "archived"' },
        { deleted: true, inactive: false, reason: 'deleted at the source (2026-11-01T00:00:00Z)' },
        { deleted: false, inactive: false },
      ]);
    });

    it('reads master meters (no parent) and sub meters (parent: the master meter) like any other table, with every column as a field', async () => {
      safeFetch.mockResolvedValue(answer([{ id: 'mm-1', property_id: 'p-1', serial_number: 'SN-1', meter_make: 'Acme' }]));
      const masters = await fetchTable(MappedEntityType.MASTER_METER, { pageSize: 10 });
      expect(new URL(safeFetch.mock.calls[0][0] as string).pathname).toBe('/rest/v1/master_meters');
      expect(masters.records[0]).toMatchObject({ externalId: 'mm-1', fields: { serialNumber: 'SN-1', meterMake: 'Acme' } });
      // a master meter has no parent: the property its row names is the meter provider's own idea and is not read
      expect(masters.records[0].parentExternalId).toBeUndefined();

      safeFetch.mockClear();
      safeFetch.mockResolvedValue(answer([{ id: 's-1', master_meter_id: 'mm-1', serial_number: 'SN-2' }]));
      const subs = await fetchTable(MappedEntityType.SUB_METER, { pageSize: 10 });
      expect(new URL(safeFetch.mock.calls[0][0] as string).pathname).toBe('/rest/v1/sub_meters');
      expect(subs.records[0]).toMatchObject({ externalId: 's-1', parentExternalId: 'mm-1', fields: { serialNumber: 'SN-2' } });
    });

    it('refuses an entity type the style does not supply, and says which ones it does', async () => {
      await expect(fetchTable('readings' as MappedEntityType)).rejects.toMatchObject({ kind: 'config', message: expect.stringContaining('units, master meters and sub meters only, not readings') });
      expect(safeFetch).not.toHaveBeenCalled();
    });

    it('classifies what went wrong: transient (5xx, 429 with Retry-After) is worth retrying, 401 / 404 are not, and the provider’s own explanation is passed on without the key', async () => {
      safeFetch.mockResolvedValue({ ok: false, status: 401, json: async () => ({ code: 'E301', message: 'Token expired', hint: null }), headers: {} });
      await expect(fetchTable(MappedEntityType.UNIT, { pageSize: 10 })).rejects.toMatchObject({ kind: 'unauthorized', retryable: false, status: 401, message: expect.stringContaining('E301: Token expired') });
      safeFetch.mockResolvedValue({ ok: false, status: 429, json: async () => ({}), headers: { 'retry-after': '7' } });
      await expect(fetchTable(MappedEntityType.UNIT, { pageSize: 10 })).rejects.toMatchObject({ kind: 'rate_limited', retryable: true, retryAfterMs: 7000 });
      safeFetch.mockResolvedValue({ ok: false, status: 404, json: async () => ({ code: 'E205', message: "Could not find the table 'units'", hint: "Perhaps you meant the table 'unit'" }), headers: {} });
      await expect(fetchTable(MappedEntityType.UNIT, { pageSize: 10 })).rejects.toMatchObject({ kind: 'not_found', retryable: false });
      safeFetch.mockResolvedValue({ ok: false, status: 503, json: async () => ({}), headers: {} });
      await expect(fetchTable(MappedEntityType.UNIT, { pageSize: 10 })).rejects.toMatchObject({ kind: 'server', retryable: true });
    });

    it('never puts the key, a URL or a header into an error: a network failure that carries them is scrubbed', async () => {
      safeFetch.mockRejectedValue(new Error('connect failed for https://api.example.com/rest/v1/units?apikey=SECRETKEY123456 with Bearer abcdefghijklmnop'));
      const error = await adapter
        .fetchPage({ authConfig: { ...REST, apiKey: 'SECRETKEY123456' }, entityType: MappedEntityType.UNIT, pageSize: 10, profile: GENERIC, settings: { apiStyle: 'table_based' } as never })
        .catch((e: Error) => e);
      expect((error as Error).message).not.toMatch(/SECRETKEY123456|api\.example\.com|abcdefghijklmnop/);
    });

    it('is read exactly the same by a configuration stored under the identifier the style had before it had a neutral one — nothing about an existing source changes', async () => {
      const urls: string[] = [];
      for (const apiStyle of ['table_based', 'postgrest']) {
        safeFetch.mockClear();
        safeFetch.mockResolvedValue(answer([]));
        await fetchTable(MappedEntityType.UNIT, { cursor: '200', updatedSince: new Date('2026-11-20T08:30:00.000Z'), settings: { apiStyle } });
        urls.push(safeFetch.mock.calls[0][0] as string);
      }
      expect(urls[1]).toBe(urls[0]);
      expect(urls[0]).toBe('https://api.example.com/rest/v1/units?select=*&order=id.asc&limit=100&offset=200&updated_at=gte.2026-11-20T08%3A30%3A00.000Z');
    });

    it('an ordinary Generic REST source is untouched by all of this: with no API style it still sends the CCB contract request', async () => {
      safeFetch.mockResolvedValue(answer({ records: [], nextCursor: null, hasMore: false }));
      await adapter.fetchPage({ authConfig: REST, entityType: MappedEntityType.UNIT, pageSize: 100, profile: GENERIC, settings: { pageSize: 100 } as never });
      expect(safeFetch.mock.calls[0][0]).toBe('https://api.example.com/rest/v1?entityType=units&pageSize=100');
    });
  });

  describe('a profile’s own endpoints', () => {
    it('asks each entity type at its own path, below the Base URL', async () => {
      safeFetch.mockResolvedValue(answer({ data: { items: [] }, meta: { has_next: false } }));
      const profile = acme({ [MappedEntityType.UNIT]: nested, [MappedEntityType.COMMUNITY]: { ...nested, path: '/api/v2/communities' } });

      await adapter.fetchPage({ authConfig: BASE, entityType: MappedEntityType.UNIT, pageSize: 50, profile });
      await adapter.fetchPage({ authConfig: BASE, entityType: MappedEntityType.COMMUNITY, pageSize: 50, profile });

      expect(safeFetch.mock.calls[0][0]).toBe('https://api.example.com/pms/api/v2/units?per_page=50&page=1');
      expect(safeFetch.mock.calls[1][0]).toBe('https://api.example.com/pms/api/v2/communities?per_page=50&page=1');
    });

    it('sends a POST with its JSON body, and the content type, to the safe fetch', async () => {
      buildAuthHeaders.mockReturnValue({ Authorization: 'Bearer tok' });
      safeFetch.mockResolvedValue(answer({ hits: [], page: { next: null } }));
      const profile = acme({ [MappedEntityType.PROPERTY]: search });

      await adapter.fetchPage({ authConfig: BASE, entityType: MappedEntityType.PROPERTY, pageSize: 20, cursor: 'tok-9', updatedSince: new Date('2026-11-28T08:30:00.000Z'), profile });

      const [url, init] = safeFetch.mock.calls[0];
      expect(url).toBe('https://api.example.com/pms/api/v2/search');
      expect(init.method).toBe('POST');
      expect(init.headers).toEqual({ Authorization: 'Bearer tok', 'Content-Type': 'application/json' });
      expect(JSON.parse(init.body)).toEqual({ index: 'properties', size: 20, after: 'tok-9', since: Date.parse('2026-11-28T08:30:00.000Z') });
    });

    it('does not ask a provider for an entity its profile does not supply', async () => {
      const profile = acme({ [MappedEntityType.UNIT]: nested });
      await expect(adapter.fetchPage({ authConfig: BASE, entityType: MappedEntityType.SUB_METER, pageSize: 10, profile })).rejects.toThrow('The provider profile "Acme PMS" does not supply sub_meters.');
      expect(safeFetch).not.toHaveBeenCalled();
    });

    it('does not guess at a saved paging position that does not fit the provider', async () => {
      const profile = acme({ [MappedEntityType.UNIT]: nested });
      await expect(adapter.fetchPage({ authConfig: BASE, entityType: MappedEntityType.UNIT, pageSize: 10, cursor: 'opaque-from-another-provider', profile })).rejects.toThrow(
        "The saved paging position does not fit this provider's paging.",
      );
      expect(safeFetch).not.toHaveBeenCalled();
    });

    it('still reports an unsuccessful status with the entity type, never the provider’s answer', async () => {
      safeFetch.mockResolvedValue({ ...answer({ error: 'SECRET-PROVIDER-TEXT' }, 503) });
      const profile = acme({ [MappedEntityType.UNIT]: nested });
      const failure = await adapter.fetchPage({ authConfig: BASE, entityType: MappedEntityType.UNIT, pageSize: 10, profile }).then(
        () => undefined,
        (error: Error) => error,
      );
      expect(failure?.message).toBe('The external system responded with HTTP 503 while fetching units.');
      expect(failure?.message).not.toContain('SECRET');
    });
  });

  describe('reading an answer', () => {
    it('reads nested records, ids, epoch change times and parents, with the fields where the profile says', async () => {
      safeFetch.mockResolvedValue(
        answer({ data: { items: [{ key: 11, modified: 1795941000, property: { ref: 'prop-3' }, attributes: { unitNumber: 'U-11' } }] }, meta: { has_next: true } }),
      );
      const profile = acme({ [MappedEntityType.UNIT]: nested });

      const page = await adapter.fetchPage({ authConfig: BASE, entityType: MappedEntityType.UNIT, pageSize: 1, profile });

      expect(page.records).toEqual([
        {
          externalId: '11',
          externalUpdatedAt: new Date(1795941000 * 1000),
          fields: { unitNumber: 'U-11' },
          // the record as the provider sent it, whole — its own key, change time and parent reference beside the nested attributes
          sourceRecord: { key: 11, modified: 1795941000, property: { ref: 'prop-3' }, attributes: { unitNumber: 'U-11' } },
          parentExternalId: 'prop-3',
        },
      ]);
      expect(page.hasMore).toBe(true);
      expect(page.nextCursor).toBe('2');
    });

    it('says where it looked when a record has no id or no fields', async () => {
      const profile = acme({ [MappedEntityType.UNIT]: nested });
      safeFetch.mockResolvedValueOnce(answer({ data: { items: [{ attributes: {} }] } }));
      await expect(adapter.fetchPage({ authConfig: BASE, entityType: MappedEntityType.UNIT, pageSize: 1, profile })).rejects.toThrow('units record at index 0 is missing a string/number "key".');
      safeFetch.mockResolvedValueOnce(answer({ data: { items: [{ key: 'k' }] } }));
      await expect(adapter.fetchPage({ authConfig: BASE, entityType: MappedEntityType.UNIT, pageSize: 1, profile })).rejects.toThrow('units record at index 0 ("k") is missing a "attributes" object.');
    });

    it('says where the list should have been when the answer has none', async () => {
      safeFetch.mockResolvedValue(answer({ records: [] }));
      const profile = acme({ [MappedEntityType.UNIT]: nested });
      await expect(adapter.fetchPage({ authConfig: BASE, entityType: MappedEntityType.UNIT, pageSize: 1, profile })).rejects.toThrow('Unexpected response shape — expected the list of records at "data.items".');
    });
  });

  describe('walking a provider’s pages, as the orchestrator does', () => {
    /** Follows `nextCursor` while `hasMore`, like the orchestrator's loop; stops (and fails) if a provider would keep it asking for ever. */
    async function walk(profile: ProviderProfile, entityType: MappedEntityType, pageSize: number) {
      const pages: Array<{ ids: string[]; cursorAsked: string | null }> = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 25; guard++) {
        const page = await adapter.fetchPage({ authConfig: BASE, entityType, pageSize, cursor, profile });
        pages.push({ ids: page.records.map((record) => record.externalId), cursorAsked: cursor });
        if (!page.hasMore) return pages;
        cursor = page.nextCursor;
      }
      throw new Error('never ended');
    }

    it('page numbers: 1, 2, 3 — the page the provider says is the last is the last', async () => {
      const profile = acme({ [MappedEntityType.UNIT]: nested });
      const item = (key: number) => ({ key, attributes: {} });
      safeFetch
        .mockResolvedValueOnce(answer({ data: { items: [item(1), item(2)] }, meta: { has_next: true } }))
        .mockResolvedValueOnce(answer({ data: { items: [item(3), item(4)] }, meta: { has_next: true } }))
        .mockResolvedValueOnce(answer({ data: { items: [item(5)] }, meta: { has_next: false } }));

      const pages = await walk(profile, MappedEntityType.UNIT, 2);

      expect(pages.map((page) => page.ids)).toEqual([['1', '2'], ['3', '4'], ['5']]);
      expect(safeFetch.mock.calls.map(([url]) => new URL(url as string).searchParams.get('page'))).toEqual(['1', '2', '3']);
    });

    it('offsets: 0, 3, 6 — and a short page ends the list when the provider gives no other sign', async () => {
      const profile = acme({
        [MappedEntityType.UNIT]: { method: 'GET', path: '/units', params: { pageSize: { name: 'limit' } }, pagination: { type: 'offset', offsetParam: { name: 'offset' } }, response: { recordsPath: 'results', idPath: 'id', fieldsPath: '' } },
      });
      safeFetch
        .mockResolvedValueOnce(answer({ results: [{ id: 1 }, { id: 2 }, { id: 3 }] }))
        .mockResolvedValueOnce(answer({ results: [{ id: 4 }, { id: 5 }, { id: 6 }] }))
        .mockResolvedValueOnce(answer({ results: [{ id: 7 }] }));

      const pages = await walk(profile, MappedEntityType.UNIT, 3);

      expect(pages.map((page) => page.ids)).toEqual([['1', '2', '3'], ['4', '5', '6'], ['7']]);
      expect(safeFetch.mock.calls.map(([url]) => new URL(url as string).searchParams.get('offset'))).toEqual(['0', '3', '6']);
    });

    it('a provider that never says the list is over still ends on an empty page', async () => {
      const profile = acme({
        [MappedEntityType.UNIT]: { method: 'GET', path: '/units', params: { pageSize: { name: 'limit' } }, pagination: { type: 'page', pageParam: { name: 'page' } }, response: { recordsPath: '', idPath: 'id', fieldsPath: '' } },
      });
      safeFetch
        .mockResolvedValueOnce(answer([{ id: 1 }, { id: 2 }]))
        .mockResolvedValueOnce(answer([{ id: 3 }, { id: 4 }]))
        .mockResolvedValueOnce(answer([]));

      const pages = await walk(profile, MappedEntityType.UNIT, 2);

      expect(pages.map((page) => page.ids)).toEqual([['1', '2'], ['3', '4'], []]);
    });

    it('cursors: each page is asked for with the cursor the previous one named', async () => {
      const profile = acme({ [MappedEntityType.PROPERTY]: search });
      safeFetch
        .mockResolvedValueOnce(answer({ hits: [{ id: 'a', source: {} }], page: { next: 'c-1' } }))
        .mockResolvedValueOnce(answer({ hits: [{ id: 'b', source: {} }], page: { next: 'c-2' } }))
        .mockResolvedValueOnce(answer({ hits: [{ id: 'c', source: {} }], page: { next: null } }));

      const pages = await walk(profile, MappedEntityType.PROPERTY, 1);

      expect(pages.map((page) => page.ids)).toEqual([['a'], ['b'], ['c']]);
      expect(safeFetch.mock.calls.map(([, init]) => JSON.parse(init.body).after)).toEqual([undefined, 'c-1', 'c-2']);
    });

    it('an unpaged provider is asked once', async () => {
      const profile = acme({ [MappedEntityType.UNIT]: { method: 'GET', path: '/all-units', params: {}, pagination: { type: 'none' }, response: { recordsPath: 'units', idPath: 'id', fieldsPath: 'f' } } });
      safeFetch.mockResolvedValue(answer({ units: [{ id: 1, f: {} }, { id: 2, f: {} }] }));

      const pages = await walk(profile, MappedEntityType.UNIT, 100);

      expect(pages).toHaveLength(1);
      expect(safeFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('which entities can be fetched incrementally', () => {
    it('all of them, with no profile (the original contract has updatedSince)', () => {
      for (const entityType of Object.values(MappedEntityType)) expect(adapter.incrementalFor(entityType)).toBe(true);
    });

    it('those whose profile gives an updatedSince, and no others', () => {
      const profile = acme({
        [MappedEntityType.UNIT]: nested,
        [MappedEntityType.COMMUNITY]: { ...nested, params: { pageSize: { name: 'per_page' } } },
      });
      expect(adapter.incrementalFor(MappedEntityType.UNIT, profile)).toBe(true);
      expect(adapter.incrementalFor(MappedEntityType.COMMUNITY, profile)).toBe(false);
      expect(adapter.incrementalFor(MappedEntityType.SUB_METER, profile)).toBe(false);
      expect(adapter.incrementalFor(MappedEntityType.UNIT, GENERIC)).toBe(true);
    });
  });

  describe('normalizeWebhookPayload with a profile', () => {
    it('reads the payload with the entity’s selectors', () => {
      const profile = acme({ [MappedEntityType.UNIT]: nested });
      const record = adapter.normalizeWebhookPayload(MappedEntityType.UNIT, { key: 'k-1', modified: 1795941000, property: { ref: 'p' }, attributes: { unitNumber: 'U-1' } }, profile);
      expect(record).toEqual({
        externalId: 'k-1',
        externalUpdatedAt: new Date(1795941000 * 1000),
        fields: { unitNumber: 'U-1' },
        sourceRecord: { key: 'k-1', modified: 1795941000, property: { ref: 'p' }, attributes: { unitNumber: 'U-1' } },
        parentExternalId: 'p',
      });
    });

    it('refuses an entity the profile does not supply, and a payload the selectors cannot read', () => {
      const profile = acme({ [MappedEntityType.UNIT]: nested });
      expect(() => adapter.normalizeWebhookPayload(MappedEntityType.COMMUNITY, { id: 'x', fields: {} }, profile)).toThrow('does not supply communities');
      expect(() => adapter.normalizeWebhookPayload(MappedEntityType.UNIT, { id: 'x', fields: {} }, profile)).toThrow('missing a string/number "key"');
    });

    it('with no profile it still reads the original contract', () => {
      expect(adapter.normalizeWebhookPayload(MappedEntityType.UNIT, { id: 1, fields: { a: 1 } })).toMatchObject({ externalId: '1', fields: { a: 1 } });
    });
  });

  describe('inspectPage — the same request, read without stopping at the first problem', () => {
    it('asks exactly what fetchPage asks', async () => {
      buildAuthHeaders.mockReturnValue({ 'X-API-Key': 'k' });
      safeFetch.mockResolvedValue(answer({ hits: [], page: { next: null } }));
      const profile = acme({ [MappedEntityType.PROPERTY]: search });
      const params = { authConfig: BASE, entityType: MappedEntityType.PROPERTY, pageSize: 5, cursor: null, profile };

      await adapter.fetchPage(params);
      await adapter.inspectPage(params);

      expect(safeFetch.mock.calls[1]).toEqual(safeFetch.mock.calls[0]);
      const original = [{ authConfig: BASE, entityType: MappedEntityType.UNIT, pageSize: 5 }];
      safeFetch.mockReset();
      safeFetch.mockResolvedValue(answer({ records: [], nextCursor: null, hasMore: false }));
      await adapter.fetchPage(original[0]);
      await adapter.inspectPage(original[0]);
      expect(safeFetch.mock.calls[1]).toEqual(safeFetch.mock.calls[0]);
    });

    it('reports a good page: the checks, the size, the paging and the field NAMES', async () => {
      safeFetch.mockResolvedValue(answer({ records: [{ id: 'a', updatedAt: '2024-03-01T00:00:00Z', fields: { name: 'SECRET-1', code: 'SECRET-2' } }], nextCursor: 'tok', hasMore: true }));

      const report = await adapter.inspectPage({ authConfig: BASE, entityType: MappedEntityType.COMMUNITY, pageSize: 5 });

      expect(report).toMatchObject({ request: 'GET /pms', status: 200, json: true, recordCount: 1, hasMore: true, sampleFieldNames: ['name', 'code'] });
      expect(report.checks.map((check) => check.id)).toEqual(['status', 'json', 'records-list', 'record-object', 'record-id', 'record-fields', 'updated-at', 'paging']);
      expect(report.checks.every((check) => check.ok)).toBe(true);
      expect(report.latencyMs).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(report)).not.toContain('SECRET');
    });

    it('hands a network error back — never throws it — with the request in words', async () => {
      const refused = Object.assign(new Error('connect ECONNREFUSED 10.0.0.9:443 with key SECRET-KEY'), { code: 'ECONNREFUSED' });
      safeFetch.mockRejectedValue(refused);

      const report = await adapter.inspectPage({ authConfig: { baseUrl: 'https://api.example.com/pms?apikey=SECRET-IN-QUERY' }, entityType: MappedEntityType.UNIT, pageSize: 5 });

      expect(report.networkError).toBe(refused);
      expect(report.request).toBe('GET /pms');
      expect(report.checks).toEqual([]);
      expect(report.status).toBeUndefined();
    });

    it('reports an unsuccessful status without reading the answer', async () => {
      const json = jest.fn();
      safeFetch.mockResolvedValue({ ok: false, status: 401, json });

      const report = await adapter.inspectPage({ authConfig: BASE, entityType: MappedEntityType.UNIT, pageSize: 5 });

      expect(report.status).toBe(401);
      expect(report.checks).toEqual([{ id: 'status', severity: 'error', ok: false, message: 'The endpoint answered HTTP 401, which is not a success status.' }]);
      expect(json).not.toHaveBeenCalled();
    });

    it('reports an answer that is not JSON', async () => {
      safeFetch.mockResolvedValue(notJson());

      const report = await adapter.inspectPage({ authConfig: BASE, entityType: MappedEntityType.UNIT, pageSize: 5 });

      expect(report.json).toBe(false);
      expect(report.checks.map((check) => [check.id, check.ok])).toEqual([['status', true], ['json', false]]);
    });

    it('reports a structure it cannot read as failed checks, not as an exception', async () => {
      safeFetch.mockResolvedValue(answer({ nothing: 'here' }));
      const report = await adapter.inspectPage({ authConfig: BASE, entityType: MappedEntityType.UNIT, pageSize: 5 });
      expect(report.checks.map((check) => [check.id, check.ok])).toEqual([['status', true], ['json', true], ['records-list', false]]);
      expect(report.recordCount).toBeUndefined();

      safeFetch.mockResolvedValue({ ok: true, status: 200, json: async () => undefined });
      await expect(adapter.inspectPage({ authConfig: BASE, entityType: MappedEntityType.UNIT, pageSize: 5 })).resolves.toMatchObject({ json: true });
    });

    it('reports what stops a request being built as a configuration error, and sends nothing', async () => {
      const noBase = await adapter.inspectPage({ authConfig: {}, entityType: MappedEntityType.UNIT, pageSize: 5 });
      expect(noBase.configError).toBe('This source has no base URL configured — set one in its connection settings.');
      const unsupplied = await adapter.inspectPage({ authConfig: BASE, entityType: MappedEntityType.UNIT, pageSize: 5, profile: acme({ [MappedEntityType.COMMUNITY]: nested }) });
      expect(unsupplied.configError).toBe('The provider profile "Acme PMS" does not supply units.');
      const garbled = await adapter.inspectPage({ authConfig: { baseUrl: 'not a url' }, entityType: MappedEntityType.UNIT, pageSize: 5 });
      expect(garbled.configError).toBeTruthy();
      expect(safeFetch).not.toHaveBeenCalled();
    });

    it('checks the CCB fields a new record needs under the mapping it is given', async () => {
      safeFetch.mockResolvedValue(answer({ records: [{ id: 'a', fields: { nm: 'x', cd: 'y' } }], nextCursor: null, hasMore: false }));

      const covered = await adapter.inspectPage({ authConfig: BASE, entityType: MappedEntityType.COMMUNITY, pageSize: 5 }, { mapping: { nm: 'name', cd: 'code' }, requiredFields: ['name', 'code'] });
      expect(covered.checks.find((check) => check.id === 'required-fields')).toMatchObject({ ok: true });
      const uncovered = await adapter.inspectPage({ authConfig: BASE, entityType: MappedEntityType.COMMUNITY, pageSize: 5 }, { mapping: { nm: 'name' }, requiredFields: ['name', 'code'] });
      expect(uncovered.checks.find((check) => check.id === 'required-fields')).toMatchObject({ ok: false, severity: 'warning' });
    });
  });
});
