import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { currentFieldList, currentFieldMap, currentFieldName, currentOwnershipRules, currentStoredFieldMapping } from './legacy-field-names';

const C = MappedEntityType.COMMUNITY;
const P = MappedEntityType.PROPERTY;
const U = MappedEntityType.UNIT;

describe('legacy field names — a configuration saved before each entity had only its own code reads as today', () => {
  describe('currentFieldName', () => {
    it('`code` is the community\'s communityCode and the property\'s propertyCode — the same columns they have always had', () => {
      expect(currentFieldName(C, 'code')).toBe('communityCode');
      expect(currentFieldName(P, 'code')).toBe('propertyCode');
    });

    it('the retired generic `businessCode` is nothing, for every entity — it is never turned into another field', () => {
      for (const type of Object.values(MappedEntityType)) expect(currentFieldName(type, 'businessCode')).toBeNull();
    });

    it('any other name is itself, and `code` means nothing special to a unit or a meter', () => {
      expect(currentFieldName(C, 'name')).toBe('name');
      expect(currentFieldName(U, 'unitCode')).toBe('unitCode');
      expect(currentFieldName(U, 'code')).toBe('code');
    });
  });

  describe('currentFieldList (an ownership choice)', () => {
    it('renames, drops the retired name, keeps the order and lists nothing twice', () => {
      expect(currentFieldList(C, ['name', 'code', 'businessCode', 'communityCode', 'city'])).toEqual(['name', 'communityCode', 'city']);
    });

    it('an empty list stays empty — "none selected" is a choice of its own; a list of only retired names becomes empty, never "every field"', () => {
      expect(currentFieldList(C, [])).toEqual([]);
      expect(currentFieldList(U, ['businessCode'])).toEqual([]);
    });
  });

  describe('currentOwnershipRules', () => {
    it('keeps the three states apart: an entity that is absent stays absent, an empty list stays empty, a list is read per entity', () => {
      const read = currentOwnershipRules({ communities: ['name', 'code'], properties: [], units: ['businessCode', 'unitNumber'] });
      expect(read).toEqual({ communities: ['name', 'communityCode'], properties: [], units: ['unitNumber'] });
      expect(read).not.toHaveProperty('master_meters');
    });

    it('no rules at all is "not set" (null), not an empty object that would read as a choice', () => {
      expect(currentOwnershipRules(null)).toBeNull();
      expect(currentOwnershipRules(undefined)).toBeNull();
      expect(currentOwnershipRules([])).toBeNull();
    });

    it('never changes the object it was given', () => {
      const stored = { communities: ['name', 'code'] };
      currentOwnershipRules(stored);
      expect(stored).toEqual({ communities: ['name', 'code'] });
    });
  });

  describe('currentFieldMap (provider field → CCB field)', () => {
    it('renames the CCB side, drops a mapping onto the retired field, and keeps a null ("do not map this one")', () => {
      expect(currentFieldMap(P, { pc: 'code', bc: 'businessCode', nm: 'name', off: null })).toEqual({ pc: 'propertyCode', nm: 'name', off: null });
    });
  });

  describe('currentStoredFieldMapping', () => {
    it('reads every per-entity map and every field-rule target as the entity\'s own field', () => {
      const read = currentStoredFieldMapping({
        entities: { communities: { cd: 'code' }, properties: { pc: 'code', old: 'businessCode' } },
        rules: { communities: [{ target: 'code', op: 'x' }, { target: 'businessCode', op: 'y' }, { target: 'name', op: 'z' }] },
      });
      expect(read).toEqual({
        entities: { communities: { cd: 'communityCode' }, properties: { pc: 'propertyCode' } },
        rules: { communities: [{ target: 'communityCode', op: 'x' }, { target: 'name', op: 'z' }] },
      });
    });

    it('a flat map and the `default` map apply to every entity type, so only a mapping onto the retired field is dropped there (`code` is read per entity type when a record is mapped)', () => {
      expect(currentStoredFieldMapping({ cd: 'code', old: 'businessCode', nm: 'name' })).toEqual({ cd: 'code', nm: 'name' });
      expect(currentStoredFieldMapping({ default: { cd: 'code', old: 'businessCode' } })).toEqual({ default: { cd: 'code' } });
    });

    it('anything that is not a mapping is returned as it is', () => {
      expect(currentStoredFieldMapping(null)).toBeNull();
      expect(currentStoredFieldMapping('x')).toBe('x');
    });
  });
});
