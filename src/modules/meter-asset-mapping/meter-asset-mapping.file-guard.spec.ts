import { deflateRawSync } from 'zlib';
import * as ExcelJS from 'exceljs';
import {
  assertSafeWorkbook,
  MAX_WORKBOOK_PARTS,
  MAX_WORKBOOK_UNCOMPRESSED_BYTES,
  sniffCsv,
  sniffDelimiter,
  sniffEncoding,
} from './meter-asset-mapping.file-guard';
import { detectFormat, parseMappingFile, readColumns } from './meter-asset-mapping.parser';

/** What a provider's file may look like: any common CSV dialect, and no archive that inflates beyond reason. */

describe('sniffing a CSV — nothing about the export format is assumed', () => {
  it('finds the delimiter the header line uses most, outside quotes; a comma when it uses none', () => {
    expect(sniffDelimiter('Master,Property,Sub,Unit')).toBe(',');
    expect(sniffDelimiter('Master;Property;Sub;Unit')).toBe(';');
    expect(sniffDelimiter('Master\tProperty\tSub\tUnit')).toBe('\t');
    expect(sniffDelimiter('Master|Property|Sub|Unit')).toBe('|');
    expect(sniffDelimiter('"Master, No";Property;Sub')).toBe(';'); // the comma inside the quotes is part of a name
    expect(sniffDelimiter('a;b;c,d')).toBe(';'); // the one used most
    expect(sniffDelimiter('Meter')).toBe(',');
    expect(sniffDelimiter('')).toBe(',');
  });

  it('finds the encoding: UTF-8, UTF-16 with its byte-order mark (Excel "Unicode Text"), else the Windows code page', () => {
    expect(sniffEncoding(Buffer.from('Café;Sub', 'utf8'))).toBe('utf-8');
    expect(sniffEncoding(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Meter\tFlat', 'utf16le')]))).toBe('utf-16le');
    expect(sniffEncoding(Buffer.from('Café;Sub', 'latin1'))).toBe('latin1');
    expect(sniffCsv(Buffer.from('Master;Sub\r\nM1;S1', 'utf8'))).toEqual({ encoding: 'utf-8', delimiter: ';' });
  });

  it('reads a semicolon-separated file, a tab-separated one, a Windows-1252 one and an Excel "Unicode Text" one as they were meant', async () => {
    const mapping = { masterMeterReference: 'Master', propertyReference: 'Site', subMeterReference: 'Meter', unitReference: 'Flat' };
    const semicolon = await parseMappingFile(Buffer.from('Master;Site;Meter;Flat;Notes\nM1;P1;S1;U1;x\nM1;P1;S2;U2;y\n'), 'a.csv', mapping);
    expect(semicolon.rows.map((r) => [r.masterMeterReference, r.propertyReference, r.subMeterReference, r.unitReference])).toEqual([['M1', 'P1', 'S1', 'U1'], ['M1', 'P1', 'S2', 'U2']]);
    expect(semicolon.ignoredColumns).toEqual(['Notes']);

    const tabs = await parseMappingFile(Buffer.from('Master\tSite\tMeter\tFlat\nM1\tP1\tS1\tU1\n'), 'a.csv', mapping);
    expect(tabs.rows[0]).toMatchObject({ masterMeterReference: 'M1', propertyReference: 'P1', subMeterReference: 'S1', unitReference: 'U1' });

    // a header with an accented character, saved in the machine's code page: the column name survives and can be mapped
    const windows = await parseMappingFile(Buffer.from('Master;Site;Compteur;Appartement n°\nM1;P1;S1;U1\n', 'latin1'), 'a.csv', {
      masterMeterReference: 'Master',
      propertyReference: 'Site',
      subMeterReference: 'Compteur',
      unitReference: 'Appartement n°',
    });
    expect(windows.rows[0]).toMatchObject({ subMeterReference: 'S1', unitReference: 'U1' });

    const unicodeText = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Master\tSite\tMeter\tFlat\r\nM1\tP1\tS1\tU1\r\n', 'utf16le')]);
    expect(detectFormat('a.csv', unicodeText)).toBe('csv'); // its NUL bytes are not a binary file
    const unicode = await parseMappingFile(unicodeText, 'a.csv', mapping);
    expect(unicode.rows[0]).toMatchObject({ masterMeterReference: 'M1', propertyReference: 'P1', subMeterReference: 'S1', unitReference: 'U1' });

    expect(await readColumns(Buffer.from('A;B;C\n1;2;3\n'), 'x.csv')).toEqual({ columns: ['A', 'B', 'C'], rowCount: 1 });
  });
});

// ── a zip archive built by hand, so a bomb can be as dishonest as an attacker would make it ────────────────────────────────────────────────

interface Part {
  name: string;
  /** The bytes as stored in the archive (already deflated, for method 8). */
  data: Buffer;
  method?: number;
  /** What the directory CLAIMS the part inflates to. */
  declared: number;
  flags?: number;
}

function zip(parts: Part[], options: { zip64?: boolean } = {}): Buffer {
  const chunks: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const part of parts) {
    const name = Buffer.from(part.name);
    const method = part.method ?? 8;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(part.flags ?? 0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(part.data.length, 18);
    local.writeUInt32LE(part.declared, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, part.data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(part.flags ?? 0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(part.data.length, 20);
    central.writeUInt32LE(part.declared, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    directory.push(central, name);
    offset += 30 + name.length + part.data.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(options.zip64 ? 0xffff : parts.length, 8);
  end.writeUInt16LE(options.zip64 ? 0xffff : parts.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, central, end]);
}

const MB = 1024 * 1024;
/** 60 MB of zeros deflates to about 60 KB. */
let sixtyMb: Buffer;
beforeAll(() => {
  sixtyMb = deflateRawSync(Buffer.alloc(60 * MB));
});
const TOO_LARGE = /expands to more than 50 MB/;

describe('assertSafeWorkbook — the archive is inflated under a cap, and only the bytes that really come out count', () => {
  it('lets a real workbook through — and the reader then reads all of its rows', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Installations');
    sheet.addRow(['Meter', 'Flat', 'Master', 'Property']);
    for (let i = 0; i < 3_000; i++) sheet.addRow([`SM-${i}`, `U-${i}`, `MM-${i % 40}`, `P-${i % 7}`]);
    const content = Buffer.from(await workbook.xlsx.writeBuffer());
    expect(() => assertSafeWorkbook(content)).not.toThrow();
    const parsed = await parseMappingFile(content, 'assets.xlsx', { subMeterReference: 'Meter', unitReference: 'Flat', masterMeterReference: 'Master', propertyReference: 'Property' });
    expect(parsed.rows).toHaveLength(3_000);
    expect(parsed.rows[2999]).toMatchObject({ subMeterReference: 'SM-2999', unitReference: 'U-2999', rowRef: 'row 3001' });
  });

  it('refuses a bomb that declares its real size', () => {
    expect(() => assertSafeWorkbook(zip([{ name: 'xl/worksheets/sheet1.xml', data: sixtyMb, declared: 60 * MB }]))).toThrow(TOO_LARGE);
  });

  it('refuses a bomb that LIES about its size: the declared 100 bytes are not believed, the bytes that come out are counted', () => {
    expect(() => assertSafeWorkbook(zip([{ name: 'xl/worksheets/sheet1.xml', data: sixtyMb, declared: 100 }]))).toThrow(TOO_LARGE);
  });

  it('refuses parts that each stay under the cap but together go over it (and parts that all point at the same bytes)', () => {
    const thirtyMb = deflateRawSync(Buffer.alloc(30 * MB));
    expect(() =>
      assertSafeWorkbook(
        zip([
          { name: 'a.xml', data: thirtyMb, declared: 10 },
          { name: 'b.xml', data: thirtyMb, declared: 10 },
        ]),
      ),
    ).toThrow(TOO_LARGE);
  });

  it('refuses a workbook that is zip64, password protected, has an unknown compression method or too many parts', () => {
    const small = deflateRawSync(Buffer.from('<x/>'));
    expect(() => assertSafeWorkbook(zip([{ name: 'a.xml', data: small, declared: 4 }], { zip64: true }))).toThrow(/zip64/);
    expect(() => assertSafeWorkbook(zip([{ name: 'a.xml', data: small, declared: 4, flags: 1 }]))).toThrow(/password protected/);
    expect(() => assertSafeWorkbook(zip([{ name: 'a.xml', data: small, declared: 4, method: 99 }]))).toThrow(/compression method/);
    const many = Array.from({ length: MAX_WORKBOOK_PARTS + 1 }, (_, i) => ({ name: `p${i}.xml`, data: small, declared: 4 }));
    expect(() => assertSafeWorkbook(zip(many))).toThrow(new RegExp(`${MAX_WORKBOOK_PARTS + 1} parts`));
  });

  it('refuses an archive whose directory cannot be read, and a workbook cut short', async () => {
    expect(() => assertSafeWorkbook(Buffer.concat([Buffer.from('PK'), Buffer.alloc(200, 7)]))).toThrow(/damaged/);
    expect(() => assertSafeWorkbook(Buffer.from('PK'))).toThrow(/damaged/);
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('A').addRow(['x']);
    const content = Buffer.from(await workbook.xlsx.writeBuffer());
    expect(() => assertSafeWorkbook(content.subarray(0, Math.floor(content.length / 2)))).toThrow(/damaged/);
    // a part that is not deflate data at all
    expect(() => assertSafeWorkbook(zip([{ name: 'a.xml', data: Buffer.from('not deflate data'), declared: 16 }]))).toThrow(/damaged/);
  });

  it('is the first thing the file reading does with a workbook: a bomb sent as .xlsx is refused with that message, before any reader runs', async () => {
    const bomb = zip([{ name: 'xl/worksheets/sheet1.xml', data: sixtyMb, declared: 100 }]);
    expect(bomb.length).toBeLessThan(MAX_WORKBOOK_UNCOMPRESSED_BYTES / 100); // it is a small file: the size limit alone would let it in
    await expect(parseMappingFile(bomb, 'assets.xlsx', { subMeterReference: 'a', unitReference: 'b' })).rejects.toThrow(TOO_LARGE);
    await expect(readColumns(bomb, 'assets.xlsx')).rejects.toThrow(TOO_LARGE);
  });
});
