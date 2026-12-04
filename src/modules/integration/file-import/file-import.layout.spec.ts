import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { FileImportService } from './file-import.service';
import { effectiveFileLayout, fileSelectorsFor, normalizeColumnName, normalizeRow, readFileRows, validateFileImportSettings } from './file-import.layout';
import { detectImportFormat, readImportFile } from './file-import.parser';

const UNIT = MappedEntityType.UNIT;
const COMMUNITY = MappedEntityType.COMMUNITY;
const SUB = MappedEntityType.SUB_METER;
const MASTER = MappedEntityType.MASTER_METER;

describe('file import — the column layout', () => {
  it('compares column names ignoring case, spaces and punctuation', () => {
    expect(normalizeColumnName('Community ID')).toBe('community_id');
    expect(normalizeColumnName('  COMMUNITY-ID ')).toBe('community_id');
    expect(normalizeColumnName('community_id')).toBe('community_id');
    expect(normalizeColumnName('---')).toBe('');
  });

  it('uses the conventional names where the source states nothing — a master meter has no parent column', () => {
    expect(effectiveFileLayout(null, UNIT)).toMatchObject({ idField: 'id', parentIdField: 'property_id', updatedAtField: 'updated_at' });
    expect(effectiveFileLayout(null, SUB)).toMatchObject({ parentIdField: 'master_meter_id' });
    expect(effectiveFileLayout(null, MASTER).parentIdField).toBeUndefined();
    expect(effectiveFileLayout(null, COMMUNITY).parentIdField).toBeUndefined();
  });

  it('takes what the source states, normalised', () => {
    const layout = effectiveFileLayout({ entities: { [UNIT]: { idField: 'Unit Code', parentIdField: 'Property Code', aliasField: 'Row Key' } } }, UNIT);
    expect(layout).toMatchObject({ idField: 'unit_code', parentIdField: 'property_code', aliasField: 'row_key', updatedAtField: 'updated_at' });
  });

  it('refuses settings that are not column names, and anything that is not a file setting (no host, no API style, no schedule)', () => {
    expect(validateFileImportSettings(null)).toBeUndefined();
    expect(validateFileImportSettings({ entities: { units: { idField: 'Unit Code', inactiveValues: ['closed'] } } })).toBeUndefined();
    expect(validateFileImportSettings({ apiStyle: 'table_based' })).toMatch(/not a setting of a source that imports files/);
    expect(validateFileImportSettings({ pageSize: 50 })).toMatch(/not a setting/);
    expect(validateFileImportSettings({ entities: { widgets: {} } })).toMatch(/not an entity type/);
    expect(validateFileImportSettings({ entities: { units: { table: 'units' } } })).toMatch(/Unknown setting "table"/);
    expect(validateFileImportSettings({ entities: { units: { idField: '   ' } } })).toMatch(/must be a column name/);
    expect(validateFileImportSettings({ entities: { units: { idField: '---' } } })).toMatch(/must be a column name/);
    expect(validateFileImportSettings({ entities: { units: { inactiveValues: 'closed' } } })).toMatch(/short list of words/);
  });

  it('builds the selectors a REST answer is read with', () => {
    const selectors = fileSelectorsFor({ entities: { [UNIT]: { statusField: 'State', inactiveValues: ['Closed'] } } }, UNIT);
    expect(selectors).toMatchObject({ idPath: 'id', parentIdPath: 'property_id', updatedAtPath: 'updated_at', keyStyle: 'snake_to_camel', statusPath: 'state', inactiveValues: ['closed'] });
  });
});

describe('file import — rows become records', () => {
  const rows = (...data: Array<Record<string, string>>) => data.map((row, index) => ({ ref: `row ${index + 2}`, data: row }));

  it('drops blank cells (a blank is "not sent") and keeps the first of two columns that normalise alike', () => {
    expect(normalizeRow({ 'Unit Number': ' 101 ', Notes: '', 'unit_number': 'x' })).toEqual({ unit_number: ' 101 ' });
  });

  it('reads a row with the id, the parent in the same source, the alias and the fields — a snake_case column is also offered camel-case', () => {
    const { records, invalid } = readFileRows(rows({ ID: 'U-1', 'Property ID': 'P-1', unit_number: '101', floor_number: '1' }), UNIT, { entities: { units: { aliasField: 'row_key' } } });
    expect(invalid).toEqual([]);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ externalId: 'U-1', parentExternalId: 'P-1', sourceRow: 'row 2' });
    expect(records[0].fields).toMatchObject({ unit_number: '101', unitNumber: '101', floorNumber: '1' });
  });

  it('reports a row with no id by its row number — never dropped — and skips a row with nothing in it', () => {
    const { records, invalid } = readFileRows(rows({ unit_number: '101' }, { id: '', unit_number: '' }, { id: 'U-2', property_id: 'P-1' }), UNIT, null);
    expect(records.map((record) => record.externalId)).toEqual(['U-2']);
    expect(invalid).toEqual([expect.objectContaining({ row: 'row 2', externalId: null, message: expect.stringContaining('No id') })]);
  });

  it('reads a status column as the record\'s standing at the source', () => {
    const { records } = readFileRows(rows({ id: 'U-1', property_id: 'P-1', status: 'Closed' }), UNIT, { entities: { units: { statusField: 'status', inactiveValues: ['closed'] } } });
    expect(records[0].sourceState).toMatchObject({ inactive: true, deleted: false });
  });

  it('a master meter row carries no parent whatever column it has', () => {
    const { records } = readFileRows(rows({ id: 'MM-1', serial_number: 'S1', property_id: 'P-9' }), MASTER, null);
    expect(records[0].parentExternalId).toBeUndefined();
    expect(records[0].fields).toMatchObject({ serialNumber: 'S1' });
  });
});

describe('file import — the file itself', () => {
  const csv = (text: string) => Buffer.from(text, 'utf8');

  it('reads a CSV with its header, counting rows from the header (row 1) and detecting a semicolon delimiter', async () => {
    const parsed = await readImportFile(csv('id;name\nC-1;Alpha\nC-2;Beta\n'), 'communities.csv');
    expect(parsed.map((row) => [row.ref, row.data.id, row.data.name])).toEqual([['row 2', 'C-1', 'Alpha'], ['row 3', 'C-2', 'Beta']]);
  });

  it('refuses an empty file, a header with no rows, an unknown kind and a binary file under a text name', async () => {
    expect(() => detectImportFormat('a.csv', Buffer.alloc(0))).toThrow(/empty/);
    await expect(readImportFile(csv('id,name\n'), 'a.csv')).rejects.toThrow(/no rows/);
    expect(() => detectImportFormat('a.pdf', csv('x'))).toThrow(/Unsupported file format/);
    expect(() => detectImportFormat('a.csv', Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toThrow(/not a text file/);
    expect(() => detectImportFormat('a.xlsx', csv('id,name'))).toThrow(/not an Excel workbook/);
  });

  it('refuses a file larger than the limit', () => {
    expect(() => detectImportFormat('a.csv', Buffer.alloc(10 * 1024 * 1024 + 1, 65))).toThrow(/larger than 10 MB/);
  });

  it('says once, with the columns it does have, when the file has no id column at all', async () => {
    const sources = { findOne: jest.fn(async () => ({ id: 1, ingestionMethod: 'file', enabled: true, supportedEntities: ['communities'], connectorSettings: null })) };
    const service = new FileImportService(sources as never, {} as never);
    await expect(service.read(1, COMMUNITY, { originalname: 'c.csv', buffer: csv('code,name\nA,Alpha\n') })).rejects.toThrow(/no "id" column.*code, name/);
  });

  it('refuses an upload for a source that is read from its API, a disabled source and an entity type the source does not import', async () => {
    const make = (source: Record<string, unknown>) => new FileImportService({ findOne: jest.fn(async () => ({ id: 1, ...source })) } as never, {} as never);
    const file = { originalname: 'c.csv', buffer: csv('id,name\nC-1,A\n') };
    await expect(make({ ingestionMethod: 'api', enabled: true, supportedEntities: ['communities'] }).read(1, COMMUNITY, file)).rejects.toThrow(/read from its API/);
    await expect(make({ ingestionMethod: 'file', enabled: false, supportedEntities: ['communities'] }).read(1, COMMUNITY, file)).rejects.toThrow(/disabled/);
    await expect(make({ ingestionMethod: 'file', enabled: true, supportedEntities: ['units'] }).read(1, COMMUNITY, file)).rejects.toThrow(/not set up to import/);
    await expect(make({ ingestionMethod: 'file', enabled: true, supportedEntities: ['communities'] }).read(1, COMMUNITY, undefined)).rejects.toThrow(/"file" field/);
  });
});
