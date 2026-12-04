import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { BUILT_IN_PROVIDER_PROFILES, ccbContractEntity } from '../provider-profile/built-in-profiles';
import { ProfileEntityDefinition, ProviderProfile } from '../provider-profile/provider-profile.types';
import { buildPageRequest, definitionFor, fetchInit, formatTime, PageRequestInput } from './profile-request';

const input = (patch: Partial<PageRequestInput> = {}): PageRequestInput => ({
  baseUrl: 'https://api.example.com/sync',
  authHeaders: {},
  entityType: MappedEntityType.UNIT,
  definition: ccbContractEntity(),
  pageSize: 25,
  ...patch,
});

/** An entity definition that departs from the CCB contract only where a test says so. */
const definition = (patch: Partial<ProfileEntityDefinition> = {}): ProfileEntityDefinition => ({ ...ccbContractEntity(), ...patch });

const EPOCH_MS = Date.parse('2026-11-28T08:30:00.000Z');
const EPOCH_S = EPOCH_MS / 1000;

const queryOf = (url: string): Array<[string, string]> => [...new URL(url).searchParams.entries()];

describe('definitionFor — which entity definition a request is built from', () => {
  it('is the original CCB contract when there is no profile', () => {
    expect(definitionFor(MappedEntityType.COMMUNITY)).toEqual(ccbContractEntity());
  });

  it("is the profile's own definition of the entity", () => {
    const generic = BUILT_IN_PROVIDER_PROFILES.find((profile) => profile.key === 'generic_rest_api') as ProviderProfile;
    expect(definitionFor(MappedEntityType.UNIT, generic)).toBe(generic.entities[MappedEntityType.UNIT]);
  });

  it('refuses an entity the profile does not supply — it cannot be asked for', () => {
    const planned = BUILT_IN_PROVIDER_PROFILES.find((profile) => profile.key === 'sap_erp') as ProviderProfile;
    expect(() => definitionFor(MappedEntityType.UNIT, planned)).toThrow('The provider profile "SAP" does not supply units.');
  });
});

describe('buildPageRequest — the original CCB contract, byte for byte', () => {
  it('sends entityType, pageSize, cursor and updatedSince as query parameters, in that order', () => {
    const request = buildPageRequest(input({ cursor: 'abc123', updatedSince: new Date('2024-01-15T10:00:00.000Z') }));

    expect(request.method).toBe('GET');
    expect(request.url).toBe('https://api.example.com/sync?entityType=units&pageSize=25&cursor=abc123&updatedSince=2024-01-15T10%3A00%3A00.000Z');
    expect(request.body).toBeUndefined();
    expect(request).not.toHaveProperty('body');
  });

  it('leaves out the cursor and updatedSince when there are none — an empty cursor is none', () => {
    expect(buildPageRequest(input()).url).toBe('https://api.example.com/sync?entityType=units&pageSize=25');
    expect(buildPageRequest(input({ cursor: '', updatedSince: null })).url).toBe('https://api.example.com/sync?entityType=units&pageSize=25');
    expect(buildPageRequest(input({ cursor: null })).url).toBe('https://api.example.com/sync?entityType=units&pageSize=25');
  });

  it('calls the Base URL itself — its path, its trailing slash, its query string — when the definition has no path', () => {
    expect(buildPageRequest(input({ baseUrl: 'https://api.example.com/' })).url).toBe('https://api.example.com/?entityType=units&pageSize=25');
    expect(buildPageRequest(input({ baseUrl: 'https://api.example.com' })).url).toBe('https://api.example.com/?entityType=units&pageSize=25');
    expect(buildPageRequest(input({ baseUrl: 'https://api.example.com/v1/records/' })).url).toBe('https://api.example.com/v1/records/?entityType=units&pageSize=25');
  });

  it("keeps a query string the Base URL carries, in front of ours, and lets ours replace a parameter of the same name", () => {
    expect(buildPageRequest(input({ baseUrl: 'https://api.example.com/rest/v1?select=id&apikey=k' })).url).toBe('https://api.example.com/rest/v1?select=id&apikey=k&entityType=units&pageSize=25');
    expect(buildPageRequest(input({ baseUrl: 'https://api.example.com/x?entityType=old&keep=1' })).url).toBe('https://api.example.com/x?entityType=units&keep=1&pageSize=25');
  });

  it('carries the authentication headers it is given, as they are, and does not touch them', () => {
    const authHeaders = { 'X-API-Key': 'secret-1' };
    const request = buildPageRequest(input({ authHeaders }));
    expect(request.headers).toEqual({ 'X-API-Key': 'secret-1' });
    expect(request.headers).not.toBe(authHeaders);
    expect(authHeaders).toEqual({ 'X-API-Key': 'secret-1' });
  });

  it('describes the request by method and PATH only — never the host, never a query string', () => {
    const request = buildPageRequest(input({ baseUrl: 'https://secret-host.example.com/sync?apikey=SECRET', cursor: 'SECRET-CURSOR' }));
    expect(request.label).toBe('GET /sync');
    expect(request.label).not.toMatch(/SECRET|secret-host/);
  });

  it('refuses a Base URL that is not a URL at all', () => {
    expect(() => buildPageRequest(input({ baseUrl: 'not a url' }))).toThrow();
  });

  it('asks for every entity type by its own name', () => {
    for (const type of Object.values(MappedEntityType)) {
      expect(queryOf(buildPageRequest(input({ entityType: type })).url)[0]).toEqual(['entityType', type]);
    }
  });
});

describe('buildPageRequest — a profile that departs from the contract', () => {
  it("joins the entity's path BELOW the Base URL's own path", () => {
    const communities = definition({ path: '/communities' });
    expect(buildPageRequest(input({ baseUrl: 'https://api.example.com', definition: communities })).url).toBe('https://api.example.com/communities?entityType=units&pageSize=25');
    expect(buildPageRequest(input({ baseUrl: 'https://api.example.com/v2', definition: communities })).url).toBe('https://api.example.com/v2/communities?entityType=units&pageSize=25');
    expect(buildPageRequest(input({ baseUrl: 'https://api.example.com/v2/', definition: communities })).url).toBe('https://api.example.com/v2/communities?entityType=units&pageSize=25');
    expect(buildPageRequest(input({ baseUrl: 'https://api.example.com/v2', definition: definition({ path: '/a/b/c' }) })).label).toBe('GET /v2/a/b/c');
  });

  it("keeps the Base URL's query string in front when a path is joined", () => {
    expect(buildPageRequest(input({ baseUrl: 'https://api.example.com/v2?tenant=acme', definition: definition({ path: '/units' }) })).url).toBe(
      'https://api.example.com/v2/units?tenant=acme&entityType=units&pageSize=25',
    );
  });

  it('can never leave the Base URL: a path that climbs out, names another host, or carries a fragment is refused', () => {
    for (const path of ['/../admin', '//evil.example.com/x', 'https://evil.example.com/x', '/a#frag', '/a\\b']) {
      expect(() => buildPageRequest(input({ definition: definition({ path }) }))).toThrow(/path for this entity is not usable/);
    }
  });

  it('sends the constant query parameters first', () => {
    const request = buildPageRequest(input({ definition: definition({ staticQuery: { format: 'json', version: '2' } }) }));
    expect(queryOf(request.url)).toEqual([
      ['format', 'json'],
      ['version', '2'],
      ['entityType', 'units'],
      ['pageSize', '25'],
    ]);
  });

  it("uses the provider's own names for the parameters, and leaves out the ones it has no use for", () => {
    const request = buildPageRequest(
      input({
        definition: definition({
          params: { entityType: { name: 'type' }, pageSize: { name: 'limit' }, updatedSince: { name: 'since' } },
          pagination: { type: 'cursor', cursorParam: { name: 'after' }, nextCursorPath: 'next' },
        }),
        cursor: 'tok',
        updatedSince: new Date('2024-01-15T10:00:00.000Z'),
      }),
    );
    expect(queryOf(request.url)).toEqual([
      ['type', 'units'],
      ['limit', '25'],
      ['after', 'tok'],
      ['since', '2024-01-15T10:00:00.000Z'],
    ]);

    const bare = buildPageRequest(input({ definition: definition({ params: {}, pagination: { type: 'none' } }), cursor: 'ignored', updatedSince: new Date() }));
    expect(bare.url).toBe('https://api.example.com/sync');
  });

  it('writes updatedSince the way the provider reads it: ISO 8601, Unix seconds or Unix milliseconds', () => {
    const when = new Date('2026-11-28T08:30:00.000Z');
    const since = (format?: 'iso' | 'epoch_seconds' | 'epoch_ms') => buildPageRequest(input({ definition: definition({ params: { updatedSince: { name: 'since', format } } }), updatedSince: when }));
    expect(queryOf(since().url)).toContainEqual(['since', '2026-11-28T08:30:00.000Z']);
    expect(queryOf(since('iso').url)).toContainEqual(['since', '2026-11-28T08:30:00.000Z']);
    expect(queryOf(since('epoch_seconds').url)).toContainEqual(['since', String(EPOCH_S)]);
    expect(queryOf(since('epoch_ms').url)).toContainEqual(['since', String(EPOCH_MS)]);
    expect(formatTime(when)).toBe('2026-11-28T08:30:00.000Z');
    expect(formatTime(when, 'epoch_seconds')).toBe(EPOCH_S);
    expect(formatTime(when, 'epoch_ms')).toBe(EPOCH_MS);
  });
});

describe('buildPageRequest — POST', () => {
  const post = (patch: Partial<ProfileEntityDefinition> = {}): ProfileEntityDefinition =>
    definition({
      method: 'POST',
      path: '/search',
      params: { entityType: { name: 'kind', in: 'body' }, pageSize: { name: 'size', in: 'body' }, updatedSince: { name: 'changedSince', in: 'body', format: 'epoch_seconds' } },
      pagination: { type: 'cursor', cursorParam: { name: 'after', in: 'body' }, nextCursorPath: 'next' },
      ...patch,
    });

  it('sends a JSON body of the body parameters, constant fields first, with a JSON content type', () => {
    const request = buildPageRequest(
      input({ definition: post({ staticBody: { include: ['fields'] } }), cursor: 'tok', updatedSince: new Date('2026-11-28T08:30:00.000Z') }),
    );

    expect(request.method).toBe('POST');
    expect(request.url).toBe('https://api.example.com/sync/search');
    expect(request.headers['Content-Type']).toBe('application/json');
    expect(request.body).toBe(`{"include":["fields"],"kind":"units","size":25,"after":"tok","changedSince":${EPOCH_S}}`);
    expect(JSON.parse(request.body as string)).toEqual({ include: ['fields'], kind: 'units', size: 25, after: 'tok', changedSince: EPOCH_S });
  });

  it('keeps the content type the connection already names (whatever its case) and adds nothing else', () => {
    const request = buildPageRequest(input({ definition: post(), authHeaders: { 'content-type': 'application/vnd.api+json', Authorization: 'Bearer t' } }));
    expect(request.headers).toEqual({ 'content-type': 'application/vnd.api+json', Authorization: 'Bearer t' });
  });

  it('can mix places: some parameters in the query, some in the body', () => {
    const request = buildPageRequest(input({ definition: post({ params: { entityType: { name: 'kind' }, pageSize: { name: 'size', in: 'body' } } }) }));
    expect(queryOf(request.url)).toEqual([['kind', 'units']]);
    expect(request.body).toBe('{"size":25}');
  });

  it('sends no body and no content type when there is nothing for one', () => {
    const request = buildPageRequest(input({ definition: post({ params: { entityType: { name: 'kind' }, pageSize: { name: 'size' } }, pagination: { type: 'none' } }) }));
    expect(request.method).toBe('POST');
    expect(request).not.toHaveProperty('body');
    expect(request.headers).toEqual({});
  });

  it('describes a POST by method and path', () => {
    expect(buildPageRequest(input({ definition: post() })).label).toBe('POST /sync/search');
  });
});

describe('buildPageRequest — paging by page number and by offset', () => {
  const byPage = (patch: Record<string, unknown> = {}): ProfileEntityDefinition => definition({ pagination: { type: 'page', pageParam: { name: 'page' }, ...patch } as ProfileEntityDefinition['pagination'] });
  const byOffset = (): ProfileEntityDefinition => definition({ pagination: { type: 'offset', offsetParam: { name: 'offset' } } });

  it('asks for the first page when there is no position, and for the page a cursor stands for after that', () => {
    expect(queryOf(buildPageRequest(input({ definition: byPage() })).url)).toContainEqual(['page', '1']);
    expect(queryOf(buildPageRequest(input({ definition: byPage(), cursor: '3' })).url)).toContainEqual(['page', '3']);
    expect(queryOf(buildPageRequest(input({ definition: byPage({ firstPage: 0 }) })).url)).toContainEqual(['page', '0']);
    expect(queryOf(buildPageRequest(input({ definition: byPage({ firstPage: 0 }), cursor: '2' })).url)).toContainEqual(['page', '2']);
  });

  it('asks from offset 0 first, and from the offset a cursor stands for after that', () => {
    expect(queryOf(buildPageRequest(input({ definition: byOffset() })).url)).toContainEqual(['offset', '0']);
    expect(queryOf(buildPageRequest(input({ definition: byOffset(), cursor: '200' })).url)).toContainEqual(['offset', '200']);
  });

  it('sends the position after the page size and before updatedSince', () => {
    const request = buildPageRequest(input({ definition: byPage(), cursor: '2', updatedSince: new Date('2024-01-15T10:00:00.000Z') }));
    expect(queryOf(request.url).map(([name]) => name)).toEqual(['entityType', 'pageSize', 'page', 'updatedSince']);
  });

  it('sends the position as a number in a body', () => {
    const request = buildPageRequest(
      input({ definition: definition({ method: 'POST', params: { pageSize: { name: 'size', in: 'body' } }, pagination: { type: 'page', pageParam: { name: 'pageNo', in: 'body' } } }), cursor: '4' }),
    );
    expect(JSON.parse(request.body as string)).toEqual({ size: 25, pageNo: 4 });
  });

  it("refuses a saved position that does not fit this provider's paging, rather than guessing one", () => {
    for (const cursor of ['abc', '-1', '1.5', '1e3', '12345678901', ' 2']) {
      expect(() => buildPageRequest(input({ definition: byPage(), cursor }))).toThrow("The saved paging position does not fit this provider's paging.");
      expect(() => buildPageRequest(input({ definition: byOffset(), cursor }))).toThrow("The saved paging position does not fit this provider's paging.");
    }
  });

  it('a cursor provider takes any text as its cursor', () => {
    expect(queryOf(buildPageRequest(input({ cursor: 'eyJwYWdlIjoyfQ==' })).url)).toContainEqual(['cursor', 'eyJwYWdlIjoyfQ==']);
  });
});

describe('fetchInit — what safeFetch is given', () => {
  it('is just the headers for a GET, exactly as it has always been', () => {
    const request = buildPageRequest(input({ authHeaders: { 'X-Test': 'yes' } }));
    expect(fetchInit(request)).toEqual({ headers: { 'X-Test': 'yes' } });
    expect(Object.keys(fetchInit(request))).toEqual(['headers']);
  });

  it('adds the method and the body for a POST', () => {
    const request = buildPageRequest(input({ definition: definition({ method: 'POST', params: { pageSize: { name: 'size', in: 'body' } }, pagination: { type: 'none' } }) }));
    expect(fetchInit(request)).toEqual({ headers: { 'Content-Type': 'application/json' }, method: 'POST', body: '{"size":25}' });
  });

  it('adds only the method for a POST without a body', () => {
    const request = buildPageRequest(input({ definition: definition({ method: 'POST', params: {}, pagination: { type: 'none' } }) }));
    expect(fetchInit(request)).toEqual({ headers: {}, method: 'POST' });
  });
});
