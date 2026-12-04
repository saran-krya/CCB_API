import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { IntegrationSourceType } from '../entities/integration-source.entity';
import { BUILT_IN_PROVIDER_PROFILES, ccbContractEntity } from './built-in-profiles';
import { PROFILE_CONNECTOR, PROFILE_STATUS, ProfileEntityDefinition, ProviderProfile } from './provider-profile.types';
import { isExecutableProfile, validateCategories, validateProfile } from './provider-profile.validation';

const base = (): ProviderProfile => ({ ...(JSON.parse(JSON.stringify(BUILT_IN_PROVIDER_PROFILES.find((p) => p.key === 'custom_pms'))) as ProviderProfile), key: 'acme_pms', name: 'Acme PMS' });
const withCommunity = (mutate: (entity: ProfileEntityDefinition) => void): ProviderProfile => {
  const profile = base();
  const entity = JSON.parse(JSON.stringify(ccbContractEntity())) as ProfileEntityDefinition;
  mutate(entity);
  profile.entities = { [MappedEntityType.COMMUNITY]: entity };
  profile.defaults = { entities: [MappedEntityType.COMMUNITY] };
  return profile;
};
const problems = (profile: ProviderProfile): string => validateProfile(profile).join(' | ');

describe('validateProfile — a profile is data the engine obeys, so a mistake in one is refused before it can run', () => {
  it('accepts every built-in profile and a well-formed custom one', () => {
    for (const profile of BUILT_IN_PROVIDER_PROFILES) expect(validateProfile(profile)).toEqual([]);
    expect(validateProfile(base())).toEqual([]);
    expect(
      validateProfile(
        withCommunity((e) => {
          e.method = 'POST';
          e.path = '/api/v2/communities';
          e.staticBody = { format: 'json' };
          e.params = { entityType: { name: 'type', in: 'body' }, pageSize: { name: 'limit', in: 'body' }, updatedSince: { name: 'changed_since', in: 'body', format: 'epoch_seconds' } };
          e.pagination = { type: 'offset', offsetParam: { name: 'offset', in: 'body' } };
          e.response = { recordsPath: 'data.items', idPath: 'uuid', updatedAtPath: 'meta.changed', updatedAtFormat: 'epoch_ms', fieldsPath: '', parentIdPath: 'parent.uuid' };
        }),
      ),
    ).toEqual([]);
  });

  describe('identity', () => {
    it.each(['Acme', 'acme-pms', '1acme', 'a', 'x'.repeat(51), 'acme pms'])('refuses the key %j', (key) => {
      expect(problems({ ...base(), key })).toMatch(/the key must be lower-case words/);
    });

    it('refuses a version that is not a whole number from 1', () => {
      for (const version of [0, -1, 1.5]) expect(problems({ ...base(), version })).toMatch(/the version must be a whole number from 1/);
    });

    it('refuses a profile with no name or description', () => {
      expect(problems({ ...base(), name: ' ' })).toMatch(/needs a name/);
      expect(problems({ ...base(), description: '' })).toMatch(/needs a description/);
    });
  });

  describe('status and connector', () => {
    it('refuses a planned profile that names a working connector, or defines entities', () => {
      expect(problems({ ...base(), status: PROFILE_STATUS.PLANNED })).toMatch(/names no working connector/);
      const planned = { ...base(), status: PROFILE_STATUS.PLANNED, connector: PROFILE_CONNECTOR.VENDOR_API };
      expect(problems(planned)).toMatch(/defines no entities/);
    });

    it('refuses an implemented or template profile that depends on a vendor connector that does not exist', () => {
      expect(problems({ ...base(), connector: PROFILE_CONNECTOR.VENDOR_API })).toMatch(/cannot depend on a vendor connector that does not exist/);
    });

    it('refuses a REST profile with no entity or no sync direction', () => {
      expect(problems({ ...base(), entities: {}, defaults: {} })).toMatch(/defines at least one entity/);
      expect(problems({ ...base(), syncDirections: [], defaults: { entities: ['communities' as MappedEntityType] } })).toMatch(/at least one sync direction/);
    });

    it('is executable only for a working status on an engine that exists', () => {
      expect(isExecutableProfile({ status: PROFILE_STATUS.IMPLEMENTED, connector: PROFILE_CONNECTOR.GENERIC_REST })).toBe(true);
      expect(isExecutableProfile({ status: PROFILE_STATUS.TEMPLATE, connector: PROFILE_CONNECTOR.GENERIC_REST })).toBe(true);
      expect(isExecutableProfile({ status: PROFILE_STATUS.IMPLEMENTED, connector: PROFILE_CONNECTOR.MOCK })).toBe(true);
      expect(isExecutableProfile({ status: PROFILE_STATUS.PLANNED, connector: PROFILE_CONNECTOR.VENDOR_API })).toBe(false);
      expect(isExecutableProfile({ status: PROFILE_STATUS.IMPLEMENTED, connector: PROFILE_CONNECTOR.NONE })).toBe(false);
      expect(isExecutableProfile({ status: PROFILE_STATUS.TEMPLATE, connector: PROFILE_CONNECTOR.VENDOR_API })).toBe(false);
    });
  });

  describe('authentication, directions and defaults', () => {
    it('refuses an authentication method the engine does not implement, and a default that is not allowed', () => {
      expect(problems({ ...base(), auth: { methods: ['oauth2' as never], default: 'none' } })).toMatch(/not one the engine implements/);
      expect(problems({ ...base(), auth: { methods: ['api_key'], default: 'bearer' } })).toMatch(/default authentication method must be one of the allowed ones/);
    });

    it('refuses an unknown direction, a default direction the profile does not support, and a default entity it does not supply', () => {
      expect(problems({ ...base(), syncDirections: ['sideways' as never] })).toMatch(/unknown sync direction/);
      expect(problems({ ...base(), defaults: { syncDirection: 'outbound' } })).toMatch(/default sync direction is not one the profile supports/);
      expect(problems({ ...base(), entities: { [MappedEntityType.COMMUNITY]: ccbContractEntity() }, defaults: { entities: [MappedEntityType.UNIT] } })).toMatch(/default entity "units" is not one the profile supplies/);
    });

    it('refuses a connection test that waits for a status that is not a success, and a default test path that climbs out', () => {
      expect(problems({ ...base(), connectionTest: { expectedStatusCodes: [301] } })).toMatch(/success statuses only/);
      expect(problems({ ...base(), connectionTest: { endpoint: '/../admin' } })).toMatch(/connection test/);
      expect(problems({ ...base(), connectionTest: { endpoint: 'health' } })).toMatch(/must start with "\/"/);
    });
  });

  describe('the request of an entity', () => {
    it.each([
      ['a path without a leading slash', (e: ProfileEntityDefinition) => (e.path = 'communities'), /must start with "\/"/],
      ['a path that climbs out of the Base URL', (e: ProfileEntityDefinition) => (e.path = '/a/../../admin'), /\.\./],
      ['a path with a query string', (e: ProfileEntityDefinition) => (e.path = '/communities?x=1'), /no query string or fragment/],
      ['a path with a fragment', (e: ProfileEntityDefinition) => (e.path = '/communities#x'), /no query string or fragment/],
      ['a full address as the path', (e: ProfileEntityDefinition) => (e.path = 'https://evil.example.com/x'), /must start with "\/"|only the path/],
      ['a protocol-relative path', (e: ProfileEntityDefinition) => (e.path = '//evil.example.com/x'), /./],
      ['a path with a space', (e: ProfileEntityDefinition) => (e.path = '/a b'), /./],
      ['a method that is not GET or POST', (e: ProfileEntityDefinition) => ((e as { method: string }).method = 'DELETE'), /method must be GET or POST/],
      ['a body parameter on a GET', (e: ProfileEntityDefinition) => (e.params.pageSize = { name: 'limit', in: 'body' }), /body parameter needs a POST/],
      ['a static body on a GET', (e: ProfileEntityDefinition) => (e.staticBody = { a: 1 }), /static body needs a POST/],
      ['a parameter name that is not valid', (e: ProfileEntityDefinition) => (e.params.pageSize = { name: 'page Size' }), /not a valid parameter name/],
      ['a parameter name used twice in the query', (e: ProfileEntityDefinition) => (e.params.pageSize = { name: 'entityType' }), /used twice in the query/],
      ['a static query that clashes with a parameter of the engine', (e: ProfileEntityDefinition) => (e.staticQuery = { pageSize: '5' }), /clashes with a parameter of the engine/],
      ['a static query value that is not text', (e: ProfileEntityDefinition) => (e.staticQuery = { a: 1 as never }), /static query values are text/],
      ['a format on a parameter that is not a time', (e: ProfileEntityDefinition) => (e.params.pageSize = { name: 'size', format: 'iso' }), /only a time parameter has a format/],
      ['an unknown time format', (e: ProfileEntityDefinition) => (e.params.updatedSince = { name: 'since', format: 'rfc2822' as never }), /unknown time format/],
    ])('refuses %s', (_label, mutate, expected) => {
      expect(problems(withCommunity(mutate))).toMatch(expected as RegExp);
    });

    it('refuses an entity type CCB does not synchronize', () => {
      const profile = base();
      profile.entities = { customers: ccbContractEntity() } as never;
      profile.defaults = {};
      expect(problems(profile)).toMatch(/entity "customers": not an entity type CCB synchronizes/);
    });
  });

  describe('paging', () => {
    it('refuses page or offset paging that could not tell where the list ends', () => {
      expect(problems(withCommunity((e) => { e.params = { entityType: e.params.entityType }; e.pagination = { type: 'page', pageParam: { name: 'page' } }; }))).toMatch(/page paging needs a pageSize parameter or a hasMorePath/);
      expect(problems(withCommunity((e) => { e.params = {}; e.pagination = { type: 'offset', offsetParam: { name: 'offset' } }; }))).toMatch(/offset paging needs a pageSize parameter or a hasMorePath/);
    });

    it('accepts page or offset paging that ends by a hasMorePath, or by a page size', () => {
      expect(validateProfile(withCommunity((e) => { e.params = {}; e.pagination = { type: 'page', pageParam: { name: 'page' }, hasMorePath: 'meta.more' }; }))).toEqual([]);
      expect(validateProfile(withCommunity((e) => { e.pagination = { type: 'offset', offsetParam: { name: 'offset' } }; }))).toEqual([]);
      expect(validateProfile(withCommunity((e) => { e.pagination = { type: 'none' }; }))).toEqual([]);
    });

    it('refuses a first page that is not 0 or 1, and a paging parameter that clashes with another', () => {
      expect(problems(withCommunity((e) => { e.pagination = { type: 'page', pageParam: { name: 'page' }, firstPage: 5 }; }))).toMatch(/firstPage must be 0 or 1/);
      expect(problems(withCommunity((e) => { e.pagination = { type: 'cursor', cursorParam: { name: 'pageSize' }, nextCursorPath: 'next' }; }))).toMatch(/used twice in the query/);
    });

    it('refuses an unknown paging type', () => {
      expect(problems(withCommunity((e) => { (e as { pagination: unknown }).pagination = { type: 'scroll' }; }))).toMatch(/unknown paging type/);
    });
  });

  describe('where things are in the answer', () => {
    it.each([
      ['recordsPath', (e: ProfileEntityDefinition) => (e.response.recordsPath = '__proto__.items')],
      ['idPath', (e: ProfileEntityDefinition) => (e.response.idPath = '')],
      ['idPath', (e: ProfileEntityDefinition) => (e.response.idPath = 'a..b')],
      ['updatedAtPath', (e: ProfileEntityDefinition) => (e.response.updatedAtPath = 'constructor.name')],
      ['parentIdPath', (e: ProfileEntityDefinition) => (e.response.parentIdPath = 'a[0]')],
      ['fieldsPath', (e: ProfileEntityDefinition) => (e.response.fieldsPath = 'prototype')],
      ['nextCursorPath', (e: ProfileEntityDefinition) => (e.pagination = { type: 'cursor', cursorParam: { name: 'cursor' }, nextCursorPath: '' })],
      ['hasMorePath', (e: ProfileEntityDefinition) => (e.pagination = { type: 'cursor', cursorParam: { name: 'cursor' }, nextCursorPath: 'next', hasMorePath: '__proto__' })],
    ])('refuses a %s that is not a valid path (nothing may reach the prototype chain)', (name, mutate) => {
      expect(problems(withCommunity(mutate))).toMatch(new RegExp(`${name} is not a valid path`));
    });

    it('refuses an unknown updatedAt format', () => {
      expect(problems(withCommunity((e) => ((e.response as { updatedAtFormat: string }).updatedAtFormat = 'rfc')))).toMatch(/unknown updatedAtFormat/);
    });
  });

  describe('default field mappings', () => {
    it('accepts a default mapping to a field a source may own', () => {
      expect(validateProfile(withCommunity((e) => (e.defaultFieldMapping = { community_name: 'name', community_code: 'communityCode' })))).toEqual([]);
    });

    it('refuses a default mapping onto the generic `code` or the retired `businessCode` — an entity has only its own code', () => {
      for (const target of ['code', 'businessCode']) {
        expect(validateProfile(withCommunity((e) => (e.defaultFieldMapping = { community_code: target }))).join(' ')).toMatch(/targets a field a source may not own/);
      }
    });

    it('refuses one to a field a source may not own (billing, operational, identifiers)', () => {
      expect(problems(withCommunity((e) => (e.defaultFieldMapping = { rent: 'monthlyRent' })))).toMatch(/targets a field a source may not own/);
      expect(problems(withCommunity((e) => (e.defaultFieldMapping = { st: 'status' })))).toMatch(/targets a field a source may not own/);
    });

    it('refuses an unusable external field name', () => {
      expect(problems(withCommunity((e) => (e.defaultFieldMapping = { '': 'name' })))).toMatch(/not a usable external field name/);
    });
  });
});

describe('validateCategories — the system categories of a connector (the newest version of each profile)', () => {
  const all = (): ProviderProfile[] => BUILT_IN_PROVIDER_PROFILES.map((profile) => JSON.parse(JSON.stringify(profile)) as ProviderProfile);
  const named = (profiles: ProviderProfile[], key: string): ProviderProfile => profiles.find((profile) => profile.key === key) as ProviderProfile;
  const problemsAfter = (mutate: (profiles: ProviderProfile[]) => void): string[] => {
    const profiles = all();
    mutate(profiles);
    return validateCategories(profiles);
  };

  it('accepts the built-in profiles (four categories of Generic REST API, one each of PMS, EPMS, ERP and CRM beside its own Other) and an empty set', () => {
    expect(validateCategories(all())).toEqual([]);
    expect(validateCategories([])).toEqual([]);
  });

  it('accepts a set where no profile names a connector: most profiles are a connector in their own right', () => {
    const profiles = all();
    for (const profile of profiles) delete profile.categoryOf;
    expect(validateCategories(profiles)).toEqual([]);
  });

  it('refuses a category of a profile that is not in the set', () => {
    expect(problemsAfter((p) => (named(p, 'custom_pms').categoryOf = 'acme_rest'))).toEqual(['custom_pms@1: categoryOf names "acme_rest", which is not a provider profile.']);
  });

  it('refuses a profile that is a category of itself', () => {
    expect(problemsAfter((p) => (named(p, 'custom_pms').categoryOf = 'custom_pms'))).toEqual(['custom_pms@1: a profile cannot be a system category of itself.']);
  });

  it('refuses a category of a category: a chain, and two categories of each other', () => {
    expect(problemsAfter((p) => (named(p, 'custom_epms').categoryOf = 'custom_pms'))).toEqual([
      'custom_epms@1: categoryOf names "custom_pms", which is itself a system category of "generic_rest_api" — categories do not nest.',
    ]);
    expect(
      problemsAfter((p) => {
        named(p, 'custom_pms').categoryOf = 'custom_epms';
        named(p, 'custom_epms').categoryOf = 'custom_pms';
      }),
    ).toEqual([
      'custom_pms@1: categoryOf names "custom_epms", which is itself a system category of "custom_pms" — categories do not nest.',
      'custom_epms@1: categoryOf names "custom_pms", which is itself a system category of "custom_epms" — categories do not nest.',
    ]);
  });

  it('refuses a category of a connector that cannot run, and a category that cannot run itself', () => {
    expect(problemsAfter((p) => (named(p, 'custom_pms').categoryOf = 'sap_erp'))).toContain('custom_pms@1: "sap_erp" cannot run, so it cannot have system categories.');
    expect(problemsAfter((p) => (named(p, 'custom_pms').status = PROFILE_STATUS.PLANNED))).toEqual(['custom_pms@1: a system category must be able to run (an implemented profile on an engine that exists).']);
  });

  it('refuses a category that runs on another connector than the profile it belongs to', () => {
    expect(problemsAfter((p) => (named(p, 'custom_pms').connector = PROFILE_CONNECTOR.MOCK))).toEqual([
      'custom_pms@1: a system category runs on the connector of the profile it belongs to ("generic_rest"), not on "mock".',
    ]);
  });

  it('refuses a system category offered twice by one connector: by two categories, and by a category and the connector itself', () => {
    expect(problemsAfter((p) => (named(p, 'custom_epms').sourceType = IntegrationSourceType.PMS))).toEqual([
      'custom_epms@1: the system category "pms" is already offered by "custom_pms" among the categories of "generic_rest_api" — each is offered once.',
    ]);
    expect(problemsAfter((p) => (named(p, 'other_crm').sourceType = IntegrationSourceType.OTHER_EXTERNAL))).toEqual([
      'other_crm@1: the system category "other_external" is already offered by "generic_rest_api" among the categories of "generic_rest_api" — each is offered once.',
    ]);
  });

  it('keeps the groups of different connectors apart: the same kind of system under two connectors is fine', () => {
    const profiles = all();
    const second: ProviderProfile = { ...(JSON.parse(JSON.stringify(named(profiles, 'generic_rest_api'))) as ProviderProfile), key: 'second_rest', name: 'Second REST' };
    const pms: ProviderProfile = { ...(JSON.parse(JSON.stringify(named(profiles, 'custom_pms'))) as ProviderProfile), key: 'second_pms', categoryOf: 'second_rest' };
    expect(validateCategories([...profiles, second, pms])).toEqual([]);
  });
});

describe('validateProfile — the references and the identity a record can carry', () => {
  it('accepts a parent path and a numeric identity, and refuses what is not a path or a known format', () => {
    expect(
      validateProfile(
        withCommunity((e) => {
          e.response = { ...e.response, parentIdPath: 'community_id', idFormat: 'numeric' };
        }),
      ),
    ).toEqual([]);
    expect(problems(withCommunity((e) => (e.response.parentIdPath = '__proto__.x')))).toMatch(/parentIdPath is not a valid path/);
    expect(problems(withCommunity((e) => ((e.response as { idFormat?: string }).idFormat = 'uuid')))).toMatch(/unknown idFormat/);
  });
});
