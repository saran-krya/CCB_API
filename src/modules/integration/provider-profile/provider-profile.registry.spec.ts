import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { IntegrationSourceType, ProviderKey } from '../entities/integration-source.entity';
import { BUILT_IN_PROVIDER_PROFILES, ccbContractEntity } from './built-in-profiles';
import { DEFAULT_PROVIDER_KEY, INTERNAL_MANUAL_PROVIDER_KEY, INTERNAL_MOCK_PROVIDER_KEY } from './provider-profile.constants';
import { ProviderProfileRegistry } from './provider-profile.registry';
import { PROFILE_CONNECTOR, PROFILE_STATUS, ProviderProfile } from './provider-profile.types';
import { validateProfile } from './provider-profile.validation';

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const profileOf = (key: string): ProviderProfile => {
  const found = BUILT_IN_PROVIDER_PROFILES.find((profile) => profile.key === key);
  if (!found) throw new Error(`no built-in profile ${key}`);
  return clone(found);
};

describe('the built-in provider profiles', () => {
  it('are all valid (a malformed profile would stop the application at start-up)', () => {
    for (const profile of BUILT_IN_PROVIDER_PROFILES) expect(validateProfile(profile)).toEqual([]);
    expect(() => new ProviderProfileRegistry()).not.toThrow();
  });

  it('offer exactly the eight catalog providers, with the status each can honestly claim', () => {
    const registry = new ProviderProfileRegistry();
    const listed = Object.fromEntries(registry.listed().map((profile) => [profile.key, profile.status]));
    expect(listed).toEqual({
      generic_rest_api: PROFILE_STATUS.IMPLEMENTED,
      custom_pms: PROFILE_STATUS.IMPLEMENTED,
      custom_epms: PROFILE_STATUS.IMPLEMENTED,
      other_erp: PROFILE_STATUS.IMPLEMENTED,
      other_crm: PROFILE_STATUS.IMPLEMENTED,
      salesforce_crm: PROFILE_STATUS.PLANNED,
      sap_erp: PROFILE_STATUS.PLANNED,
      oracle_erp: PROFILE_STATUS.PLANNED,
    });
    expect(Object.values(ProviderKey).sort()).toEqual(Object.keys(listed).sort());
  });

  it('keep the manual and test sources out of the catalog but in the registry', () => {
    const registry = new ProviderProfileRegistry();
    expect(registry.listed().map((profile) => profile.key)).not.toEqual(expect.arrayContaining([INTERNAL_MANUAL_PROVIDER_KEY, INTERNAL_MOCK_PROVIDER_KEY]));
    expect(registry.has(INTERNAL_MANUAL_PROVIDER_KEY)).toBe(true);
    expect(registry.has(INTERNAL_MOCK_PROVIDER_KEY)).toBe(true);
  });

  it('give every REST profile, as version 1, the original CCB Generic REST contract for every entity type — so no existing source changes behaviour', () => {
    for (const key of ['generic_rest_api', 'custom_pms', 'custom_epms', 'other_erp', 'other_crm']) {
      const profile = profileOf(key);
      expect(profile.version).toBe(1);
      expect(profile.connector).toBe(PROFILE_CONNECTOR.GENERIC_REST);
      expect(Object.keys(profile.entities).sort()).toEqual(Object.values(MappedEntityType).sort());
      for (const definition of Object.values(profile.entities)) expect(definition).toEqual(ccbContractEntity());
    }
  });

  it('define the original contract exactly: GET the Base URL with entityType, pageSize, cursor and updatedSince; read records / nextCursor / hasMore', () => {
    expect(ccbContractEntity()).toEqual({
      method: 'GET',
      path: '',
      params: { entityType: { name: 'entityType', in: 'query' }, pageSize: { name: 'pageSize', in: 'query' }, updatedSince: { name: 'updatedSince', in: 'query', format: 'iso' } },
      pagination: { type: 'cursor', cursorParam: { name: 'cursor', in: 'query' }, nextCursorPath: 'nextCursor', hasMorePath: 'hasMore' },
      response: { recordsPath: 'records', idPath: 'id', updatedAtPath: 'updatedAt', updatedAtFormat: 'iso', parentIdPath: 'parentId', fieldsPath: 'fields' },
    });
  });

  it('never share mutable state between profiles or calls', () => {
    const a = ccbContractEntity();
    const b = ccbContractEntity();
    expect(a).not.toBe(b);
    expect(a.params).not.toBe(b.params);
    expect(profileOf('custom_pms').entities.communities).not.toBe(profileOf('custom_pms').entities.properties);
  });

  it('carry the category of each provider as its system category (PMS, EPMS, ERP, CRM — a classification, not a behaviour)', () => {
    expect(profileOf('custom_pms').sourceType).toBe(IntegrationSourceType.PMS);
    expect(profileOf('custom_epms').sourceType).toBe(IntegrationSourceType.EPMS);
    expect(profileOf('other_erp').sourceType).toBe(IntegrationSourceType.ERP);
    expect(profileOf('other_crm').sourceType).toBe(IntegrationSourceType.CRM);
    expect(profileOf('generic_rest_api').sourceType).toBe(IntegrationSourceType.OTHER_EXTERNAL);
  });

  it('are ONE connector: the four system categories are implemented profiles named Generic REST API that name it in categoryOf, and Generic REST API itself stands alone', () => {
    expect(profileOf('generic_rest_api').categoryOf).toBeUndefined();
    const kinds: Record<string, string> = { custom_pms: 'a property management system', custom_epms: 'an enterprise property management system', other_erp: 'an ERP system', other_crm: 'a CRM system' };
    for (const [key, kind] of Object.entries(kinds)) {
      const profile = profileOf(key);
      expect(profile).toMatchObject({ name: 'Generic REST API', status: PROFILE_STATUS.IMPLEMENTED, categoryOf: 'generic_rest_api', connector: PROFILE_CONNECTOR.GENERIC_REST, version: 1, listed: true });
      expect(profile.description).toBe(`Generic REST API for ${kind}. It uses the CCB Generic REST API contract: the system, or a thin adapter in front of it, answers the request and response format shown below.`);
      expect(profile.statusNote).toBe("The shared CCB Generic REST connector, speaking the CCB Generic REST contract. The system category classifies the system you connect; it is not a connector for any particular vendor's own API.");
    }
  });

  it('describe Generic REST API, the connector, in the words of the product, and give no category to the planned vendors or the internal profiles', () => {
    expect(profileOf('generic_rest_api')).toMatchObject({
      name: 'Generic REST API',
      status: PROFILE_STATUS.IMPLEMENTED,
      description: 'Connect external systems that expose REST APIs compatible with the CCB Generic REST API contract. Supports integration with different business system categories through a shared connector.',
    });
    for (const key of ['salesforce_crm', 'sap_erp', 'oracle_erp', INTERNAL_MANUAL_PROVIDER_KEY, INTERNAL_MOCK_PROVIDER_KEY]) expect(profileOf(key).categoryOf).toBeUndefined();
  });

  it('pre-select the property hierarchy for a system category — never a meter — and nothing for Generic REST API', () => {
    for (const key of ['custom_pms', 'custom_epms', 'other_erp', 'other_crm']) {
      expect(profileOf(key).defaults.entities).toEqual([MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY, MappedEntityType.UNIT]);
    }
    expect(profileOf('generic_rest_api').defaults.entities ?? []).toEqual([]);
  });

  it('give the planned vendors no connector, no entity, no authentication and no direction: nothing can be called', () => {
    for (const key of ['salesforce_crm', 'sap_erp', 'oracle_erp']) {
      const profile = profileOf(key);
      expect(profile.status).toBe(PROFILE_STATUS.PLANNED);
      expect(profile.connector).toBe(PROFILE_CONNECTOR.VENDOR_API);
      expect(profile.entities).toEqual({});
      expect(profile.auth.methods).toEqual([]);
      expect(profile.syncDirections).toEqual([]);
      expect(profile.statusNote).toMatch(/cannot be configured, enabled or synchronized/);
    }
  });
});

describe('ProviderProfileRegistry — resolving the profile a source is bound to', () => {
  const registry = new ProviderProfileRegistry();

  it('binds a source that names no provider to the default profile (Generic REST API) — and says it is legacy when nothing is pinned', () => {
    const resolved = registry.resolve({ providerKey: null, profileVersion: null, sourceType: IntegrationSourceType.EPMS });
    expect(resolved.profile?.key).toBe(DEFAULT_PROVIDER_KEY);
    expect(resolved).toMatchObject({ executable: true, refusal: null, message: null, legacy: true, version: 1 });
  });

  it('binds a source by its provider key, at version 1 when none is pinned (every source of before provider profiles)', () => {
    for (const key of ['custom_pms', 'custom_epms', 'other_erp', 'other_crm', 'generic_rest_api']) {
      const resolved = registry.resolve({ providerKey: key, profileVersion: null, sourceType: IntegrationSourceType.PMS });
      expect(resolved.profile?.key).toBe(key);
      expect(resolved).toMatchObject({ executable: true, legacy: true, version: 1 });
    }
  });

  it('is not legacy once a version is pinned', () => {
    expect(registry.resolve({ providerKey: 'custom_pms', profileVersion: 1, sourceType: IntegrationSourceType.PMS })).toMatchObject({ executable: true, legacy: false, version: 1 });
  });

  it('cannot run a planned provider, and says why in a sentence', () => {
    for (const key of ['salesforce_crm', 'sap_erp', 'oracle_erp']) {
      const resolved = registry.resolve({ providerKey: key, profileVersion: null, sourceType: IntegrationSourceType.ERP });
      expect(resolved).toMatchObject({ executable: false, refusal: 'planned' });
      expect(resolved.profile?.key).toBe(key);
      expect(resolved.message).toMatch(/is planned: no connector exists for it yet/);
    }
  });

  it('cannot run an unknown provider', () => {
    const resolved = registry.resolve({ providerKey: 'acme_pms', profileVersion: null, sourceType: IntegrationSourceType.PMS });
    expect(resolved).toMatchObject({ executable: false, refusal: 'unknown_provider', profile: null });
    expect(resolved.message).toBe('Unknown provider profile "acme_pms".');
  });

  it('cannot run a version the registry does not hold', () => {
    const resolved = registry.resolve({ providerKey: 'custom_pms', profileVersion: 7, sourceType: IntegrationSourceType.PMS });
    expect(resolved).toMatchObject({ executable: false, refusal: 'unknown_version', profile: null });
    expect(resolved.message).toMatch(/Generic REST API.*no version 7/);
  });

  it('binds the built-in Manual source by its type (nothing to run) and the test source by its type (the mock engine), whatever else the row says', () => {
    expect(registry.resolve({ providerKey: 'custom_pms', sourceType: IntegrationSourceType.INTERNAL_MANUAL })).toMatchObject({ executable: false, refusal: 'no_connector' });
    const mock = registry.resolve({ providerKey: null, sourceType: IntegrationSourceType.TEST_MOCK });
    expect(mock).toMatchObject({ executable: true });
    expect(mock.profile?.connector).toBe(PROFILE_CONNECTOR.MOCK);
  });

  it('treats a blank provider key as none', () => {
    expect(registry.resolve({ providerKey: '   ', profileVersion: null, sourceType: IntegrationSourceType.CRM }).profile?.key).toBe(DEFAULT_PROVIDER_KEY);
  });

  it('registers a new source against the newest version', () => {
    expect(registry.forRegistration('custom_pms')).toMatchObject({ executable: true, version: 1, legacy: false });
    expect(registry.forRegistration(null).profile?.key).toBe(DEFAULT_PROVIDER_KEY);
    expect(registry.forRegistration('salesforce_crm')).toMatchObject({ executable: false, refusal: 'planned' });
    expect(registry.forRegistration('nope')).toMatchObject({ executable: false, refusal: 'unknown_provider' });
  });

  it('summarizes what a source response carries, for a runnable, a planned and an unknown provider alike, with the system category of the SOURCE', () => {
    expect(registry.summarize({ providerKey: 'custom_pms', profileVersion: 1, sourceType: IntegrationSourceType.PMS })).toEqual({
      key: 'custom_pms', version: 1, name: 'Generic REST API', category: 'pms', categoryLabel: 'Property Management System', status: 'implemented', statusLabel: 'Implemented', executable: true, message: null, legacy: false,
    });
    expect(registry.summarize({ providerKey: null, profileVersion: null, sourceType: IntegrationSourceType.OTHER_EXTERNAL })).toMatchObject({
      key: null, name: 'Generic REST API', category: 'other_external', categoryLabel: 'Other', status: 'implemented', executable: true, legacy: true,
    });
    expect(registry.summarize({ providerKey: 'sap_erp', profileVersion: null, sourceType: IntegrationSourceType.ERP })).toMatchObject({
      key: 'sap_erp', name: 'SAP', category: 'erp', categoryLabel: 'Enterprise Resource Planning', status: 'planned', statusLabel: 'Planned', executable: false,
    });
    expect(registry.summarize({ providerKey: 'ghost', profileVersion: null, sourceType: IntegrationSourceType.ERP })).toMatchObject({
      key: 'ghost', name: 'ghost', category: 'erp', categoryLabel: 'Enterprise Resource Planning', status: null, statusLabel: null, executable: false,
    });
  });

  it('reads a source saved before categories existed (its provider key a former template, nothing pinned) as Generic REST API plus its own category, and it still runs', () => {
    expect(registry.summarize({ providerKey: 'custom_pms', profileVersion: null, sourceType: IntegrationSourceType.PMS })).toEqual({
      key: 'custom_pms', version: 1, name: 'Generic REST API', category: 'pms', categoryLabel: 'Property Management System', status: 'implemented', statusLabel: 'Implemented', executable: true, message: null, legacy: true,
    });
    for (const [key, sourceType, categoryLabel] of [
      ['custom_epms', IntegrationSourceType.EPMS, 'Enterprise Property Management System'],
      ['other_erp', IntegrationSourceType.ERP, 'Enterprise Resource Planning'],
      ['other_crm', IntegrationSourceType.CRM, 'Customer Relationship Management'],
      ['generic_rest_api', IntegrationSourceType.OTHER_EXTERNAL, 'Other'],
    ] as const) {
      expect(registry.summarize({ providerKey: key, profileVersion: null, sourceType })).toMatchObject({ name: 'Generic REST API', category: sourceType, categoryLabel, status: 'implemented', executable: true, legacy: true });
    }
  });

  it('says the category of a source that names no provider by the source\u2019s own type, not by the default profile\u2019s ("Other")', () => {
    expect(registry.summarize({ providerKey: null, profileVersion: null, sourceType: IntegrationSourceType.PMS })).toMatchObject({ key: null, name: 'Generic REST API', category: 'pms', categoryLabel: 'Property Management System' });
    expect(registry.summarize({ providerKey: null, profileVersion: null, sourceType: IntegrationSourceType.ERP })).toMatchObject({ key: null, name: 'Generic REST API', category: 'erp', categoryLabel: 'Enterprise Resource Planning' });
  });

  it('falls back to the profile\u2019s category when the subject carries no type, and to none when there is neither a type nor a profile', () => {
    expect(registry.summarize({ providerKey: 'other_crm' })).toMatchObject({ category: 'crm', categoryLabel: 'Customer Relationship Management' });
    expect(registry.summarize({})).toMatchObject({ key: null, name: 'Generic REST API', category: 'other_external', categoryLabel: 'Other' });
    expect(registry.summarize({ providerKey: 'ghost' })).toMatchObject({ name: 'ghost', category: null, categoryLabel: null });
    expect(registry.summarize({ providerKey: null, sourceType: IntegrationSourceType.INTERNAL_MANUAL })).toMatchObject({ name: 'Manual (CCB Admin)', category: 'internal_manual', categoryLabel: 'Manual', executable: false });
  });

  it('names a source that names no provider after the default profile even when the version it runs on is no longer in the registry (never "Other")', () => {
    const generic = profileOf('generic_rest_api');
    generic.version = 2;
    const withoutV1 = new ProviderProfileRegistry([...BUILT_IN_PROVIDER_PROFILES.filter((profile) => profile.key !== 'generic_rest_api').map(clone), generic]);

    expect(withoutV1.summarize({ providerKey: null, profileVersion: null, sourceType: IntegrationSourceType.PMS })).toMatchObject({
      key: null, version: 1, name: 'Generic REST API', category: 'pms', categoryLabel: 'Property Management System', status: null, executable: false,
    });
  });
});

describe('ProviderProfileRegistry — versioning', () => {
  /** Version 2 of the custom_pms profile reads its answer differently; version 1 is the original contract. */
  const v2 = (): ProviderProfile => {
    const next = profileOf('custom_pms');
    next.version = 2;
    next.entities = { [MappedEntityType.COMMUNITY]: { ...ccbContractEntity(), path: '/v2/communities', response: { ...ccbContractEntity().response, recordsPath: 'data.items' } } };
    next.defaults = { entities: [MappedEntityType.COMMUNITY] };
    return next;
  };
  const registry = () => new ProviderProfileRegistry([...BUILT_IN_PROVIDER_PROFILES.map(clone), v2()]);

  it('keeps every version, and offers the newest in the catalog', () => {
    const r = registry();
    expect(r.versions('custom_pms')).toEqual([1, 2]);
    expect(r.latest('custom_pms')?.version).toBe(2);
    expect(r.listed().find((profile) => profile.key === 'custom_pms')?.version).toBe(2);
    expect(r.get('custom_pms', 1)?.entities.communities?.path).toBe('');
    expect(r.get('custom_pms', 2)?.entities.communities?.path).toBe('/v2/communities');
  });

  it('keeps a source that predates profiles (nothing pinned) on version 1 however many versions are added later', () => {
    const resolved = registry().resolve({ providerKey: 'custom_pms', profileVersion: null, sourceType: IntegrationSourceType.PMS });
    expect(resolved.version).toBe(1);
    expect(resolved.profile?.entities.communities?.path).toBe('');
    expect(resolved.legacy).toBe(true);
  });

  it('keeps a source pinned to version 1 on version 1, and one pinned to version 2 on version 2', () => {
    const r = registry();
    expect(r.resolve({ providerKey: 'custom_pms', profileVersion: 1, sourceType: IntegrationSourceType.PMS }).profile?.entities.communities?.path).toBe('');
    expect(r.resolve({ providerKey: 'custom_pms', profileVersion: 2, sourceType: IntegrationSourceType.PMS }).profile?.entities.communities?.path).toBe('/v2/communities');
  });

  it('registers a NEW source against the newest version, and refuses a pin the registry does not hold', () => {
    const r = registry();
    expect(r.forRegistration('custom_pms')).toMatchObject({ version: 2, executable: true });
    expect(r.resolve({ providerKey: 'custom_pms', profileVersion: 3, sourceType: IntegrationSourceType.PMS })).toMatchObject({ executable: false, refusal: 'unknown_version' });
  });

  it('does not let a later version change what the older one supplies', () => {
    const r = registry();
    expect(Object.keys(r.get('custom_pms', 1)?.entities ?? {})).toHaveLength(5);
    expect(Object.keys(r.get('custom_pms', 2)?.entities ?? {})).toEqual(['communities']);
  });
});

describe('ProviderProfileRegistry — a malformed registry stops start-up, with the profile named', () => {
  const build = (mutate: (profiles: ProviderProfile[]) => void): (() => ProviderProfileRegistry) => {
    const profiles = BUILT_IN_PROVIDER_PROFILES.map(clone);
    mutate(profiles);
    return () => new ProviderProfileRegistry(profiles);
  };

  it('refuses a profile defined twice', () => {
    expect(build((p) => p.push(clone(p[1])))).toThrow(/custom_pms@1: defined twice/);
  });

  it('refuses a registry without the default profile', () => {
    expect(build((p) => p.splice(0, 1))).toThrow(/default profile "generic_rest_api" is missing/);
  });

  it('refuses an invalid profile and names it', () => {
    expect(build((p) => (p[1].entities.communities!.path = 'no-leading-slash'))).toThrow(/custom_pms@1: entity "communities": the path must start with "\/"/);
  });

  describe('system categories (categoryOf)', () => {
    const named = (profiles: ProviderProfile[], key: string): ProviderProfile => profiles.find((profile) => profile.key === key) as ProviderProfile;

    it('refuses a category of a profile that is not in the registry', () => {
      expect(build((p) => (named(p, 'custom_pms').categoryOf = 'acme_rest'))).toThrow(/custom_pms@1: categoryOf names "acme_rest", which is not a provider profile/);
    });

    it('refuses a profile that is a category of itself', () => {
      expect(build((p) => (named(p, 'custom_pms').categoryOf = 'custom_pms'))).toThrow(/custom_pms@1: a profile cannot be a system category of itself/);
    });

    it('refuses a category of a category: categories do not nest', () => {
      expect(build((p) => (named(p, 'custom_epms').categoryOf = 'custom_pms'))).toThrow(/custom_epms@1: categoryOf names "custom_pms", which is itself a system category of "generic_rest_api"/);
    });

    it('refuses a category of a connector that cannot run (a planned vendor), and a category that cannot run itself', () => {
      expect(build((p) => (named(p, 'custom_pms').categoryOf = 'sap_erp'))).toThrow(/custom_pms@1: "sap_erp" cannot run, so it cannot have system categories/);
      expect(build((p) => (named(p, 'custom_pms').status = PROFILE_STATUS.PLANNED))).toThrow(/custom_pms@1: a system category must be able to run/);
    });

    it('refuses a category that runs on another connector than the profile it belongs to', () => {
      expect(build((p) => (named(p, 'custom_pms').connector = PROFILE_CONNECTOR.MOCK))).toThrow(/custom_pms@1: a system category runs on the connector of the profile it belongs to \("generic_rest"\), not on "mock"/);
    });

    it('refuses two categories of one connector that classify the same kind of system, and one that classifies the same kind as the connector itself', () => {
      expect(build((p) => (named(p, 'custom_epms').sourceType = IntegrationSourceType.PMS))).toThrow(/custom_epms@1: the system category "pms" is already offered by "custom_pms" among the categories of "generic_rest_api"/);
      expect(build((p) => (named(p, 'other_crm').sourceType = IntegrationSourceType.OTHER_EXTERNAL))).toThrow(/other_crm@1: the system category "other_external" is already offered by "generic_rest_api"/);
    });

    it('reports every problem in the one error', () => {
      const message = (): string => {
        try {
          build((p) => {
            named(p, 'custom_pms').categoryOf = 'acme_rest';
            named(p, 'other_erp').categoryOf = 'other_erp';
          })();
        } catch (error) {
          return (error as Error).message;
        }
        return '';
      };
      expect(message()).toMatch(/^Invalid provider profiles:\n- custom_pms@1: categoryOf names "acme_rest".*\n- other_erp@1: a profile cannot be a system category of itself/);
    });

    it('judges the newest version of each profile only: a broken version 1 that a version 2 has replaced is no problem, a broken version 2 is', () => {
      const v2 = (): ProviderProfile => ({ ...profileOf('custom_pms'), version: 2 });
      const broken = BUILT_IN_PROVIDER_PROFILES.map(clone);
      named(broken, 'custom_pms').categoryOf = 'acme_rest';
      expect(() => new ProviderProfileRegistry([...broken, v2()])).not.toThrow();

      const brokenV2 = v2();
      brokenV2.categoryOf = 'acme_rest';
      expect(() => new ProviderProfileRegistry([...BUILT_IN_PROVIDER_PROFILES.map(clone), brokenV2])).toThrow(/custom_pms@2: categoryOf names "acme_rest"/);
    });
  });
});

describe('ProviderProfileRegistry — system categories: ONE connector, several kinds of system', () => {
  const registry = new ProviderProfileRegistry();
  const withExtra = (...extra: ProviderProfile[]): ProviderProfileRegistry => new ProviderProfileRegistry([...BUILT_IN_PROVIDER_PROFILES.map(clone), ...extra]);
  const categoryProfile = (key: string, sourceType: IntegrationSourceType, patch: Partial<ProviderProfile> = {}): ProviderProfile => ({ ...profileOf('custom_pms'), key, sourceType, ...patch });
  const keys = (r: ProviderProfileRegistry): string[] => r.categoriesOf('generic_rest_api').map((option) => option.profileKey);

  it('offers the five system categories of Generic REST API in the order PMS, EPMS, ERP, CRM, Other, each with the profile a source of it is bound to, Generic REST API itself being Other', () => {
    expect(registry.categoriesOf('generic_rest_api')).toEqual([
      { category: IntegrationSourceType.PMS, label: 'Property Management System', shortLabel: 'PMS', profileKey: 'custom_pms' },
      { category: IntegrationSourceType.EPMS, label: 'Enterprise Property Management System', shortLabel: 'EPMS', profileKey: 'custom_epms' },
      { category: IntegrationSourceType.ERP, label: 'Enterprise Resource Planning', shortLabel: 'ERP', profileKey: 'other_erp' },
      { category: IntegrationSourceType.CRM, label: 'Customer Relationship Management', shortLabel: 'CRM', profileKey: 'other_crm' },
      { category: IntegrationSourceType.OTHER_EXTERNAL, label: 'Other', shortLabel: 'Other', profileKey: 'generic_rest_api' },
    ]);
  });

  it('offers none for a system category itself, a planned vendor, an internal profile or a key nobody holds: only a connector has categories', () => {
    for (const key of ['custom_pms', 'custom_epms', 'other_erp', 'other_crm', 'salesforce_crm', 'sap_erp', 'oracle_erp', INTERNAL_MANUAL_PROVIDER_KEY, INTERNAL_MOCK_PROVIDER_KEY, 'no_such_provider']) {
      expect(registry.categoriesOf(key)).toEqual([]);
    }
  });

  it('keeps that order whatever order the registry lists the profiles in', () => {
    expect(keys(new ProviderProfileRegistry([...BUILT_IN_PROVIDER_PROFILES].reverse().map(clone)))).toEqual(['custom_pms', 'custom_epms', 'other_erp', 'other_crm', 'generic_rest_api']);
  });

  it('puts a category outside the order after the five, in registry order, and leaves out a profile that is not listed', () => {
    const r = withExtra(
      categoryProfile('acme_mock', IntegrationSourceType.TEST_MOCK),
      categoryProfile('acme_client', IntegrationSourceType.CLIENT),
      categoryProfile('acme_hidden', IntegrationSourceType.INTERNAL_MANUAL, { listed: false }),
    );

    expect(keys(r)).toEqual(['custom_pms', 'custom_epms', 'other_erp', 'other_crm', 'generic_rest_api', 'acme_mock', 'acme_client']);
    expect(r.categoriesOf('generic_rest_api').find((option) => option.profileKey === 'acme_client')).toEqual({ category: IntegrationSourceType.CLIENT, label: 'Client-side system', shortLabel: 'Client', profileKey: 'acme_client' });
  });

  it('is empty unless some LISTED profile names the connector', () => {
    const hidden = BUILT_IN_PROVIDER_PROFILES.map(clone).map((profile) => (profile.categoryOf ? { ...profile, listed: false } : profile));
    expect(new ProviderProfileRegistry(hidden).categoriesOf('generic_rest_api')).toEqual([]);
  });

  it('offers only the NEWEST version of a profile: one whose newest version no longer names the connector stops being one of its categories, and the version a source is pinned to is untouched', () => {
    const standalone = profileOf('custom_pms');
    standalone.version = 2;
    delete standalone.categoryOf;
    const r = withExtra(standalone);

    expect(keys(r)).toEqual(['custom_epms', 'other_erp', 'other_crm', 'generic_rest_api']);
    expect(r.get('custom_pms', 1)?.categoryOf).toBe('generic_rest_api');
  });
});
