import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { definitionFor, entityAvailable } from '../adapters/profile-request';
import { BUILT_IN_PROVIDER_PROFILES } from './built-in-profiles';
import {
  API_STYLE,
  applyConnectorSettings,
  ConnectorSettings,
  effectiveApiStyle,
  effectiveMaxArchivePercent,
  effectiveMissingPolicy,
  effectiveOverlapMs,
  effectivePageSize,
  effectiveTimeoutMs,
  validateConnectorSettings,
  withStyleAuthDefaults,
} from './connector-settings';
import { TABLE_FORMAT_DEFAULTS, TABLE_FORMAT_ENTITY_TYPES, tableFormatEntityDefinition } from './table-format';
import { describeApiStyles } from './provider-profile.descriptor';
import { ProviderProfile } from './provider-profile.types';
import { validateProfile } from './provider-profile.validation';

const GENERIC = BUILT_IN_PROVIDER_PROFILES.find((profile) => profile.key === 'generic_rest_api') as ProviderProfile;
const TABLE: ConnectorSettings = { apiStyle: 'table_based' };

describe('withStyleAuthDefaults — where a table-based API reads its key', () => {
  const keyed = { authType: 'api_key', apiKey: 'k', baseUrl: 'https://api.example.com/rest/v1' };

  it('sends a table-based source’s key in `apikey` when it names no header (the engine’s own X-API-Key would reach such a gateway as no key at all)', () => {
    expect(withStyleAuthDefaults(keyed, TABLE)).toEqual({ ...keyed, apiKeyHeader: 'apikey' });
    expect(withStyleAuthDefaults({ ...keyed, apiKeyHeader: '' }, TABLE).apiKeyHeader).toBe('apikey');
    expect(withStyleAuthDefaults({ ...keyed, apiKeyHeader: '   ' }, TABLE).apiKeyHeader).toBe('apikey');
  });

  it('keeps a header the source names', () => {
    const named = { ...keyed, apiKeyHeader: 'x-gateway-key' };
    expect(withStyleAuthDefaults(named, TABLE)).toBe(named);
  });

  it('changes nothing for the CCB contract, for another method, or for settings that name no style', () => {
    expect(withStyleAuthDefaults(keyed, null)).toBe(keyed);
    expect(withStyleAuthDefaults(keyed, undefined)).toBe(keyed);
    expect(withStyleAuthDefaults(keyed, {})).toBe(keyed);
    expect(withStyleAuthDefaults(keyed, { apiStyle: 'ccb_contract' })).toBe(keyed);
    const bearer = { authType: 'bearer', bearerToken: 't' };
    expect(withStyleAuthDefaults(bearer, TABLE)).toBe(bearer);
    const none = { authType: 'none' };
    expect(withStyleAuthDefaults(none, TABLE)).toBe(none);
  });

  it('never modifies what it was given', () => {
    const original = Object.freeze({ ...keyed });
    expect(() => withStyleAuthDefaults(original, TABLE)).not.toThrow();
    expect('apiKeyHeader' in original).toBe(false);
  });
});

describe('the Table-Based REST API style of a Generic REST source', () => {
  describe('the definitions it reads with', () => {
    it('are legal profile definitions: a profile made of them passes the registry’s own validation', () => {
      const entities = Object.fromEntries(TABLE_FORMAT_ENTITY_TYPES.map((type) => [type, tableFormatEntityDefinition(type)]));
      expect(validateProfile({ ...GENERIC, entities } as ProviderProfile)).toEqual([]);
    });

    it('supply communities, properties, units and the two meter kinds', () => {
      expect(TABLE_FORMAT_ENTITY_TYPES).toEqual([MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY, MappedEntityType.UNIT, MappedEntityType.MASTER_METER, MappedEntityType.SUB_METER]);
      expect(tableFormatEntityDefinition(MappedEntityType.MASTER_METER)).toMatchObject({ method: 'GET', path: '/master_meters', response: { idPath: 'id', keyStyle: 'snake_to_camel' } });
      expect(tableFormatEntityDefinition(MappedEntityType.MASTER_METER)?.response).not.toHaveProperty('parentIdPath');
      expect(tableFormatEntityDefinition(MappedEntityType.SUB_METER)).toMatchObject({ method: 'GET', path: '/sub_meters', response: { parentIdPath: 'master_meter_id' } });
    });

    it('are the conventional table request: table path, stable order, limit / offset paging, the gte. operator on the change time, GET only', () => {
      expect(tableFormatEntityDefinition(MappedEntityType.PROPERTY)).toEqual({
        method: 'GET',
        path: '/properties',
        staticQuery: { select: '*', order: 'id.asc' },
        orderParam: 'order',
        params: { pageSize: { name: 'limit', in: 'query' }, updatedSince: { name: 'updated_at', in: 'query', format: 'iso', valuePrefix: 'gte.', filtersByField: true } },
        pagination: { type: 'offset', offsetParam: { name: 'offset', in: 'query' } },
        response: { recordsPath: '', idPath: 'id', updatedAtPath: 'updated_at', updatedAtFormat: 'iso', parentIdPath: 'community_id', fieldsPath: '', keyStyle: 'snake_to_camel' },
        recordErrors: 'collect',
      });
    });

    it('never share mutable state between calls', () => {
      const a = tableFormatEntityDefinition(MappedEntityType.UNIT)!;
      const b = tableFormatEntityDefinition(MappedEntityType.UNIT)!;
      expect(a).not.toBe(b);
      expect(a.params).not.toBe(b.params);
      expect(a.staticQuery).not.toBe(b.staticQuery);
    });

    it('name the parent column of properties and units, and none for a community', () => {
      expect(TABLE_FORMAT_DEFAULTS[MappedEntityType.COMMUNITY]?.parentIdField).toBeUndefined();
      expect(TABLE_FORMAT_DEFAULTS[MappedEntityType.PROPERTY]?.parentIdField).toBe('community_id');
      expect(TABLE_FORMAT_DEFAULTS[MappedEntityType.UNIT]?.parentIdField).toBe('property_id');
      // a master meter hangs on a property, a sub meter on its master meter — the parents the sync resolves
      expect(TABLE_FORMAT_DEFAULTS[MappedEntityType.MASTER_METER]?.parentIdField).toBeUndefined();
      expect(TABLE_FORMAT_DEFAULTS[MappedEntityType.SUB_METER]?.parentIdField).toBe('master_meter_id');
    });
  });

  describe('which request a source sends', () => {
    it('is the profile’s own (the CCB contract) unless the source says its system is a table API', () => {
      expect(definitionFor(MappedEntityType.UNIT, GENERIC, null).path).toBe('');
      expect(definitionFor(MappedEntityType.UNIT, GENERIC, { pageSize: 50 }).path).toBe('');
      expect(definitionFor(MappedEntityType.UNIT, GENERIC, TABLE).path).toBe('/units');
      expect(effectiveApiStyle(undefined)).toBe(API_STYLE.CCB_CONTRACT);
      expect(effectiveApiStyle({ apiStyle: 'something else' as never })).toBe(API_STYLE.CCB_CONTRACT); // an unreadable stored value never breaks a sync
    });

    it('refuses an entity type the table API does not supply, and says which it does; meters are supplied', () => {
      expect(() => definitionFor('readings' as MappedEntityType, GENERIC, TABLE)).toThrow(/units, master meters and sub meters only, not readings/);
      expect(entityAvailable('readings' as MappedEntityType, GENERIC, TABLE)).toBe(false);
      expect(definitionFor(MappedEntityType.MASTER_METER, GENERIC, TABLE).path).toBe('/master_meters');
      expect(entityAvailable(MappedEntityType.MASTER_METER, GENERIC, TABLE)).toBe(true);
      expect(entityAvailable(MappedEntityType.MASTER_METER, GENERIC, null)).toBe(true); // the CCB contract supplies meters
      expect(entityAvailable(MappedEntityType.UNIT, GENERIC, TABLE)).toBe(true);
    });

    it('lets the source rename the table and the id / updated-at / parent columns and the order; the profile’s definition is never changed', () => {
      const settings: ConnectorSettings = { apiStyle: 'table_based', entities: { units: { table: 'master_units', idField: 'unit_uuid', updatedAtField: 'modified_at', parentIdField: 'building_id', orderBy: 'unit_uuid.asc' } } };
      const def = definitionFor(MappedEntityType.UNIT, GENERIC, settings);
      expect(def).toMatchObject({
        path: '/master_units',
        staticQuery: { order: 'unit_uuid.asc' },
        params: { updatedSince: { name: 'modified_at', valuePrefix: 'gte.' } },
        response: { idPath: 'unit_uuid', updatedAtPath: 'modified_at', parentIdPath: 'building_id' },
      });
      expect(definitionFor(MappedEntityType.UNIT, GENERIC, TABLE).path).toBe('/units'); // untouched
    });

    it('turns the incremental filter off for an entity whose updated-at column is empty', () => {
      const def = applyConnectorSettings(tableFormatEntityDefinition(MappedEntityType.UNIT)!, MappedEntityType.UNIT, { apiStyle: 'table_based', entities: { units: { updatedAtField: '' } } });
      expect(def.params.updatedSince).toBeUndefined();
      expect(def.response.updatedAtPath).toBeUndefined();
    });

    it('ignores a stored name that no longer passes the pattern, rather than breaking a running sync', () => {
      const def = applyConnectorSettings(tableFormatEntityDefinition(MappedEntityType.UNIT)!, MappedEntityType.UNIT, { apiStyle: 'table_based', entities: { units: { table: 'units; drop table x', orderBy: 'id asc' } } });
      expect(def.path).toBe('/units');
      expect(def.staticQuery).toEqual({ select: '*', order: 'id.asc' });
    });
  });

  describe('validateConnectorSettings', () => {
    it('accepts nothing at all, an empty object, and a complete table API configuration', () => {
      expect(validateConnectorSettings(undefined)).toBeUndefined();
      expect(validateConnectorSettings(null)).toBeUndefined();
      expect(validateConnectorSettings({})).toBeUndefined();
      expect(
        validateConnectorSettings({
          apiStyle: 'table_based',
          pageSize: 200,
          requestTimeoutMs: 15000,
          overlapSeconds: 120,
          lifecycle: { missingRecords: 'archive', maxArchivePercent: 40 },
          entities: {
            communities: { table: 'communities', idField: 'id', updatedAtField: 'updated_at', orderBy: 'id.asc', statusField: 'status', inactiveValues: ['closed'], deletedAtField: 'deleted_at' },
            properties: { parentIdField: 'community_id' },
            units: { parentIdField: 'property_id', orderBy: 'updated_at.asc,id.asc' },
          },
        }),
      ).toBeUndefined();
    });

    it.each([
      ['a non-object', 'text', /must be an object/],
      ['an unknown setting', { colour: 'red' }, /Unknown connector setting "colour"/],
      ['an unknown API style', { apiStyle: 'graphql' }, /API style must be/],
      ['a page size that is too small', { pageSize: 5 }, /page size must be a whole number from 10 to 500/],
      ['a page size that is too large', { pageSize: 5000 }, /page size/],
      ['a timeout beyond a minute', { requestTimeoutMs: 120000 }, /timeout must be from 1000 to 60000/],
      ['a negative overlap', { overlapSeconds: -1 }, /overlap/],
      ['an unknown missing-record policy', { lifecycle: { missingRecords: 'delete' } }, /"archive" or "ignore"/],
      ['an archive limit of 0', { lifecycle: { maxArchivePercent: 0 } }, /1 to 100/],
      ['an unknown entity type', { entities: { buildings: {} } }, /not an entity type/],
      ['an unknown per-entity setting', { apiStyle: 'table_based', entities: { units: { colour: 'red' } } }, /Unknown setting "colour" for units/],
      ['a table name with punctuation', { apiStyle: 'table_based', entities: { units: { table: 'units; drop' } } }, /table name for units/],
      ['a column name with a space', { apiStyle: 'table_based', entities: { units: { idField: 'unit id' } } }, /id column for units/],
      ['an order that is not an order', { apiStyle: 'table_based', entities: { units: { orderBy: 'id;desc' } } }, /must look like "id.asc"/],
      ['a list of inactive values that is not words', { entities: { units: { inactiveValues: [1] } } }, /inactive values/],
    ])('refuses %s', (_name, settings, message) => {
      expect(validateConnectorSettings(settings)).toMatch(message);
    });

    it('refuses table and column names unless the source says its system is a table API (against the CCB contract they would do nothing)', () => {
      expect(validateConnectorSettings({ entities: { units: { table: 'units' } } })).toMatch(/only applies to the Table-Based REST API/);
      expect(validateConnectorSettings({ apiStyle: 'ccb_contract', entities: { units: { parentIdField: 'property_id' } } })).toMatch(/only applies to the Table-Based REST API/);
      // status / deleted-at columns and the lifecycle settings mean something in either style
      expect(validateConnectorSettings({ entities: { units: { statusField: 'fields.status', deletedAtField: 'fields.deleted_at' } }, lifecycle: { missingRecords: 'ignore' } })).toBeUndefined();
    });

    it('accepts the table and column names of a meter among the entities of a table API, and still refuses a name that is not an entity type', () => {
      expect(validateConnectorSettings({ apiStyle: 'table_based', entities: { master_meters: { table: 'meters', parentIdField: 'site_id' }, sub_meters: { table: 'sub_meter_rows' } } })).toBeUndefined();
      expect(validateConnectorSettings({ apiStyle: 'table_based', entities: { readings: {} } })).toMatch(/is not an entity type CCB synchronizes/);
    });
  });

  describe('the run settings', () => {
    it('fall back to the engine’s defaults when absent or unusable, and take a valid value', () => {
      expect(effectivePageSize(null, 100)).toBe(100);
      expect(effectivePageSize({ pageSize: 250 }, 100)).toBe(250);
      expect(effectivePageSize({ pageSize: 3 }, 100)).toBe(100);
      expect(effectiveTimeoutMs(undefined, 20000)).toBe(20000);
      expect(effectiveTimeoutMs({ requestTimeoutMs: 30000 }, 20000)).toBe(30000);
      expect(effectiveOverlapMs(null)).toBe(300000);
      expect(effectiveOverlapMs({ overlapSeconds: 0 })).toBe(0);
      expect(effectiveOverlapMs({ overlapSeconds: 60 })).toBe(60000);
      expect(effectiveMissingPolicy(null)).toBe('archive');
      expect(effectiveMissingPolicy({ lifecycle: { missingRecords: 'ignore' } })).toBe('ignore');
      expect(effectiveMaxArchivePercent(null)).toBe(25);
      expect(effectiveMaxArchivePercent({ lifecycle: { maxArchivePercent: 60 } })).toBe(60);
    });
  });

  describe('what the API tells the web (the descriptor)', () => {
    it('offers the styles for a profile of the REST connector, with the conventional names to pre-fill, and none for any other', () => {
      const styles = describeApiStyles(GENERIC);
      expect(styles.map((style) => style.key)).toEqual(['ccb_contract', 'table_based', 'contract_and_tables']);
      const table = styles[1];
      expect(table.entities).toEqual(['communities', 'properties', 'units', 'master_meters', 'sub_meters']);
      expect(table.webhook).toBe(false);
      expect(table.auth).toEqual({ apiKeyHeader: 'apikey', alsoBearer: true });
      expect(table.connectionTest).toEqual({ endpoint: '/communities?select=*&limit=1', method: 'GET', expectedStatusCodes: [200] });
      expect(table.entityDefaults.units).toEqual({ table: 'units', idField: 'id', updatedAtField: 'updated_at', parentIdField: 'property_id', orderBy: 'id.asc' });
      expect(table.entityDefaults.communities?.parentIdField).toBeNull();
      expect(table.entityDefaults.master_meters).toEqual({ table: 'master_meters', idField: 'id', updatedAtField: 'updated_at', parentIdField: null, orderBy: 'id.asc' });
      expect(table.entityDefaults.sub_meters?.parentIdField).toBe('master_meter_id');
      expect(table.contract?.groups.flatMap((group) => group.entityTypes)).toEqual(['communities', 'properties', 'units', 'master_meters', 'sub_meters']);
      expect(styles[0].entities).toEqual(Object.keys(GENERIC.entities)); // the CCB contract keeps its meters
      const planned = BUILT_IN_PROVIDER_PROFILES.find((profile) => profile.key === 'sap_erp') as ProviderProfile;
      expect(describeApiStyles(planned)).toEqual([]);
    });

    it('describes the contract-and-tables style from its metadata: master data through the contract, the meters as lists, and only the lists carry table names', () => {
      const mixed = describeApiStyles(GENERIC)[2];
      expect(mixed.entities).toEqual(['communities', 'properties', 'units', 'master_meters', 'sub_meters']);
      // which entity types are tables is exactly what `entityDefaults` lists — the web needs no other rule
      expect(Object.keys(mixed.entityDefaults)).toEqual(['master_meters', 'sub_meters']);
      expect(mixed.entityDefaults.master_meters).toEqual({ table: 'master_meters', idField: 'id', updatedAtField: 'updated_at', parentIdField: null, orderBy: '' });
      expect(mixed.entityDefaults.sub_meters?.parentIdField).toBe('master_meter_id');
      expect(mixed.auth).toEqual({ apiKeyHeader: 'apikey', alsoBearer: false });
      expect(mixed.connectionTest).toBeNull(); // the root of the address — the profile's own test
      expect(mixed.webhook).toBe(true); // master data takes deliveries; the meters never do (the orchestrator asks the style per entity type)
      // the documented contract: the three master-data types share ONE request (the contract), each meter list has its own
      expect(mixed.contract?.groups.map((group) => group.entityTypes)).toEqual([['communities', 'properties', 'units'], ['master_meters'], ['sub_meters']]);
      const lists = mixed.contract?.groups.slice(1) ?? [];
      expect(lists.map((group) => group.request.url)).toEqual(['{Base URL}/master_meters', '{Base URL}/sub_meters']);
      expect(lists.every((group) => group.pagination.type === 'offset' && group.incremental === null)).toBe(true);
      // identifiers are numeric: the documented answer shows numbers, and says a business code is a field, never the id
      expect(JSON.stringify(mixed.contract?.groups[0].response.example)).toContain('"id":1001');
      expect(mixed.contract?.groups[0].response.fields.find((field) => field.name.endsWith('.id'))?.description).toMatch(/numeric id/);
    });

    it('says no word that reads like a credential (the descriptor is public to every signed-in administrator)', () => {
      expect(JSON.stringify(describeApiStyles(GENERIC))).not.toMatch(/password|secret|token":|apiKey":|authorization/i);
    });
  });
});

describe('the contract-and-tables API style', () => {
  const MIXED: ConnectorSettings = { apiStyle: 'contract_and_tables' };

  it('is a style a source may name, and an unknown one is refused with the list of the known', () => {
    expect(effectiveApiStyle(MIXED)).toBe('contract_and_tables');
    expect(effectiveApiStyle({ apiStyle: 'graphql' as never })).toBe(API_STYLE.CCB_CONTRACT);
    expect(validateConnectorSettings(MIXED)).toBeUndefined();
    expect(validateConnectorSettings({ apiStyle: 'graphql' })).toBe('The API style must be "ccb_contract", "table_based" or "contract_and_tables".');
  });

  it('sends the key in the header the style names, and leaves a header the source names alone', () => {
    const keyed = { authType: 'api_key', apiKey: 'k' };
    expect(withStyleAuthDefaults(keyed, MIXED)).toEqual({ ...keyed, apiKeyHeader: 'apikey' });
    const named = { ...keyed, apiKeyHeader: 'x-gateway-key' };
    expect(withStyleAuthDefaults(named, MIXED)).toBe(named);
  });

  it('reads each entity type the way the style says: master data through the profile’s own request, the meters as lists below the address', () => {
    const community = definitionFor(MappedEntityType.COMMUNITY, GENERIC, MIXED);
    expect(community).toMatchObject({ method: 'GET', path: '', params: { entityType: { name: 'entityType' } }, pagination: { type: 'cursor' }, response: { recordsPath: 'records', idPath: 'id', parentIdPath: 'parentId', idFormat: 'numeric' } });
    const master = definitionFor(MappedEntityType.MASTER_METER, GENERIC, MIXED);
    expect(master).toMatchObject({ method: 'GET', path: '/master_meters', pagination: { type: 'offset', offsetParam: { name: 'offset' } }, response: { recordsPath: '', idPath: 'id', idFormat: 'numeric' } });
    // exactly the two parameters a plain list documents: no select, no order, no change filter
    expect(master.params).toEqual({ pageSize: { name: 'limit', in: 'query' } });
    expect(master.staticQuery ?? {}).toEqual({});
    const sub = definitionFor(MappedEntityType.SUB_METER, GENERIC, MIXED);
    expect(sub.response).toMatchObject({ parentIdPath: 'master_meter_id' });
    expect(sub.response).not.toHaveProperty('unitIdPath');
    expect(sub.response).not.toHaveProperty('propertyIdPath');
    // the profile's own definition is never changed by laying an identity over it
    expect(GENERIC.entities.communities?.response.idFormat).toBeUndefined();
    expect(entityAvailable(MappedEntityType.SUB_METER, GENERIC, MIXED)).toBe(true);
  });

  it('accepts table and column names for the meters, and refuses them for the entity types read through the contract', () => {
    expect(validateConnectorSettings({ ...MIXED, entities: { master_meters: { table: 'meters', parentIdField: 'site_id' }, sub_meters: { orderBy: 'id.asc' } } })).toBeUndefined();
    expect(validateConnectorSettings({ ...MIXED, entities: { communities: { table: 'communities' } } })).toBe(
      'The table setting for communities does not apply: under the Custom API Contract style communities are not read as a table.',
    );
    // the record-status settings mean something for any entity type
    expect(validateConnectorSettings({ ...MIXED, entities: { units: { statusField: 'state' } } })).toBeUndefined();
  });

  it('lays the names a source states over the meter list, and the property stays the sub meter’s own hint', () => {
    const settings: ConnectorSettings = { ...MIXED, entities: { master_meters: { table: 'site_meters', idField: 'meter_id', parentIdField: 'site_id' } } };
    expect(definitionFor(MappedEntityType.MASTER_METER, GENERIC, settings)).toMatchObject({ path: '/site_meters', response: { idPath: 'meter_id', parentIdPath: 'site_id', idFormat: 'numeric' } });
  });
});
