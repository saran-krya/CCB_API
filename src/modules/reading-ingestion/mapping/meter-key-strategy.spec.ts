import { METER_KEY_STRATEGIES, currentMeterKeyStrategy } from './mapping.types';

describe('the meter-key strategy of a reading source', () => {
  it('offers the sub meter code, the serial number, the M-Bus address and registered aliases — and no generic business code', () => {
    expect([...METER_KEY_STRATEGIES]).toEqual(['sub_meter_code', 'serial_number', 'm_bus_address', 'alias']);
  });

  it('a saved `business_code` reads as the sub meter code, and nothing else is guessed', () => {
    expect(currentMeterKeyStrategy('business_code')).toBe('sub_meter_code');
    expect(currentMeterKeyStrategy('sub_meter_code')).toBe('sub_meter_code');
    expect(currentMeterKeyStrategy('alias')).toBe('alias');
    expect(currentMeterKeyStrategy('serial_number')).toBe('serial_number');
    expect(currentMeterKeyStrategy('masterMeterCode')).toBeUndefined();
    expect(currentMeterKeyStrategy('toString')).toBeUndefined();
    expect(currentMeterKeyStrategy(undefined)).toBeUndefined();
    expect(currentMeterKeyStrategy(7)).toBeUndefined();
  });
});
