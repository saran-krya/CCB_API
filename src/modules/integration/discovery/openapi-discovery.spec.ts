import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { BUILT_IN_PROVIDER_PROFILES } from '../provider-profile/built-in-profiles';
import { ProviderProfile } from '../provider-profile/provider-profile.types';
import { validateProfile } from '../provider-profile/provider-profile.validation';
import { DISCOVERY_LIMITS, discoverFromDocument, DiscoveryResult } from './openapi-discovery';

const GENERIC = BUILT_IN_PROVIDER_PROFILES.find((profile) => profile.key === 'generic_rest_api') as ProviderProfile;
const answer = (schema: unknown) => ({ '200': { content: { 'application/json': { schema } } } });
const query = (name: string, required = false) => ({ name, in: 'query', required });

/** An OpenAPI 3 document of a made-up estate API: each endpoint documents itself differently. */
const estate = () => ({
  openapi: '3.0.3',
  info: { title: 'Estate API', version: '1.2.0' },
  servers: [{ url: 'https://api.example.com/v2' }],
  paths: {
    '/communities': { get: { summary: 'List communities', parameters: [query('limit'), query('offset'), query('updated_since')], responses: answer({ $ref: '#/components/schemas/CommunityList' }) } },
    '/properties': {
      get: {
        parameters: [query('page'), query('per_page')],
        responses: answer({ type: 'object', properties: { data: { type: 'object', properties: { items: { type: 'array', items: { $ref: '#/components/schemas/Property' } } } } } }),
      },
    },
    '/units': { get: { parameters: [query('cursor'), query('limit')], responses: answer({ type: 'array', items: { $ref: '#/components/schemas/Unit' } }) } },
    '/units/{id}': { get: { responses: answer({ $ref: '#/components/schemas/Unit' }) } },
    '/master_meters': { get: { responses: answer({ type: 'array', items: { $ref: '#/components/schemas/MasterMeter' } }) } },
    '/sub_meters': { get: { parameters: [query('site', true)], responses: answer({ type: 'array', items: { type: 'object', properties: { id: { type: 'integer' } } } }) } },
    '/health': { get: { responses: { '200': { description: 'ok' } } } },
    '/reports': { post: { responses: {} } },
  },
  components: {
    schemas: {
      CommunityList: { type: 'object', properties: { records: { type: 'array', items: { $ref: '#/components/schemas/Community' } }, total: { type: 'integer' } } },
      Community: { type: 'object', properties: { id: { type: 'integer' }, code: { type: 'string' }, name: { type: 'string' } } },
      Property: { type: 'object', properties: { id: { type: 'integer' }, community_id: { type: 'integer' }, name: { type: 'string' } } },
      Base: { type: 'object', properties: { id: { type: 'integer' } } },
      Unit: { allOf: [{ $ref: '#/components/schemas/Base' }, { type: 'object', properties: { property_id: { type: 'integer' }, unit_number: { type: 'string' } } }] },
      MasterMeter: { type: 'object', properties: { id: { type: 'integer' }, property_id: { type: 'integer' }, serial_number: { type: 'string' } } },
    },
  },
});

const discovered = (doc: unknown): DiscoveryResult => {
  const result = discoverFromDocument(doc);
  if ('error' in result) throw new Error(result.error);
  return result;
};
const endpoint = (result: DiscoveryResult, path: string) => result.endpoints.find((item) => item.path === path)!;

describe('discoverFromDocument — what a published OpenAPI / Swagger document states, and nothing it does not', () => {
  it.each([
    ['null', null],
    ['text', 'openapi'],
    ['a list', []],
    ['JSON that is not an API document', { status: 'connected', supportedEntities: ['communities'] }],
    ['an OpenAPI version that is not 3', { openapi: '2.9.0', paths: {} }],
    ['a document with no paths', { openapi: '3.0.0' }],
  ])('refuses %s', (_name, input) => {
    expect(discoverFromDocument(input)).toHaveProperty('error');
  });

  it('describes the document and lists the collection endpoints — a path with a parameter reads one record and is left out, and said', () => {
    const result = discovered(estate());
    expect(result.document).toEqual({ format: 'openapi3', title: 'Estate API', version: '1.2.0', basePath: '/v2' });
    expect(result.endpoints.map((item) => item.path)).toEqual(['/communities', '/properties', '/units', '/master_meters', '/sub_meters', '/health']);
    expect(result.notes.join(' ')).toMatch(/1 path that reads one record \(a path parameter\) was left out/);
    expect(result.notes.join(' ')).toContain('The paths are relative to "/v2"');
  });

  it('finds where the list is and the fields of a record: the answer itself, one named list, one under a wrapper — references followed, allOf merged', () => {
    const result = discovered(estate());
    expect(endpoint(result, '/communities')).toMatchObject({ recordsPath: 'records', fields: [{ name: 'id', type: 'integer' }, { name: 'code', type: 'string' }, { name: 'name', type: 'string' }] });
    expect(endpoint(result, '/properties').recordsPath).toBe('data.items');
    expect(endpoint(result, '/units')).toMatchObject({ recordsPath: '', fields: [{ name: 'id', type: 'integer' }, { name: 'property_id', type: 'integer' }, { name: 'unit_number', type: 'string' }] });
  });

  it('says which fields look like an id and which like a reference — candidates, never decisions', () => {
    const result = discovered(estate());
    expect(endpoint(result, '/properties')).toMatchObject({ idCandidates: ['id'], referenceCandidates: ['community_id'] });
    expect(endpoint(result, '/master_meters')).toMatchObject({ idCandidates: ['id'], referenceCandidates: ['property_id'] });
  });

  it('reports the paging and the change filter the document DECLARES, in its own spelling — and claims nothing for what it does not', () => {
    const result = discovered(estate());
    expect(endpoint(result, '/communities').pagination).toEqual({ type: 'offset', params: ['offset', 'limit'], declared: true });
    expect(endpoint(result, '/communities').incrementalParam).toBe('updated_since');
    expect(endpoint(result, '/properties').pagination).toEqual({ type: 'page', params: ['page', 'per_page'], declared: true });
    expect(endpoint(result, '/units').pagination).toEqual({ type: 'cursor', params: ['cursor', 'limit'], declared: true });
    // no paging parameter in the document: NOT "unpaged" — unknown
    expect(endpoint(result, '/master_meters').pagination).toEqual({ type: 'unknown', params: [], declared: false });
    expect(endpoint(result, '/master_meters').incrementalParam).toBeNull();
  });

  it('lists what it could not establish, per endpoint, instead of guessing', () => {
    const result = discovered(estate());
    expect(endpoint(result, '/health')).toMatchObject({ recordsPath: null, fields: [], idCandidates: [] });
    expect(endpoint(result, '/health').unconfirmed).toEqual(['the shape of the answer (the document describes none)', 'how the list is paged (the document declares no paging parameter)']);
    expect(endpoint(result, '/units').unconfirmed).toEqual(['where the answer names the next page (a cursor is declared; the document does not say where the next one is)']);
    expect(endpoint(result, '/master_meters').unconfirmed).toEqual(['how the list is paged (the document declares no paging parameter)']);
    expect(endpoint(result, '/sub_meters')).toMatchObject({ requiredParams: ['site'] });
    expect(endpoint(result, '/sub_meters').unconfirmed.join(' ')).toContain('required parameters (site)');
  });

  it('suggests an entity type from the NAME of a path alone', () => {
    const result = discovered(estate());
    expect(result.endpoints.map((item) => [item.path, item.suggestedEntityType])).toEqual([
      ['/communities', MappedEntityType.COMMUNITY],
      ['/properties', MappedEntityType.PROPERTY],
      ['/units', MappedEntityType.UNIT],
      ['/master_meters', MappedEntityType.MASTER_METER],
      ['/sub_meters', MappedEntityType.SUB_METER],
      ['/health', null],
    ]);
  });

  describe('the draft of the integration metadata', () => {
    it('has the shape of a provider profile’s entity definition, built only from what the document stated', () => {
      const { draft } = discovered(estate());
      expect(draft.communities?.definition).toEqual({
        method: 'GET',
        path: '/communities',
        params: { pageSize: { name: 'limit' }, updatedSince: { name: 'updated_since', format: 'iso' } },
        pagination: { type: 'offset', offsetParam: { name: 'offset' } },
        response: { recordsPath: 'records', idPath: 'id', fieldsPath: '' },
      });
      expect(draft.properties?.definition).toMatchObject({
        pagination: { type: 'page', pageParam: { name: 'page' } },
        params: { pageSize: { name: 'per_page' } },
        response: { recordsPath: 'data.items', idPath: 'id', parentIdPath: 'community_id' },
      });
      expect(draft.units?.definition.response).toMatchObject({ recordsPath: '', parentIdPath: 'property_id' });
    });

    it('does not draft a cursor: where the next page is named is not in the document — only the first page would be read, and it says so', () => {
      const units = discovered(estate()).draft.units!;
      expect(units.definition.pagination).toEqual({ type: 'none' });
      expect(units.unconfirmed).toContain('where the answer names the next page (a cursor is declared; the document does not say where the next one is)');
    });

    it('leaves a placeholder for what the document did not say and lists it — a parent it could not find among the fields, a paging it never declared', () => {
      const { draft } = discovered(estate());
      expect(draft.master_meters?.definition.pagination).toEqual({ type: 'none' });
      expect(draft.master_meters?.unconfirmed).toEqual(['how the list is paged (the document declares no paging parameter)']);
      // communities have no parent: nothing to confirm
      expect(draft.communities?.unconfirmed).toEqual([]);
    });

    it('drafts nothing for an endpoint that needs parameters, nor for a path that suggests no entity type', () => {
      const { draft } = discovered(estate());
      expect(Object.keys(draft).sort()).toEqual(['communities', 'master_meters', 'properties', 'units']);
      expect(draft.sub_meters).toBeUndefined();
    });

    it('is made of legal definitions: a profile of them passes the registry’s own validation (so a person can adopt it)', () => {
      const { draft } = discovered(estate());
      const entities = Object.fromEntries(Object.entries(draft).map(([type, value]) => [type, value!.definition]));
      expect(validateProfile({ ...GENERIC, key: 'discovered', entities })).toEqual([]);
    });
  });

  it('reads a Swagger 2 document: shared parameters, definitions, a base path', () => {
    const result = discovered({
      swagger: '2.0',
      info: { title: 'Collections API', version: '12' },
      basePath: '/rest/v1',
      parameters: { rowLimit: { name: 'limit', in: 'query', type: 'integer' }, rowOffset: { name: 'offset', in: 'query', type: 'integer' } },
      paths: { '/communities': { get: { parameters: [{ $ref: '#/parameters/rowLimit' }, { $ref: '#/parameters/rowOffset' }], responses: { '200': { schema: { type: 'array', items: { $ref: '#/definitions/communities' } } } } } } },
      definitions: { communities: { type: 'object', properties: { id: { type: 'integer' }, updated_at: { type: 'string' } } } },
    });
    expect(result.document).toMatchObject({ format: 'swagger2', basePath: '/rest/v1' });
    expect(endpoint(result, '/communities')).toMatchObject({ recordsPath: '', idCandidates: ['id'], pagination: { type: 'offset', params: ['offset', 'limit'] } });
    expect(result.notes.join(' ')).toContain('"/rest/v1"');
  });

  describe('a document is untrusted input', () => {
    it('survives references that loop, point outside the document, or reach into the prototype chain — and pollutes nothing', () => {
      const doc = JSON.parse(
        '{"openapi":"3.0.0","paths":{"/a":{"get":{"responses":{"200":{"content":{"application/json":{"schema":{"$ref":"#/components/schemas/Loop"}}}}}}},' +
          '"/b":{"get":{"responses":{"200":{"content":{"application/json":{"schema":{"$ref":"#/__proto__/polluted"}}}}}}},' +
          '"/c":{"get":{"responses":{"200":{"content":{"application/json":{"schema":{"$ref":"https://evil.example/schema.json"}}}}}}},' +
          '"__proto__":{"get":{"polluted":true}}},' +
          '"components":{"schemas":{"Loop":{"$ref":"#/components/schemas/Loop"}}}}',
      );
      const result = discovered(doc);
      expect(result.endpoints.map((item) => item.path)).toEqual(['/a', '/b', '/c']);
      expect(result.endpoints.every((item) => item.recordsPath === null && item.fields.length === 0)).toBe(true);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    it('lists no more endpoints than it is willing to, and says so', () => {
      const paths = Object.fromEntries(Array.from({ length: DISCOVERY_LIMITS.maxEndpoints + 25 }, (_, i) => [`/things${i}`, { get: { responses: {} } }]));
      const result = discovered({ openapi: '3.1.0', paths });
      expect(result.endpoints).toHaveLength(DISCOVERY_LIMITS.maxEndpoints);
      expect(result.notes.join(' ')).toContain(`Only the first ${DISCOVERY_LIMITS.maxEndpoints} endpoints are listed.`);
    });
  });

  it('always says that nothing undocumented is guessed, and that the entity types are the person’s to choose', () => {
    const notes = discovered(estate()).notes.join(' ');
    expect(notes).toMatch(/never guessed/);
    expect(notes).toMatch(/choose the entity types yourself/);
  });
});
