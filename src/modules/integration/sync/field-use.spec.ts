import { FieldUseTally, classifyProviderFields } from './field-use';

const rules = { allowed: new Set(['serialNumber', 'meterMake']), ownable: ['serialNumber', 'meterMake', 'meterModel'], reference: ['unitRef', 'floor'] };

describe('classifyProviderFields — what becomes of each field a provider sends', () => {
  it('with no mapping the fields pass through under their own names: owned → applied, reference → reference, a CCB field the source does not own → ignored, anything else → unmapped', () => {
    const uses = classifyProviderFields({ serialNumber: 'A', unitRef: 'U-1', meterModel: 'M', colour: 'red' }, {}, rules);
    expect(uses.map((u) => [u.field, u.kind])).toEqual([['serialNumber', 'applied'], ['unitRef', 'reference'], ['meterModel', 'ignored'], ['colour', 'unmapped']]);
    expect(uses[2].reason).toMatch(/does not own "meterModel"/);
  });

  it('with a mapping only the mapped fields are read: the rest is unmapped, and a mapping to a field that is not a CCB field is ignored with the CCB name', () => {
    const uses = classifyProviderFields({ sn: 'A', make: 'K', floorNo: 3, junk: 1, weird: 2 }, { sn: 'serialNumber', make: 'meterMake', floorNo: 'floor', weird: 'notAField' }, rules);
    expect(uses.map((u) => [u.field, u.kind, u.ccbField])).toEqual([
      ['sn', 'applied', 'serialNumber'],
      ['make', 'applied', 'meterMake'],
      ['floorNo', 'reference', 'floor'],
      ['junk', 'unmapped', null],
      ['weird', 'ignored', 'notAField'],
    ]);
    expect(uses[3].reason).toMatch(/Not in this source's field mapping/);
  });
});

describe('classifyProviderFields — the entity own code (unitCode, masterMeterCode …)', () => {
  const owning = { allowed: new Set(['unitNumber', 'unitCode']), ownable: ['unitNumber', 'unitCode', 'floorNumber'], reference: [] as string[], entityCode: { attribute: 'unitCode', field: 'unitCode', label: 'Unit code' } };

  it('is read from the record own attribute whatever its spelling and whatever the mapping says, so the report never calls it unread', () => {
    const open = classifyProviderFields({ unit_code: 'U-1', unitNumber: '101' }, {}, owning);
    expect(open.map((u) => [u.field, u.kind, u.ccbField])).toEqual([['unit_code', 'applied', 'unitCode'], ['unitNumber', 'applied', 'unitNumber']]);

    const mapped = classifyProviderFields({ UnitCode: 'U-1', no: '101' }, { no: 'unitNumber' }, owning);
    expect(mapped.map((u) => [u.field, u.kind, u.ccbField])).toEqual([['UnitCode', 'applied', 'unitCode'], ['no', 'applied', 'unitNumber']]);
  });

  it('is read but not written for a source that owns nothing of the entity', () => {
    const [use] = classifyProviderFields({ unitCode: 'U-1' }, {}, { ...owning, allowed: new Set<string>() });
    expect(use).toMatchObject({ kind: 'ignored', ccbField: 'unitCode' });
  });

  it('never reads a retired generic name for the code: `businessCode`, `business_code` and a bare `code` are plain unread fields', () => {
    const uses = classifyProviderFields({ businessCode: 'X', business_code: 'Y', code: 'Z' }, {}, owning);
    expect(uses.map((u) => u.kind)).toEqual(['unmapped', 'unmapped', 'unmapped']);
  });
});

describe('FieldUseTally', () => {
  it('counts the records that carried each field, lists only what is not applied, most-seen first', () => {
    const tally = new FieldUseTally();
    for (let i = 0; i < 3; i++) tally.add(classifyProviderFields({ serialNumber: 'x', colour: 'r', meterModel: 'm' }, {}, rules));
    tally.add(classifyProviderFields({ serialNumber: 'y', colour: 'b' }, {}, rules));
    expect(tally.rows().map((r) => [r.field, r.kind, r.records])).toEqual([['colour', 'unmapped', 4], ['meterModel', 'ignored', 3]]);
  });
});
