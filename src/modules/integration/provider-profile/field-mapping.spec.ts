import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { applyFieldMapping, effectiveFieldMapping, isEntityScoped, validateStoredFieldMapping } from './field-mapping';

const C = MappedEntityType.COMMUNITY;
const P = MappedEntityType.PROPERTY;
const U = MappedEntityType.UNIT;

describe('isEntityScoped — telling the two stored shapes apart', () => {
  it('reads a flat map of text → text as the legacy shape, however it is named', () => {
    expect(isEntityScoped({ property_name: 'name', addr: 'address' })).toBe(false);
    expect(isEntityScoped({ entities: 'name' })).toBe(false); // an external field literally called "entities"
    expect(isEntityScoped({ default: 'name' })).toBe(false); // …or "default"
    expect(isEntityScoped({})).toBe(false);
  });

  it('reads an object under `entities` or `default` as the entity-scoped shape', () => {
    expect(isEntityScoped({ entities: { units: { a: 'unitNumber' } } })).toBe(true);
    expect(isEntityScoped({ default: { a: 'name' } })).toBe(true);
    expect(isEntityScoped({ default: {}, entities: {} })).toBe(true);
  });

  it('is not fooled by null, a list or text', () => {
    for (const value of [null, undefined, [], 'name', 3]) expect(isEntityScoped(value)).toBe(false);
  });
});

describe('effectiveFieldMapping — the map one entity type is read with', () => {
  it('is a legacy flat mapping for every entity type, exactly as saved', () => {
    const stored = { property_name: 'name', addr: 'address' };
    for (const type of Object.values(MappedEntityType)) expect(effectiveFieldMapping(type, stored)).toEqual(stored);
  });

  it('is empty when nothing is stored and the profile gives nothing (the fields then pass through)', () => {
    for (const stored of [null, undefined, {}, [], 'x']) expect(effectiveFieldMapping(C, stored)).toEqual({});
  });

  it('gives each entity type its own map in the entity-scoped shape', () => {
    const stored = { entities: { [C]: { cname: 'name' }, [U]: { unit_no: 'unitNumber' } } };
    expect(effectiveFieldMapping(C, stored)).toEqual({ cname: 'name' });
    expect(effectiveFieldMapping(U, stored)).toEqual({ unit_no: 'unitNumber' });
    expect(effectiveFieldMapping(P, stored)).toEqual({});
  });

  it('lets the source `default` apply to every type, and an entity map override it key by key', () => {
    const stored = { default: { nm: 'name', cd: 'communityCode' }, entities: { [U]: { cd: 'unitType', unit_no: 'unitNumber' } } };
    expect(effectiveFieldMapping(C, stored)).toEqual({ nm: 'name', cd: 'communityCode' });
    expect(effectiveFieldMapping(U, stored)).toEqual({ nm: 'name', cd: 'unitType', unit_no: 'unitNumber' });
  });

  it('lets the source override the PROFILE default key by key, and add its own', () => {
    const profileDefault = { community_name: 'name', community_code: 'communityCode' };
    expect(effectiveFieldMapping(C, undefined, profileDefault)).toEqual(profileDefault);
    expect(effectiveFieldMapping(C, { entities: { [C]: { community_code: 'description', extra: 'city' } } }, profileDefault)).toEqual({ community_name: 'name', community_code: 'description', extra: 'city' });
    // a legacy flat map is a source override too
    expect(effectiveFieldMapping(C, { community_code: 'description' }, profileDefault)).toEqual({ community_name: 'name', community_code: 'description' });
  });

  it('lets a source remove a mapping with null — in its default or in an entity map — and not just blank it', () => {
    const profileDefault = { community_name: 'name', community_code: 'communityCode' };
    expect(effectiveFieldMapping(C, { entities: { [C]: { community_code: null } } }, profileDefault)).toEqual({ community_name: 'name' });
    expect(effectiveFieldMapping(C, { default: { community_code: null } }, profileDefault)).toEqual({ community_name: 'name' });
    expect(effectiveFieldMapping(U, { default: { community_code: null } }, profileDefault)).toEqual({ community_name: 'name' });
  });

  // What the person removed from the mapping must stay removed at every read: the only thing that ever fills a gap is the PROVIDER's own default (and it is switched off by a null, never by leaving it out).
  describe('a mapping the person emptied is not re-seeded', () => {
    const profileDefault = { community_name: 'name', community_code: 'communityCode' };

    it('an explicitly empty mapping ({}) gives exactly what none stored gives — the provider default, and nothing the source once held', () => {
      expect(effectiveFieldMapping(C, {}, profileDefault)).toEqual(profileDefault);
      expect(effectiveFieldMapping(C, null, profileDefault)).toEqual(profileDefault);
      expect(effectiveFieldMapping(C, {}, null)).toEqual({});
    });

    it('a row the source no longer holds does not apply: the rows saved are the rows read', () => {
      const before = { cname: 'name', ccode: 'communityCode' };
      const after = { cname: 'name' }; // ccode was removed and the mapping saved again
      expect(effectiveFieldMapping(C, after)).toEqual({ cname: 'name' });
      expect(effectiveFieldMapping(C, before)).toEqual(before);
    });

    it('a provider default the person switched off (null) stays switched off however often the mapping is read', () => {
      const stored = { entities: { [C]: { community_code: null } } };
      for (let read = 0; read < 3; read++) expect(effectiveFieldMapping(C, stored, profileDefault)).toEqual({ community_name: 'name' });
      // …and it is back only when the marker is taken away, which is the person's choice again
      expect(effectiveFieldMapping(C, {}, profileDefault)).toEqual(profileDefault);
    });
  });

  it('a mapping saved before each entity had only its own code reads as today's names: `code` is a community's communityCode and a property's propertyCode, and one onto the retired `businessCode` is dropped', () => {
    const stored = { community_code: 'code', old_bc: 'businessCode', nm: 'name' };
    expect(effectiveFieldMapping(C, stored)).toEqual({ community_code: 'communityCode', nm: 'name' });
    expect(effectiveFieldMapping(P, stored)).toEqual({ community_code: 'propertyCode', nm: 'name' });
    expect(effectiveFieldMapping(C, { entities: { [C]: { cd: 'code' } } })).toEqual({ cd: 'communityCode' });
    expect(effectiveFieldMapping(P, { entities: { [P]: { pc: 'code' } } })).toEqual({ pc: 'propertyCode' });
  });

  it('is tolerant of whatever is stored: a malformed entry is ignored, never thrown at a running sync', () => {
    expect(effectiveFieldMapping(C, { entities: { [C]: { a: 5, b: '', c: 'name', d: { x: 1 } } } })).toEqual({ c: 'name' });
    expect(effectiveFieldMapping(C, { entities: [] })).toEqual({});
    expect(effectiveFieldMapping(C, { default: 'name', entities: { [C]: 'name' } } as never)).toEqual({});
  });
});

describe('applyFieldMapping — reading a record through a mapping', () => {
  const raw = { property_name: 'Palm Tower', addr: '1 Marina Way', secret_internal: 'x' };

  it('passes the fields through untouched when the mapping is empty (the provider’s field names are CCB’s)', () => {
    expect(applyFieldMapping(raw, {})).toBe(raw);
  });

  it('keeps only the mapped fields, under their CCB names, when there is a mapping', () => {
    expect(applyFieldMapping(raw, { property_name: 'name', addr: 'address' })).toEqual({ name: 'Palm Tower', address: '1 Marina Way' });
  });

  it('skips a mapped field the record does not carry', () => {
    expect(applyFieldMapping(raw, { property_name: 'name', missing: 'city' })).toEqual({ name: 'Palm Tower' });
  });

  it('behaves exactly as the original mapping did for every legacy shape (the compatibility the whole feature rests on)', () => {
    // the pre-profile implementation, verbatim
    const legacy = (fields: Record<string, unknown>, fieldMapping: Record<string, string> | null): Record<string, unknown> => {
      if (!fieldMapping || Object.keys(fieldMapping).length === 0) return fields;
      const mapped: Record<string, unknown> = {};
      for (const [externalKey, ccbKey] of Object.entries(fieldMapping)) if (externalKey in fields) mapped[ccbKey] = fields[externalKey];
      return mapped;
    };
    const cases: Array<Record<string, string> | null> = [null, {}, { property_name: 'name' }, { property_name: 'name', addr: 'address', nothing: 'city' }, { addr: 'name' }];
    for (const stored of cases) for (const type of Object.values(MappedEntityType)) expect(applyFieldMapping(raw, effectiveFieldMapping(type, stored))).toEqual(legacy(raw, stored));
  });
});

describe('validateStoredFieldMapping — what may be stored', () => {
  it('accepts no mapping, an empty one and a legacy flat one', () => {
    expect(validateStoredFieldMapping(undefined)).toBeUndefined();
    expect(validateStoredFieldMapping(null)).toBeUndefined();
    expect(validateStoredFieldMapping({})).toBeUndefined();
    expect(validateStoredFieldMapping({ property_name: 'name', addr: 'address' })).toBeUndefined();
  });

  it('keeps the legacy shape lenient about WHICH CCB field it names (the sync only ever applies owned ones)', () => {
    expect(validateStoredFieldMapping({ a: 'anything_at_all' })).toBeUndefined();
  });

  it('refuses a mapping that is not an object, or whose flat values are not text', () => {
    expect(validateStoredFieldMapping([])).toMatch(/must be an object/);
    expect(validateStoredFieldMapping('x')).toMatch(/must be an object/);
    expect(validateStoredFieldMapping({ a: 5 })).toMatch(/must name a CCB field/);
    expect(validateStoredFieldMapping({ a: '' })).toMatch(/must name a CCB field/);
    expect(validateStoredFieldMapping({ a: null })).toMatch(/must name a CCB field/);
    expect(validateStoredFieldMapping({ '': 'name' })).toMatch(/not a usable external field name/);
  });

  it('accepts an entity-scoped mapping, with null removing a mapping', () => {
    expect(validateStoredFieldMapping({ default: { nm: 'name' }, entities: { [U]: { unit_no: 'unitNumber', old: null } } })).toBeUndefined();
    expect(validateStoredFieldMapping({ entities: {} })).toBeUndefined();
    expect(validateStoredFieldMapping({ default: {} })).toBeUndefined();
  });

  it('holds an entity map to the fields that entity type may own', () => {
    expect(validateStoredFieldMapping({ entities: { [U]: { rent: 'monthlyRent' } } })).toMatch(/"monthlyRent" is not a field a source may own on units/);
    expect(validateStoredFieldMapping({ entities: { [C]: { st: 'status' } } })).toMatch(/not a field a source may own on communities/);
    expect(validateStoredFieldMapping({ entities: { [U]: { unit_no: 'unitNumber' } } })).toBeUndefined();
  });

  it('refuses an unknown entity type, an unknown top-level key and the two shapes mixed', () => {
    expect(validateStoredFieldMapping({ entities: { customers: { a: 'name' } } })).toMatch(/"customers" is not an entity type CCB synchronizes/);
    expect(validateStoredFieldMapping({ entities: {}, extra: 1 })).toMatch(/Unknown field mapping key "extra"/);
    expect(validateStoredFieldMapping({ name: 'name', entities: { [C]: { a: 'name' } } })).toMatch(/Unknown field mapping key "name"/);
    expect(validateStoredFieldMapping({ a: 'name', b: { x: 'y' } })).toMatch(/mixes the flat and the per-entity forms/);
  });

  it('refuses a map that is too large, or not an object', () => {
    const big = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`k${i}`, 'name']));
    expect(validateStoredFieldMapping(big)).toMatch(/too many entries/);
    expect(validateStoredFieldMapping({ entities: { [C]: 'name' } })).toMatch(/must be an object of external field name/);
    expect(validateStoredFieldMapping({ entities: 'x', default: {} })).toMatch(/per-entity mappings must be an object/);
    expect(validateStoredFieldMapping({ default: [] , entities: {} })).toMatch(/default mapping must be an object/);
  });
});
