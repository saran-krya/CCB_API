import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import * as sourceEntityCode from './source-entity-code';
import { applySourceEntityCode, ENTITY_CODE_SLOT, isEntityCodeName } from './source-entity-code';

describe('applySourceEntityCode — the entity-specific code a source gives its record', () => {
  const record = (fields: Record<string, unknown>) => ({ fields });

  it.each([
    [MappedEntityType.COMMUNITY, 'communityCode'],
    [MappedEntityType.PROPERTY, 'propertyCode'],
    [MappedEntityType.UNIT, 'unitCode'],
    [MappedEntityType.MASTER_METER, 'masterMeterCode'],
    [MappedEntityType.SUB_METER, 'subMeterCode'],
  ])('%s: reads fields.%s into the CCB field of the same name, exactly as sent', (entityType, name) => {
    const result = applySourceEntityCode(entityType, { name: 'N' }, record({ name: 'N', [name]: ' AB-12 ' }));

    expect(result).toEqual({ name: 'N', [name]: ' AB-12 ' });
  });

  it('gives every one of the five entities its own slot and nothing else', () => {
    expect(Object.keys(ENTITY_CODE_SLOT).sort()).toEqual(['communities', 'master_meters', 'properties', 'sub_meters', 'units']);
    expect(Object.values(ENTITY_CODE_SLOT).map((slot) => slot.field)).toEqual(['communityCode', 'propertyCode', 'unitCode', 'masterMeterCode', 'subMeterCode']);
    // the CCB field is the provider's own attribute name: nothing is renamed on the way in
    for (const slot of Object.values(ENTITY_CODE_SLOT)) expect(slot.field).toBe(slot.attribute);
  });

  it.each(['unitCode', 'unit_code', 'UnitCode', 'UNIT_CODE', 'unit-code', 'Unit Code'])('finds the attribute under the spelling "%s"', (name) => {
    expect(applySourceEntityCode(MappedEntityType.UNIT, {}, record({ [name]: 'U-1' }))).toEqual({ unitCode: 'U-1' });
  });

  it('leaves a code the field mapping or a field rule already produced alone (the same object comes back)', () => {
    const mapped = { unitCode: 'FROM-MAPPING' };

    expect(applySourceEntityCode(MappedEntityType.UNIT, mapped, record({ unitCode: 'RAW' }))).toBe(mapped);
  });

  it('does not take a blank attribute for a code', () => {
    const mapped = { name: 'N' };

    expect(applySourceEntityCode(MappedEntityType.SUB_METER, mapped, record({ subMeterCode: '   ' }))).toBe(mapped);
    expect(applySourceEntityCode(MappedEntityType.SUB_METER, mapped, record({ subMeterCode: null }))).toBe(mapped);
  });

  it("never reads another kind of record's code, the provider's id, a unit number, a serial number, a bare `code` or the retired generic business code", () => {
    const mapped = {};
    const fields = { propertyCode: 'P-1', businessCode: 'BC-1', business_code: 'BC-2', code: 'C-1', id: 42, unitNumber: '101', serialNumber: 'SN-1' };

    expect(applySourceEntityCode(MappedEntityType.UNIT, mapped, record(fields))).toBe(mapped);
    expect(applySourceEntityCode(MappedEntityType.MASTER_METER, mapped, record(fields))).toBe(mapped);
    expect(applySourceEntityCode(MappedEntityType.SUB_METER, mapped, record(fields))).toBe(mapped);
    expect(applySourceEntityCode(MappedEntityType.COMMUNITY, mapped, record(fields))).toBe(mapped);
    // a property reads its own propertyCode and nothing else of that record
    expect(applySourceEntityCode(MappedEntityType.PROPERTY, {}, record(fields))).toEqual({ propertyCode: 'P-1' });
  });

  it('never touches the record it reads', () => {
    const fields = { unitCode: 'U-1' };

    applySourceEntityCode(MappedEntityType.UNIT, {}, record(fields));

    expect(fields).toEqual({ unitCode: 'U-1' });
  });

  it('has no implicit ownership any more: a code is an ordinary field the ownership rules decide', () => {
    expect(Object.keys(sourceEntityCode)).not.toContain('implicitCodeFields');
  });
});

describe('isEntityCodeName', () => {
  it('knows the attribute in any spelling, for the slot of its own entity only', () => {
    expect(isEntityCodeName('master_meter_code', ENTITY_CODE_SLOT[MappedEntityType.MASTER_METER])).toBe(true);
    expect(isEntityCodeName('subMeterCode', ENTITY_CODE_SLOT[MappedEntityType.MASTER_METER])).toBe(false);
    expect(isEntityCodeName('businessCode', ENTITY_CODE_SLOT[MappedEntityType.UNIT])).toBe(false);
    expect(isEntityCodeName('code', ENTITY_CODE_SLOT[MappedEntityType.COMMUNITY])).toBe(false);
  });
});
