import { MASTER_METER_SYNC_FIELDS, MeterKind, SUB_METER_SYNC_FIELDS, ownedMeterFields } from './meter-origin.constants';

describe('ownedMeterFields — what one integration source owns of a meter', () => {
  it('a source with no rule for the kind owns every field it may, the meter's own code included', () => {
    expect(ownedMeterFields(MeterKind.MASTER, null)).toEqual([...MASTER_METER_SYNC_FIELDS]);
    expect(ownedMeterFields(MeterKind.SUB, {})).toEqual([...SUB_METER_SYNC_FIELDS]);
    expect(ownedMeterFields(MeterKind.MASTER, { sub_meters: ['meterMake'] })).toEqual([...MASTER_METER_SYNC_FIELDS]); // the other kind's rule is not read
    expect(MASTER_METER_SYNC_FIELDS).toContain('masterMeterCode');
    expect(SUB_METER_SYNC_FIELDS).toContain('subMeterCode');
  });

  it('a code is an ordinary ownable field: a saved rule owns exactly what it names, so one that does not name the code does not own it — nothing is owned implicitly', () => {
    expect(ownedMeterFields(MeterKind.MASTER, { master_meters: ['serialNumber', 'dtuId'] })).toEqual(['serialNumber', 'dtuId']);
    expect(ownedMeterFields(MeterKind.SUB, { sub_meters: ['meterMake'] })).toEqual(['meterMake']);
  });

  it('a rule that names the meter's own code owns it, and never the other kind's; the retired generic businessCode selects nothing', () => {
    expect(ownedMeterFields(MeterKind.MASTER, { master_meters: ['businessCode', 'serialNumber', 'masterMeterCode'] })).toEqual(['masterMeterCode', 'serialNumber']);
    expect(ownedMeterFields(MeterKind.SUB, { sub_meters: ['businessCode', 'subMeterCode', 'serialNumber'] })).toEqual(['subMeterCode', 'serialNumber']);
    expect(MASTER_METER_SYNC_FIELDS).not.toContain('businessCode');
    expect(SUB_METER_SYNC_FIELDS).not.toContain('businessCode');
  });

  it('a rule that names nothing owns nothing — the lock-out locks the code too', () => {
    expect(ownedMeterFields(MeterKind.MASTER, { master_meters: [] })).toEqual([]);
    expect(ownedMeterFields(MeterKind.SUB, { sub_meters: 'meterMake' })).toEqual([]);
  });

  it('never grants a field outside what a source may own', () => {
    expect(ownedMeterFields(MeterKind.SUB, { sub_meters: ['meterMake', 'status', 'unitId'] })).toEqual(['meterMake']);
    // a master meter's code is not a sub meter field, even when a saved rule names it
    expect(ownedMeterFields(MeterKind.SUB, { sub_meters: ['masterMeterCode', 'meterMake'] })).toEqual(['meterMake']);
  });
});
