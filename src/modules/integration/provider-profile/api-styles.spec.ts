import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import {
  acceptsAnyWebhook,
  acceptsWebhook,
  API_STYLE,
  API_STYLE_KEYS,
  API_STYLES,
  apiStyleSpec,
  connectionTestDefaults,
  entityRead,
  isApiStyleKey,
  notSuppliedMessage,
  notSuppliedSyncMessage,
  readOf,
  readsAsTable,
  readsOnlyTables,
  styleEntityDefinition,
  styleHasTables,
  suppliedEntityTypes,
  suppliesText,
  tableDefaultsOf,
} from './api-styles';
import { BUILT_IN_PROVIDER_PROFILES, ccbContractEntity } from './built-in-profiles';
import { ProviderProfile } from './provider-profile.types';
import { validateProfile } from './provider-profile.validation';

const GENERIC = BUILT_IN_PROVIDER_PROFILES.find((profile) => profile.key === 'generic_rest_api') as ProviderProfile;
const { COMMUNITY, PROPERTY, UNIT, MASTER_METER, SUB_METER } = MappedEntityType;
const ALL_FIVE = [COMMUNITY, PROPERTY, UNIT, MASTER_METER, SUB_METER];

const CONTRACT = apiStyleSpec(API_STYLE.CCB_CONTRACT);
const TABLES = apiStyleSpec(API_STYLE.TABLE_BASED);
const MIXED = apiStyleSpec(API_STYLE.CONTRACT_AND_TABLES);

describe('API styles — the provider adapter layer, written as metadata', () => {
  it('is a registry of unique styles; an absent or unknown key is the CCB contract, never an error', () => {
    expect(API_STYLE_KEYS).toEqual(['ccb_contract', 'table_based', 'contract_and_tables']);
    expect(new Set(API_STYLE_KEYS).size).toBe(API_STYLES.length);
    expect(isApiStyleKey('postgrest')).toBe(true);
    expect(isApiStyleKey('graphql')).toBe(false);
    expect(isApiStyleKey(undefined)).toBe(false);
    for (const unreadable of [undefined, null, '', 'graphql', 42, {}]) expect(apiStyleSpec(unreadable).key).toBe(API_STYLE.CCB_CONTRACT);
  });

  it.each(API_STYLES.map((style) => [style.key, style] as const))('every request the %s style makes is a legal profile definition: a profile made of them passes the registry’s own validation', (_key, style) => {
    const entities = Object.fromEntries(suppliedEntityTypes(style, GENERIC).map((type) => [type, styleEntityDefinition(style, type, GENERIC)]));
    expect(Object.keys(entities).length).toBeGreaterThan(0);
    expect(validateProfile({ ...GENERIC, key: 'style_check', entities })).toEqual([]);
  });

  describe('the CCB contract style (the default)', () => {
    it('supplies exactly what the provider profile supplies, each read through the profile’s own request — byte for byte the original contract', () => {
      expect(suppliedEntityTypes(CONTRACT, GENERIC)).toEqual(ALL_FIVE);
      expect(suppliedEntityTypes(CONTRACT, { entities: { [COMMUNITY]: ccbContractEntity() } })).toEqual([COMMUNITY]);
      expect(styleEntityDefinition(CONTRACT, UNIT, GENERIC)).toBe(GENERIC.entities.units); // not even a copy: nothing is laid over it
      expect(styleEntityDefinition(CONTRACT, UNIT)).toEqual(ccbContractEntity()); // no profile: the original contract
      expect(styleEntityDefinition(CONTRACT, UNIT, { entities: {} })).toBeUndefined();
    });

    it('has no tables, no identity rule, no key header and no test of its own, and takes webhook deliveries for everything', () => {
      expect(styleHasTables(CONTRACT)).toBe(false);
      expect(readsOnlyTables(CONTRACT)).toBe(false);
      expect(CONTRACT.identity).toBeUndefined();
      expect(CONTRACT.auth).toBeNull();
      expect(CONTRACT.connectionTest).toBeNull();
      expect(ALL_FIVE.every((type) => acceptsWebhook(CONTRACT, type))).toBe(true);
    });
  });

  describe('the Table-Based REST API style', () => {
    it('reads every entity type it supplies as a table, never through the profile', () => {
      expect(suppliedEntityTypes(TABLES)).toEqual(ALL_FIVE);
      expect(ALL_FIVE.every((type) => readsAsTable(TABLES, type) && readOf(TABLES, type)?.read === 'table')).toBe(true);
      expect(readsOnlyTables(TABLES)).toBe(true);
      // the profile is irrelevant to what a table API supplies
      expect(suppliedEntityTypes(TABLES, { entities: {} })).toEqual(ALL_FIVE);
      expect(styleEntityDefinition(TABLES, MASTER_METER, GENERIC)).toMatchObject({ path: '/master_meters', staticQuery: { select: '*', order: 'id.asc' }, pagination: { type: 'offset' } });
    });

    it('names its key header and its connection test, and takes no webhook delivery', () => {
      expect(TABLES.auth).toEqual({ apiKeyHeader: 'apikey', alsoBearer: true });
      expect(connectionTestDefaults(TABLES, GENERIC)).toEqual({ endpoint: '/communities?select=*&limit=1', method: 'GET', expectedStatusCodes: [200] });
      expect(acceptsAnyWebhook(TABLES)).toBe(false);
    });
  });

  describe('the contract-and-tables style — master data by the contract, the meter inventory as lists', () => {
    it('reads master data through the profile and the meters as tables, entity type by entity type', () => {
      expect([COMMUNITY, PROPERTY, UNIT].map((type) => readOf(MIXED, type)?.read)).toEqual(['profile', 'profile', 'profile']);
      expect([MASTER_METER, SUB_METER].map((type) => readOf(MIXED, type)?.read)).toEqual(['table', 'table']);
      expect(styleHasTables(MIXED)).toBe(true);
      expect(readsOnlyTables(MIXED)).toBe(false);
      expect(suppliedEntityTypes(MIXED, GENERIC)).toEqual(ALL_FIVE);
      // a read through the profile is only as wide as the profile: a profile without properties cannot be asked for them
      expect(suppliedEntityTypes(MIXED, { entities: { [COMMUNITY]: ccbContractEntity() } })).toEqual([COMMUNITY, MASTER_METER, SUB_METER]);
      expect(entityRead(MIXED, PROPERTY, { entities: {} })).toBeUndefined();
    });

    it('asks master data with the contract request and the meters with a plain list request — only the documented parameters', () => {
      expect(styleEntityDefinition(MIXED, COMMUNITY, GENERIC)).toMatchObject({ path: '', params: { entityType: { name: 'entityType' }, pageSize: { name: 'pageSize' }, updatedSince: { name: 'updatedSince' } }, pagination: { type: 'cursor' } });
      const master = styleEntityDefinition(MIXED, MASTER_METER, GENERIC);
      expect(master).toMatchObject({ method: 'GET', path: '/master_meters', pagination: { type: 'offset', offsetParam: { name: 'offset' } }, recordErrors: 'collect' });
      expect(master?.params).toEqual({ pageSize: { name: 'limit', in: 'query' } });
      expect(master?.staticQuery).toBeUndefined();
      expect(styleEntityDefinition(MIXED, SUB_METER, GENERIC)?.response).toEqual(expect.objectContaining({ parentIdPath: 'master_meter_id' }));
      expect(styleEntityDefinition(MIXED, SUB_METER, GENERIC)?.response).not.toHaveProperty('unitIdPath');
      expect(master?.response).not.toHaveProperty('parentIdPath');
    });

    it('identifies every entity type by its numeric id — laid over a COPY: the profile’s own definition is never changed', () => {
      for (const type of ALL_FIVE) expect(styleEntityDefinition(MIXED, type, GENERIC)?.response.idFormat).toBe('numeric');
      expect(GENERIC.entities.communities?.response.idFormat).toBeUndefined();
      expect(styleEntityDefinition(MIXED, COMMUNITY, GENERIC)).not.toBe(GENERIC.entities.communities);
      // the other styles state no identity
      expect(styleEntityDefinition(TABLES, UNIT)?.response.idFormat).toBeUndefined();
    });

    it('sends the key in `apikey`, tests the root of the address (the profile’s own test) and takes webhook deliveries only for master data', () => {
      expect(MIXED.auth).toEqual({ apiKeyHeader: 'apikey', alsoBearer: false });
      expect(connectionTestDefaults(MIXED, GENERIC)).toEqual(GENERIC.connectionTest);
      expect([COMMUNITY, PROPERTY, UNIT].every((type) => acceptsWebhook(MIXED, type))).toBe(true);
      expect([MASTER_METER, SUB_METER].some((type) => acceptsWebhook(MIXED, type))).toBe(false);
      expect(acceptsAnyWebhook(MIXED)).toBe(true);
    });

    it('has conventional names for the meters only', () => {
      expect(tableDefaultsOf(MIXED, COMMUNITY)).toBeUndefined();
      expect(tableDefaultsOf(MIXED, MASTER_METER)).toMatchObject({ table: 'master_meters', idField: 'id' });
      expect(tableDefaultsOf(MIXED, MASTER_METER)?.parentIdField).toBeUndefined();
      expect(tableDefaultsOf(MIXED, SUB_METER)).toMatchObject({ table: 'sub_meters', parentIdField: 'master_meter_id' });
    });
  });

  describe('what is said when an entity type cannot be asked for', () => {
    it('names the style for an entity type the style does not supply, and the profile for one the profile does not', () => {
      expect(suppliesText(TABLES)).toBe('communities, properties, units, master meters and sub meters');
      expect(notSuppliedMessage(CONTRACT, UNIT, { name: 'Acme', entities: {} })).toBe('The provider profile "Acme" does not supply units.');
      expect(notSuppliedMessage(MIXED, PROPERTY, { name: 'Acme', entities: {} })).toBe('The provider profile "Acme" does not supply properties.');
      expect(notSuppliedSyncMessage(CONTRACT, [UNIT], { name: 'Acme', entities: {} })).toBe('The provider "Acme" does not supply units, so it cannot be synchronized.');
    });

    it('draws a style that supplies a few entity types on those', () => {
      const fewer = { ...TABLES, entities: { [COMMUNITY]: TABLES.entities !== 'profile' ? TABLES.entities[COMMUNITY]! : { read: 'profile' as const } } };
      expect(notSuppliedMessage(fewer, UNIT, GENERIC)).toBe('The Table-Based REST API style supplies communities only, not units.');
      expect(notSuppliedSyncMessage(fewer, [UNIT, SUB_METER], GENERIC)).toBe('A source whose system is a Table-Based REST API supplies communities only, so units, sub_meters cannot be synchronized.');
    });
  });
});
