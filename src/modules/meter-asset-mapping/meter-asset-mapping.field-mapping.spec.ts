import { BadRequestException } from '@nestjs/common';
import { parseFieldMappingText } from './meter-asset-mapping.controller';
import { detectFormat, parseMappingFile, parseMappingRecords, readColumns, resolveFieldMapping } from './meter-asset-mapping.parser';

/** The provider's column names for the logical fields: read from the multipart text, resolved against the file's columns, and refused with a reason that reaches the user. */
describe('parseFieldMappingText (the multipart field)', () => {
  it('no text is no mapping (each field is then looked for under its own name)', () => {
    expect(parseFieldMappingText(undefined)).toBeUndefined();
    expect(parseFieldMappingText('   ')).toBeUndefined();
  });

  it('reads an object of logical field → column, where null says the file has no such column', () => {
    expect(parseFieldMappingText('{"subMeterReference":"MeterNo","unitReference":"Flat","mappingReference":null}')).toEqual({ subMeterReference: 'MeterNo', unitReference: 'Flat', mappingReference: null });
  });

  it('refuses malformed text, a non-object, an unknown field and a non-text column — with a message the global filter keeps (it rewrites anything that says "is not valid JSON")', () => {
    const messages = ['{nope', '[1,2]', '"text"', '{"colour":"X"}', '{"subMeterReference":5}'].map((text) => {
      try {
        parseFieldMappingText(text);
      } catch (error) {
        expect(error).toBeInstanceOf(BadRequestException);
        return (error as BadRequestException).message;
      }
      throw new Error(`${text} was accepted`);
    });
    expect(messages[0]).toMatch(/could not be read/);
    expect(messages[3]).toMatch(/Unknown field "colour"/);
    expect(messages[4]).toMatch(/must be text/);
    for (const message of messages) expect(message).not.toMatch(/is not valid JSON|in JSON at position|Unexpected token/i);
  });
});

describe('resolveFieldMapping', () => {
  const columns = ['Master', 'Site', 'Meter', 'Flat', 'Id'];
  const four = { masterMeterReference: ' master ', propertyReference: 'SITE', subMeterReference: ' meter ', unitReference: 'FLAT' };

  it('finds a mapped column whatever its case or spacing, and falls back to a field\'s own name only when the field was not mentioned at all', () => {
    expect(resolveFieldMapping(four, columns)).toMatchObject({ masterMeterReference: 'Master', propertyReference: 'Site', subMeterReference: 'Meter', unitReference: 'Flat', mappingReference: null });
    const own = ['masterMeterReference', 'propertyReference', 'subMeterReference', 'unitReference', 'mappingReference'];
    expect(resolveFieldMapping(undefined, own)).toMatchObject({ masterMeterReference: 'masterMeterReference', subMeterReference: 'subMeterReference', mappingReference: 'mappingReference' });
    // the optional mapping id stated as "none" is none, even though a column bears its name
    expect(resolveFieldMapping({ ...four, mappingReference: null }, [...columns, 'mappingReference']).mappingReference).toBeNull();
  });

  it('finds the template\'s own columns when the field is not mentioned at all — whatever their case — and not when it is stated as "none"', () => {
    const template = ['master meter code', 'PROPERTY CODE', 'Sub Meter Code', 'Unit Code'];
    expect(resolveFieldMapping(undefined, template)).toMatchObject({ masterMeterReference: 'master meter code', propertyReference: 'PROPERTY CODE', subMeterReference: 'Sub Meter Code', unitReference: 'Unit Code', mappingReference: null });
    expect(() => resolveFieldMapping({ unitReference: null }, template)).toThrow(/no column for Unit Code\./);
  });

  it('needs a column for EACH of the four references — the optional mapping id aside — and names the ones missing, in the words of the template', () => {
    expect(() => resolveFieldMapping({ propertyReference: 'Site', unitReference: 'Flat' }, columns)).toThrow(
      'The file has no column for Master Meter Code, Sub Meter Code. An asset register needs all four columns: Master Meter Code, Property Code, Sub Meter Code, Unit Code.',
    );
    expect(() => resolveFieldMapping({ ...four, unitReference: null }, columns)).toThrow(/no column for Unit Code\./);
    // stated as "none" counts as missing even though a column bears the field's own name
    expect(() => resolveFieldMapping({ ...four, masterMeterReference: null }, [...columns, 'masterMeterReference'])).toThrow(/no column for Master Meter Code\./);
    expect(() => resolveFieldMapping(undefined, columns)).toThrow(/no column for Master Meter Code, Property Code, Sub Meter Code, Unit Code\./);
    expect(() => resolveFieldMapping({ masterMeterReference: 'Master', propertyReference: 'Site', subMeterReference: 'Meter' }, columns)).toThrow(/no column for Unit Code\./);
  });

  it('refuses a column the file lacks (listing the ones it has) and one column for two fields', () => {
    expect(() => resolveFieldMapping({ ...four, subMeterReference: 'Nope' }, columns)).toThrow(/not in the file.*Master, Site, Meter, Flat, Id/);
    expect(() => resolveFieldMapping({ ...four, unitReference: 'Meter' }, columns)).toThrow(/two fields/);
  });
});

describe('the file and the posted records', () => {
  const csv = (text: string) => Buffer.from(text);

  const fourColumns = { masterMeterReference: 'Master', propertyReference: 'Site', subMeterReference: 'Meter', unitReference: 'Flat' };

  it('reads a CSV through the mapping: trims, skips blank rows, counts the sheet\'s rows from the header, reports the columns it did not use', async () => {
    const parsed = await parseMappingFile(csv('Master,Site,Meter,Flat,Notes\n M1 , P1 , S1 , U1 ,x\n,,,,\nM1,P1,S2,U2,y\n'), 'a.csv', fourColumns);
    expect(parsed.rows.map((r) => [r.rowRef, r.masterMeterReference, r.propertyReference, r.subMeterReference, r.unitReference])).toEqual([
      ['row 2', 'M1', 'P1', 'S1', 'U1'],
      ['row 4', 'M1', 'P1', 'S2', 'U2'],
    ]);
    expect(parsed.ignoredColumns).toEqual(['Notes']);
  });

  it('keeps a row with a value missing, with that value null — the matching engine rejects it with a message of its own, the other rows still import', async () => {
    const parsed = await parseMappingFile(csv('Master,Site,Meter,Flat\nM1,P1,S1,U1\nM1,,S2,U2\nM1,P1,S3,\n'), 'a.csv', fourColumns);
    expect(parsed.rows.map((r) => [r.rowRef, r.propertyReference, r.unitReference])).toEqual([['row 2', 'P1', 'U1'], ['row 3', null, 'U2'], ['row 4', 'P1', null]]);
  });

  it('refuses a file that lacks one of the four columns, whatever its rows hold', async () => {
    await expect(parseMappingFile(csv('Master,Meter,Flat\nM1,S1,U1\n'), 'a.csv', { masterMeterReference: 'Master', subMeterReference: 'Meter', unitReference: 'Flat' })).rejects.toThrow(/no column for Property Code\./);
  });

  it('answers the column names and row count of a file without needing a mapping', async () => {
    expect(await readColumns(csv('A,B\n1,2\n3,4'), 'x.csv')).toEqual({ columns: ['A', 'B'], rowCount: 2 });
  });

  it('refuses a file that cannot be one: empty, wrong extension, a zip under a .csv name, a header without rows', async () => {
    expect(() => detectFormat('a.csv', Buffer.alloc(0))).toThrow(/empty/);
    expect(() => detectFormat('a.pdf', csv('x'))).toThrow(/Unsupported file format/);
    expect(() => detectFormat('a.csv', Buffer.from([0x50, 0x4b, 3, 4]))).toThrow(/not a text file/);
    await expect(parseMappingFile(csv('Meter,Flat'), 'a.csv', { subMeterReference: 'Meter', unitReference: 'Flat' })).rejects.toThrow(/header but no rows/);
  });

  it('reads posted records through the same mapping, and refuses a record that is not a flat object', () => {
    const keys = { masterMeterReference: 'm', propertyReference: 'p', subMeterReference: 's', unitReference: 'u' };
    const parsed = parseMappingRecords([{ m: 'M1', p: 'P1', s: 'S1', u: 'U1' }, { m: 'M1', p: 'P1', s: 'S2' }], keys);
    expect(parsed.rows.map((r) => [r.rowRef, r.subMeterReference, r.unitReference])).toEqual([['record 1', 'S1', 'U1'], ['record 2', 'S2', null]]);
    expect(() => parseMappingRecords(['text'], keys)).toThrow(/not an object/);
    expect(() => parseMappingRecords([{ m: 'M', p: 'P', s: { nested: 1 }, u: 'U' }], keys)).toThrow(/text or a number/);
  });
});
