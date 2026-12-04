import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { BUILT_IN_PROVIDER_PROFILES, ccbContractEntity } from './built-in-profiles';
import { describeContract, toDescriptor } from './provider-profile.descriptor';
import { ProviderProfileRegistry } from './provider-profile.registry';
import { ProfileEntityDefinition, ProviderProfile } from './provider-profile.types';

const registry = new ProviderProfileRegistry();
const descriptors = registry.listed().map((listed) => toDescriptor(listed, registry.categoriesOf(listed.key)));
const byKey = (key: string) => {
  const found = descriptors.find((descriptor) => descriptor.key === key);
  if (!found) throw new Error(`no descriptor ${key}`);
  return found;
};
const profile = (key: string): ProviderProfile => JSON.parse(JSON.stringify(BUILT_IN_PROVIDER_PROFILES.find((p) => p.key === key))) as ProviderProfile;

describe('provider profile descriptors — what the API tells the web', () => {
  it('describe the eight catalog providers and nothing internal', () => {
    expect(descriptors.map((d) => d.key).sort()).toEqual(['custom_epms', 'custom_pms', 'generic_rest_api', 'oracle_erp', 'other_crm', 'other_erp', 'salesforce_crm', 'sap_erp']);
  });

  it('are plain JSON (no function, class or undefined to lose on the wire) and carry no secret', () => {
    const text = JSON.stringify(descriptors);
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(descriptors)));
    expect(text).not.toMatch(/password|secret|token":|apiKey":|authorization/i);
  });

  it('say the status in words, and whether the provider can be configured, enabled and synchronized', () => {
    for (const key of ['generic_rest_api', 'custom_pms', 'custom_epms', 'other_erp', 'other_crm']) expect(byKey(key)).toMatchObject({ status: 'implemented', statusLabel: 'Implemented', executable: true });
    for (const key of ['salesforce_crm', 'sap_erp', 'oracle_erp']) expect(byKey(key)).toMatchObject({ status: 'planned', statusLabel: 'Planned', executable: false });
  });

  it('keep the system category apart from the provider: the key says which provider, the category says what kind of system', () => {
    expect(byKey('custom_pms')).toMatchObject({ category: 'pms', categoryLabel: 'Property Management System', categoryShortLabel: 'PMS' });
    expect(byKey('custom_epms')).toMatchObject({ category: 'epms', categoryLabel: 'Enterprise Property Management System', categoryShortLabel: 'EPMS' });
    expect(byKey('other_erp')).toMatchObject({ category: 'erp', categoryLabel: 'Enterprise Resource Planning', categoryShortLabel: 'ERP' });
    expect(byKey('other_crm')).toMatchObject({ category: 'crm', categoryLabel: 'Customer Relationship Management', categoryShortLabel: 'CRM' });
    expect(byKey('generic_rest_api')).toMatchObject({ category: 'other_external', categoryLabel: 'Other', categoryShortLabel: 'Other' });
  });

  it('name the connector: the one REST engine for the five, a vendor connector that does not exist for the three', () => {
    for (const key of ['generic_rest_api', 'custom_pms', 'custom_epms', 'other_erp', 'other_crm']) expect(byKey(key).connector).toBe('generic_rest');
    for (const key of ['salesforce_crm', 'sap_erp', 'oracle_erp']) expect(byKey(key).connector).toBe('vendor_api');
  });

  it('list the entities each provider supplies, how they are fetched and whether they can be fetched incrementally', () => {
    const entities = byKey('custom_pms').entities;
    expect(entities.map((e) => e.entityType).sort()).toEqual(Object.values(MappedEntityType).sort());
    expect(entities[0]).toEqual({ entityType: expect.any(String), method: 'GET', path: '', incremental: true, pagination: 'cursor', defaultFieldMapping: {} });
    for (const key of ['salesforce_crm', 'sap_erp', 'oracle_erp']) expect(byKey(key).entities).toEqual([]);
  });

  it('carry the authentication offered, the connection test suggestions, the directions and the defaults', () => {
    expect(byKey('custom_pms').auth).toEqual({ methods: ['none', 'api_key', 'bearer', 'basic'], default: 'none', apiKeyHeader: null });
    expect(byKey('custom_pms').connectionTest).toEqual({ endpoint: null, method: 'GET', expectedStatusCodes: [200] });
    expect(byKey('custom_pms').syncDirections).toEqual(['inbound']);
    expect(byKey('custom_pms').defaults).toEqual({ entities: ['communities', 'properties', 'units'], syncDirection: null, syncFrequency: null });
    expect(byKey('sap_erp').auth.methods).toEqual([]);
    expect(byKey('sap_erp').syncDirections).toEqual([]);
  });

  it('explain a planned provider and document no contract for it (nothing is called)', () => {
    for (const key of ['salesforce_crm', 'sap_erp', 'oracle_erp']) {
      expect(byKey(key).contract).toBeNull();
      expect(byKey(key).statusNote).toMatch(/cannot be configured, enabled or synchronized/);
    }
  });

  it('say, for a system category, that it uses the CCB Generic REST API contract and is not a vendor connector', () => {
    for (const key of ['custom_pms', 'custom_epms', 'other_erp', 'other_crm']) {
      expect(byKey(key).description).toMatch(/CCB Generic REST API contract/);
      expect(byKey(key).statusNote).toMatch(/not a connector for any particular vendor/);
    }
  });
});

describe('provider profile descriptors — ONE connector, several system categories', () => {
  const REST = ['generic_rest_api', 'custom_pms', 'custom_epms', 'other_erp', 'other_crm'];
  const CATEGORIES = ['custom_pms', 'custom_epms', 'other_erp', 'other_crm'];

  it('describe Generic REST API as the connector: it names no connector and lists its five system categories in the order they are offered, each with the profile a source of it is bound to', () => {
    const generic = byKey('generic_rest_api');
    expect(generic.categoryOf).toBeNull();
    expect(generic.categories).toEqual([
      { category: 'pms', label: 'Property Management System', shortLabel: 'PMS', profileKey: 'custom_pms' },
      { category: 'epms', label: 'Enterprise Property Management System', shortLabel: 'EPMS', profileKey: 'custom_epms' },
      { category: 'erp', label: 'Enterprise Resource Planning', shortLabel: 'ERP', profileKey: 'other_erp' },
      { category: 'crm', label: 'Customer Relationship Management', shortLabel: 'CRM', profileKey: 'other_crm' },
      { category: 'other_external', label: 'Other', shortLabel: 'Other', profileKey: 'generic_rest_api' },
    ]);
  });

  it('describe each system category as a profile OF that connector, with no categories of its own', () => {
    for (const key of CATEGORIES) expect(byKey(key)).toMatchObject({ categoryOf: 'generic_rest_api', categories: [] });
  });

  it('describe a planned vendor as a profile that names no connector and has no categories', () => {
    for (const key of ['salesforce_crm', 'sap_erp', 'oracle_erp']) expect(byKey(key)).toMatchObject({ categoryOf: null, categories: [] });
  });

  it('let the catalog draw ONE entry for the connector: the descriptors that are not a category of another are Generic REST API and the three planned vendors', () => {
    expect(descriptors.filter((d) => d.categoryOf === null).map((d) => d.key).sort()).toEqual(['generic_rest_api', 'oracle_erp', 'salesforce_crm', 'sap_erp']);
    // every profile a category names is a descriptor the web can look up, and it classifies the same kind of system the option says
    for (const option of byKey('generic_rest_api').categories) expect(byKey(option.profileKey).category).toBe(option.category);
  });

  it('give all five REST profiles the one name, and Generic REST API the description of the connector', () => {
    for (const key of REST) expect(byKey(key).name).toBe('Generic REST API');
    expect(byKey('generic_rest_api').description).toBe(
      'Connect external systems that expose REST APIs compatible with the CCB Generic REST API contract. Supports integration with different business system categories through a shared connector.',
    );
    expect(byKey('custom_pms').description).toMatch(/^Generic REST API for a property management system\. /);
  });

  it('share ONE configuration: the same authentication, connection test, directions, entities and written contract for all five REST profiles; only the category and what is pre-selected differ', () => {
    const generic = byKey('generic_rest_api');
    for (const key of CATEGORIES) {
      const described = byKey(key);
      expect(described.auth).toEqual(generic.auth);
      expect(described.connectionTest).toEqual(generic.connectionTest);
      expect(described.syncDirections).toEqual(generic.syncDirections);
      expect(described.webhook).toBe(generic.webhook);
      expect(described.entities).toEqual(generic.entities);
      expect(described.contract).toEqual(generic.contract);
    }
  });

  it('takes the categories it is given, copies them, and offers none by default', () => {
    const generic = profile('generic_rest_api');
    const options = registry.categoriesOf('generic_rest_api');

    expect(toDescriptor(generic).categories).toEqual([]);
    expect(toDescriptor(generic).categoryOf).toBeNull();
    const described = toDescriptor(generic, options);
    expect(described.categories).toEqual(options);
    expect(described.categories).not.toBe(options);
    expect(described.categories[0]).not.toBe(options[0]);
    expect(toDescriptor(profile('custom_pms')).categoryOf).toBe('generic_rest_api');
  });
});

describe('the written contract of the original CCB Generic REST API', () => {
  const contract = byKey('custom_pms').contract!;

  it('is one group for all five entity types: they all answer at the Base URL itself, so documenting them five times would only hide that', () => {
    expect(contract.groups).toHaveLength(1);
    expect(contract.groups[0].entityTypes.sort()).toEqual(Object.values(MappedEntityType).sort());
    expect(contract.summary).toMatch(/shared CCB Generic REST connector/);
  });

  it('documents the request: GET the Base URL with entityType, pageSize, cursor and updatedSince — which are required and which are not', () => {
    const { request } = contract.groups[0];
    expect(request.method).toBe('GET');
    expect(request.url).toBe('{Base URL}');
    expect(request.body).toEqual([]);
    expect(request.query.map((p) => [p.name, p.required])).toEqual([['entityType', true], ['pageSize', true], ['cursor', false], ['updatedSince', false]]);
    expect(request.query.find((p) => p.name === 'entityType')?.description).toMatch(/communities, properties, units, master_meters, sub_meters/);
    expect(request.query.find((p) => p.name === 'updatedSince')?.example).toBe('2026-11-28T08:30:00Z');
  });

  it('documents the answer with an example CCB can actually read: records, id, updatedAt, parentId, fields, nextCursor, hasMore', () => {
    const { response } = contract.groups[0];
    expect(response.example).toEqual({
      records: [{ id: 'ext-1001', updatedAt: '2026-11-28T08:30:00Z', parentId: 'ext-10', fields: { name: 'Palm Tower', communityCode: 'PT-01' } }],
      nextCursor: 'opaque-cursor-or-null',
      hasMore: false,
    });
    expect(response.fields.map((f) => f.name)).toEqual(['records', 'records[].id', 'records[].updatedAt', 'records[].parentId', 'records[].fields', 'nextCursor', 'hasMore']);
    expect(response.fields.find((f) => f.name === 'records[].id')?.required).toBe(true);
    expect(response.fields.find((f) => f.name === 'records[].parentId')?.description).toMatch(/Required for properties, units and sub meters/);
  });

  it('documents the paging and the incremental sync', () => {
    expect(contract.groups[0].pagination).toEqual({ type: 'cursor', description: expect.stringMatching(/while hasMore is true, CCB asks for the next page with cursor=<nextCursor>/) });
    expect(contract.groups[0].incremental).toMatch(/sends the time of the newest record/);
  });

  it('is the contract the engine runs: the example, read back through the profile’s own selectors, yields its record', () => {
    const def = ccbContractEntity();
    const example = contract.groups[0].response.example as Record<string, unknown>;
    const records = example[def.response.recordsPath] as Array<Record<string, unknown>>;
    expect(records[0][def.response.idPath]).toBe('ext-1001');
    expect(example[(def.pagination as { nextCursorPath: string }).nextCursorPath]).toBeDefined();
  });
});

describe('the written contract of a profile that is NOT the original', () => {
  const custom = (mutate: (entities: Partial<Record<MappedEntityType, ProfileEntityDefinition>>) => void): ProviderProfile => {
    const p = profile('custom_pms');
    mutate(p.entities);
    return p;
  };

  it('documents a POST with a body, page-number paging, nested selectors and epoch times', () => {
    const docs = describeContract(
      custom((entities) => {
        entities[MappedEntityType.COMMUNITY] = {
          method: 'POST',
          path: '/api/v2/communities/search',
          staticBody: { format: 'json' },
          params: { entityType: { name: 'kind', in: 'body' }, pageSize: { name: 'limit', in: 'body' }, updatedSince: { name: 'changed_since', in: 'body', format: 'epoch_seconds' } },
          pagination: { type: 'page', pageParam: { name: 'page', in: 'body' }, firstPage: 1, hasMorePath: 'meta.more' },
          response: { recordsPath: 'data.items', idPath: 'uuid', updatedAtPath: 'meta.changed', updatedAtFormat: 'epoch_seconds', fieldsPath: '', parentIdPath: 'parent.uuid' },
        };
      }),
    )!;
    const group = docs.groups.find((g) => g.entityTypes.includes(MappedEntityType.COMMUNITY))!;
    expect(group.entityTypes).toEqual([MappedEntityType.COMMUNITY]);
    expect(group.request.method).toBe('POST');
    expect(group.request.url).toBe('{Base URL}/api/v2/communities/search');
    expect(group.request.query).toEqual([]);
    expect(group.request.body.map((p) => p.name)).toEqual(['format', 'kind', 'limit', 'page', 'changed_since']);
    expect(group.request.body.find((p) => p.name === 'changed_since')?.example).toBe('1795854600');
    expect(group.pagination.description).toMatch(/Page-number paging: CCB asks for page 1, then the next, until meta.more is false/);
    expect(group.response.example).toEqual({ data: { items: [{ uuid: 'ext-1001', meta: { changed: 1795854600 }, parent: { uuid: 'ext-10' }, name: 'Palm Tower', communityCode: 'PT-01' }] }, meta: { more: false } });
    expect(group.response.fields.map((f) => f.name)).toContain('data.items[].uuid');
    expect(group.response.fields.find((f) => f.name === '(the record itself)')?.required).toBe(true);
  });

  it('documents a list answered as the body itself, and no paging', () => {
    const docs = describeContract(
      custom((entities) => {
        entities[MappedEntityType.PROPERTY] = {
          method: 'GET',
          path: '/properties',
          params: {},
          pagination: { type: 'none' },
          response: { recordsPath: '', idPath: 'id', fieldsPath: '' },
        };
      }),
    )!;
    const group = docs.groups.find((g) => g.entityTypes.includes(MappedEntityType.PROPERTY))!;
    expect(group.response.description).toMatch(/JSON list/);
    expect(Array.isArray(group.response.example)).toBe(true);
    expect(group.pagination.description).toBe('The whole list arrives in one answer.');
    expect(group.incremental).toBeNull();
    expect(group.request.query).toEqual([]);
  });

  it('groups only entity types whose requests really are the same', () => {
    const docs = describeContract(
      custom((entities) => {
        entities[MappedEntityType.UNIT] = { ...ccbContractEntity(), path: '/units' };
      }),
    )!;
    expect(docs.groups).toHaveLength(2);
    expect(docs.groups.find((g) => g.entityTypes.includes(MappedEntityType.UNIT))?.entityTypes).toEqual([MappedEntityType.UNIT]);
  });

  it('documents nothing for a profile that calls nothing', () => {
    expect(describeContract(profile('sap_erp'))).toBeNull();
    expect(describeContract(BUILT_IN_PROVIDER_PROFILES.find((p) => p.key === 'internal_manual') as ProviderProfile)).toBeNull();
    expect(describeContract(BUILT_IN_PROVIDER_PROFILES.find((p) => p.key === 'internal_test_mock') as ProviderProfile)).toBeNull();
  });
});
