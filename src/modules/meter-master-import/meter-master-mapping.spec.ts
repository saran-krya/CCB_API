import { RawRecord } from '../reading-ingestion/mapping/mapping.types';
import { normalizeMasterRecords, validateMasterMapping } from './meter-master-mapping';

const csvMapping = (over: Record<string, unknown> = {}) => ({
  version: 1,
  format: 'csv',
  fields: { externalMeterId: { from: 'Meter No' }, serialNumber: { from: 'Serial' }, propertyRef: { from: 'Site' }, unitRef: { from: 'Flat' }, installedAt: { from: 'Installed' }, manufacturer: { from: 'Make' }, model: { from: 'Model' } },
  installedAtFormat: 'DD/MM/YYYY',
  matching: { propertyKey: 'property_code', unitKey: 'unit_number' },
  ...over,
});
const row = (data: Record<string, string>, n = 1): RawRecord => ({ ref: `row ${n}`, data });

describe('the field mapping of a provider\'s meter master data (any provider: nothing is assumed about its names or formats)', () => {
  it('accepts a mapping that names where each field is, and applies the defaults', () => {
    const result = validateMasterMapping(csvMapping());
    expect(result.ok).toBe(true);
    expect(result.config).toMatchObject({ format: 'csv', installedAtFormat: 'DD/MM/YYYY', matching: { propertyKey: 'property_code', unitKey: 'unit_number', unitOnly: true } });
    const minimal = validateMasterMapping({ format: 'json', fields: { externalMeterId: { from: 'id' } } });
    expect(minimal.config).toMatchObject({ installedAtFormat: 'iso', matching: { propertyKey: 'property_code', unitKey: 'unit_number', unitOnly: true } });
  });

  it('refuses what cannot work, naming the setting: no identifier, both from and const, unknown settings, a bad format or date format', () => {
    const issues = (input: unknown) => validateMasterMapping(input).issues.map((i) => i.path);
    expect(issues({ format: 'csv', fields: {} })).toContain('mapping.fields.externalMeterId');
    expect(issues({ format: 'csv', fields: { externalMeterId: { from: '' } } })).toContain('mapping.fields.externalMeterId');
    expect(issues({ format: 'csv', fields: { externalMeterId: { from: 'a', const: 'b' } } })).toContain('mapping.fields.externalMeterId');
    expect(issues({ format: 'csv', fields: { externalMeterId: { from: 'a' }, colour: { from: 'x' } } })).toContain('mapping.fields.colour');
    expect(issues({ format: 'csv', fields: { externalMeterId: { from: 'a' } }, vendor: 'x' })).toContain('mapping.vendor');
    expect(issues({ format: 'pdf', fields: { externalMeterId: { from: 'a' } } })).toContain('mapping.format');
    expect(issues({ format: 'csv', fields: { externalMeterId: { from: 'a' } }, installedAtFormat: 'banana' })).toContain('mapping.installedAtFormat');
    expect(issues('nope')).toEqual(['mapping']);
  });

  it('matching rules: property / unit keys, the optional additional identifier (which needs its field), unit-only matching', () => {
    expect(validateMasterMapping(csvMapping({ matching: { propertyKey: 'property_name', unitKey: 'unit_code', unitOnly: false } })).config?.matching).toMatchObject({ propertyKey: 'property_name', unitKey: 'unit_code', unitOnly: false });
    expect(validateMasterMapping(csvMapping({ matching: { propertyKey: 'zip' } })).issues[0].path).toBe('mapping.matching.propertyKey');
    expect(validateMasterMapping(csvMapping({ matching: { additionalIdentifier: 'sub_meter_code' } })).issues[0].path).toBe('mapping.fields.additionalIdentifier');
    const configured = validateMasterMapping(csvMapping({ fields: { externalMeterId: { from: 'a' }, additionalIdentifier: { from: 'Code' } }, matching: { additionalIdentifier: 'sub_meter_code' } }));
    expect(configured.ok).toBe(true);
    expect(configured.config?.matching.additionalIdentifier).toBe('sub_meter_code');
  });

  it('a mapping saved with the retired generic `business_code` is read as the entity\'s own code, and is written back that way', () => {
    const legacy = validateMasterMapping(csvMapping({ fields: { externalMeterId: { from: 'a' }, additionalIdentifier: { from: 'Code' } }, matching: { propertyKey: 'business_code', unitKey: 'business_code', additionalIdentifier: 'business_code' } }));
    expect(legacy.ok).toBe(true);
    expect(legacy.config?.matching).toMatchObject({ propertyKey: 'property_code', unitKey: 'unit_code', additionalIdentifier: 'sub_meter_code' });
    expect(JSON.stringify(legacy.config)).not.toContain('business_code');
  });
});

describe('reading a provider\'s rows through the mapping', () => {
  const mapping = validateMasterMapping(csvMapping()).config!;

  it('takes each field by the column the mapping names (headers matched ignoring case and spaces), trims it and reads the installation date in the declared format', () => {
    const [r] = normalizeMasterRecords([row({ 'meter no': ' EXT-1 ', Serial: 'sn-001', Site: 'AZR', Flat: '101', Installed: '03/02/2025', Make: 'Acme', Model: 'X1' })], mapping, 'Asia/Dubai');
    expect(r).toMatchObject({ externalMeterId: 'EXT-1', serialNumber: 'sn-001', propertyRef: 'AZR', unitRef: '101', installedAt: '2025-02-03', manufacturer: 'Acme', model: 'X1', recordKey: 'EXT-1', problems: [] });
  });

  it('keeps the row as received, and an empty field is simply absent', () => {
    const [r] = normalizeMasterRecords([row({ 'Meter No': 'E1', Serial: '', Extra: 'kept' })], mapping, 'Asia/Dubai');
    expect(r.serialNumber).toBeNull();
    expect(r.raw).toMatchObject({ 'Meter No': 'E1', Extra: 'kept' });
  });

  it('a row with no identifier, an unreadable date or an over-long field is unusable and says why; the same bad row always has the same key', () => {
    const [noId, badDate, tooLong] = normalizeMasterRecords([row({ Serial: 'S1' }, 1), row({ 'Meter No': 'E2', Installed: '31/31/2025' }, 2), row({ 'Meter No': 'x'.repeat(101) }, 3)], mapping, 'Asia/Dubai');
    expect(noId.problems.join(' ')).toMatch(/identifier is missing/);
    expect(noId.recordKey).toMatch(/^invalid:[0-9a-f]{64}$/);
    expect(badDate.problems.join(' ')).toMatch(/installation date/);
    expect(tooLong.problems.join(' ')).toMatch(/longer than 100/);
    const again = normalizeMasterRecords([row({ Serial: 'S1' }, 9)], mapping, 'Asia/Dubai')[0];
    expect(again.recordKey).toBe(noId.recordKey);
  });

  it('the content hash is the same for the same details and changes when a detail or a matching rule changes (so a changed rule re-evaluates)', () => {
    const data = { 'Meter No': 'E1', Serial: 'S1', Site: 'AZR', Flat: '1' };
    const [a] = normalizeMasterRecords([row(data, 1)], mapping, 'Asia/Dubai');
    const [b] = normalizeMasterRecords([row(data, 7)], mapping, 'Asia/Dubai'); // another row number, same details
    const [c] = normalizeMasterRecords([row({ ...data, Flat: '2' })], mapping, 'Asia/Dubai');
    const other = validateMasterMapping(csvMapping({ matching: { propertyKey: 'property_name', unitKey: 'unit_number' } })).config!;
    const [d] = normalizeMasterRecords([row(data)], other, 'Asia/Dubai');
    expect(a.contentHash).toBe(b.contentHash);
    expect(c.contentHash).not.toBe(a.contentHash);
    expect(d.contentHash).not.toBe(a.contentHash);
  });

  it('JSON and XML records are read by path', () => {
    const json = validateMasterMapping({ format: 'json', recordsPath: 'meters', fields: { externalMeterId: { from: 'device.id' }, serialNumber: { from: 'device.sn' }, unitRef: { const: 'U-1' } } }).config!;
    const [r] = normalizeMasterRecords([{ ref: 'record 1', data: { device: { id: 'D-9', sn: 'SN9' } } }], json, 'Asia/Dubai');
    expect(r).toMatchObject({ externalMeterId: 'D-9', serialNumber: 'SN9', unitRef: 'U-1' });
  });
});
