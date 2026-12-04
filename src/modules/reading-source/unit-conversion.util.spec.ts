import { describeUnitChange, unitSettingsEqual, unitSettingsOf } from './unit-conversion.util';

const mapping = (units: Record<string, unknown>) => ({ units });

describe('unit settings of a mapping', () => {
  it('reads the mode, the default unit and the factors (labels in lower case), ignoring what is not a number', () => {
    expect(unitSettingsOf(mapping({ mode: 'strict', defaultUnit: ' kWh ', conversions: { MWh: 1000, Wh: '0.001', Bad: 'x' } }))).toEqual({
      mode: 'strict',
      defaultUnit: 'kwh',
      conversions: { mwh: 1000, wh: 0.001 },
    });
  });

  it('copes with a source that has no mapping or no unit section', () => {
    expect(unitSettingsOf(null)).toEqual({ mode: null, defaultUnit: null, conversions: {} });
    expect(unitSettingsOf({})).toEqual({ mode: null, defaultUnit: null, conversions: {} });
  });
});

describe('a change of the unit conversion', () => {
  const before = unitSettingsOf(mapping({ mode: 'strict', conversions: { MWh: 1000 } }));

  it('is no change when the same factors are written in another order or case', () => {
    expect(unitSettingsEqual(before, unitSettingsOf(mapping({ mode: 'strict', conversions: { mwh: 1000 } })))).toBe(true);
  });

  it('is a change when a factor, the mode, the default unit or the set of units differs — and says which', () => {
    const after = unitSettingsOf(mapping({ mode: 'strict', defaultUnit: 'MWh', conversions: { MWh: 1, Wh: 0.001 } }));
    expect(unitSettingsEqual(before, after)).toBe(false);
    expect(describeUnitChange(before, after)).toBe('default unit none → mwh; mwh 1000 → 1; added wh = 0.001');
    expect(describeUnitChange(after, before)).toContain('removed wh');
    expect(describeUnitChange(before, unitSettingsOf(mapping({ mode: 'passthrough', conversions: { MWh: 1000 } })))).toBe('mode strict → passthrough');
  });
});
