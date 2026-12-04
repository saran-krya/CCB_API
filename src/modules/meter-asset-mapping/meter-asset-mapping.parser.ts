import { BadRequestException } from '@nestjs/common';
import { parseCsv, parseXlsx, PayloadParseError } from '../reading-ingestion/mapping/payload-parser';
import { ASSET_REGISTER_COLUMN, MAPPING_FIELDS, MappingField, MAX_IMPORT_BYTES, MAX_IMPORT_ROWS, REFERENCE_FIELDS } from './meter-asset-mapping.constants';
import { assertSafeWorkbook, sniffCsv } from './meter-asset-mapping.file-guard';
import { MappingRow, normalizeReference } from './meter-asset-mapping.rules';

/**
 * Turns a provider's file (CSV or Excel) or a list of posted records into `MappingRow`s through the field mapping. It knows nothing about CCB's records: the matching engine takes the rows from here, so a
 * different way of getting rows (a provider's API) needs only another function that returns them. The provider's real column names are CONFIGURED (the field mapping), never assumed: the logical field
 * names are only the default when no mapping is given.
 */

export type FieldMappingInput = Partial<Record<MappingField, string | null | undefined>>;
/** logical field → the column of the file that carries it (null: the file has none). */
export type ResolvedFieldMapping = Record<MappingField, string | null>;

export type MappingFormat = 'csv' | 'xlsx';

const XLSX_SIGNATURE = [0x50, 0x4b]; // an .xlsx workbook is a zip archive: "PK"

export function detectFormat(fileName: string | null, content: Buffer): MappingFormat {
  if (content.length === 0) throw new BadRequestException('The file is empty.');
  if (content.length > MAX_IMPORT_BYTES) throw new BadRequestException(`The file is larger than ${MAX_IMPORT_BYTES / 1024 / 1024} MB.`);
  const extension = (fileName ?? '').toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  const isZip = content[0] === XLSX_SIGNATURE[0] && content[1] === XLSX_SIGNATURE[1];
  if (extension === 'xlsx') {
    if (!isZip) throw new BadRequestException('The file is named .xlsx but is not an Excel workbook.');
    return 'xlsx';
  }
  if (extension === 'csv') {
    // a CSV is text: a NUL byte in the head means a binary file under a text name (UTF-16 text, which Excel writes as "Unicode Text", has them by nature and says so with its byte-order mark)
    const utf16 = content.length >= 2 && content[0] === 0xff && content[1] === 0xfe;
    if (isZip || (!utf16 && content.subarray(0, 4096).includes(0))) throw new BadRequestException('The file is named .csv but is not a text file.');
    return 'csv';
  }
  throw new BadRequestException('Unsupported file format: send a .csv or .xlsx file.');
}

interface RawRow {
  ref: string;
  data: Record<string, string>;
}

async function readRaw(content: Buffer, fileName: string | null): Promise<RawRow[]> {
  const format = detectFormat(fileName, content);
  try {
    // what the file may be is decided first: a workbook that inflates beyond reason is refused before the reader sees it; a CSV is read in its own encoding with its own delimiter
    if (format === 'xlsx') assertSafeWorkbook(content);
    const records = format === 'xlsx' ? await parseXlsx(content) : await parseCsv(content, sniffCsv(content));
    return records.map((record, index) => ({
      // the sheet's own row number for a workbook; a CSV counts its data rows, so the header makes row 1 and the first record row 2
      ref: format === 'xlsx' ? record.ref : `row ${index + 2}`,
      data: record.data as Record<string, string>,
    }));
  } catch (error) {
    if (error instanceof PayloadParseError) throw new BadRequestException(error.message);
    throw error;
  }
}

/** The file's column names and how many data rows it holds — what the mapping step shows before anything is evaluated. */
export async function readColumns(content: Buffer, fileName: string | null): Promise<{ columns: string[]; rowCount: number }> {
  const records = await readRaw(content, fileName);
  return { columns: records.length > 0 ? Object.keys(records[0].data) : [], rowCount: records.length };
}

const comparable = (text: string): string => text.normalize('NFKC').trim().toLowerCase();

/** The name the asset register template gives a field's column — the optional mapping id has none. */
const templateColumn = (field: MappingField): string | undefined => (ASSET_REGISTER_COLUMN as Partial<Record<MappingField, string>>)[field];

/**
 * The columns the logical fields come from. A field that is not mapped is looked for under its own name, or under its name in the Excel template; a mapped column that the file does not have is an error that lists the columns it does
 * have; one column cannot carry two fields; and the file must have a column for each of the four references (master meter, property, sub meter, unit) — one row is one complete mapping. Whether every
 * ROW has a value in each of them is judged per row by the matching engine (a row missing one is rejected with its own message; the others still import).
 */
export function resolveFieldMapping(requested: FieldMappingInput | undefined, columns: readonly string[]): ResolvedFieldMapping {
  const byComparable = new Map(columns.map((column) => [comparable(column), column]));
  const resolved = {} as ResolvedFieldMapping;
  for (const field of MAPPING_FIELDS) {
    const asked = requested?.[field];
    const wanted = typeof asked === 'string' && asked.trim() !== '' ? asked.trim() : null;
    if (wanted !== null) {
      const column = byComparable.get(comparable(wanted));
      if (!column) throw new BadRequestException(`The column "${wanted}" mapped to ${field} is not in the file. The file's columns are: ${columns.join(', ') || '(none)'}.`);
      resolved[field] = column;
    } else {
      // an unmapped field falls back to the column that bears its own name — or, for the four references, its name in the template ("Master Meter Code") — only when no field mapping was given for it at all
      const template = templateColumn(field);
      resolved[field] = asked === undefined ? (byComparable.get(comparable(field)) ?? (template ? byComparable.get(comparable(template)) : undefined) ?? null) : null;
    }
  }
  const used = MAPPING_FIELDS.map((field) => resolved[field]).filter((column): column is string => column !== null);
  if (new Set(used).size !== used.length) throw new BadRequestException('One column of the file cannot be mapped to two fields.');
  const missing = REFERENCE_FIELDS.filter((field) => resolved[field] === null).map((field) => ASSET_REGISTER_COLUMN[field]);
  if (missing.length > 0) {
    const all = REFERENCE_FIELDS.map((field) => ASSET_REGISTER_COLUMN[field]).join(', ');
    throw new BadRequestException(`The file has no column for ${missing.join(', ')}. An asset register needs all four columns: ${all}.`);
  }
  return resolved;
}

export interface ParsedMapping {
  rows: MappingRow[];
  columns: string[];
  fieldMapping: ResolvedFieldMapping;
  /** Columns of the file the field mapping does not use — reported, not an error: a provider's export carries more than a mapping needs. */
  ignoredColumns: string[];
}

function toRows(raw: readonly RawRow[], requested: FieldMappingInput | undefined): ParsedMapping {
  if (raw.length === 0) throw new BadRequestException('The file has a header but no rows.');
  if (raw.length > MAX_IMPORT_ROWS) throw new BadRequestException(`The file has ${raw.length} rows; one import takes at most ${MAX_IMPORT_ROWS}. Split the file.`);
  const columns = Object.keys(raw[0].data);
  const fieldMapping = resolveFieldMapping(requested, columns);
  const used = new Set(Object.values(fieldMapping).filter((column): column is string => column !== null));
  const cell = (data: Record<string, string>, field: MappingField) => {
    const column = fieldMapping[field];
    return column === null ? null : normalizeReference(data[column]);
  };
  const rows: MappingRow[] = [];
  for (const { ref, data } of raw) {
    const row: MappingRow = {
      rowRef: ref,
      masterMeterReference: cell(data, 'masterMeterReference'),
      propertyReference: cell(data, 'propertyReference'),
      subMeterReference: cell(data, 'subMeterReference'),
      unitReference: cell(data, 'unitReference'),
      mappingReference: cell(data, 'mappingReference'),
    };
    // a row with nothing in any mapped column is a blank line, not a mapping
    if (MAPPING_FIELDS.every((field) => row[field] === null)) continue;
    rows.push(row);
  }
  if (rows.length === 0) throw new BadRequestException('The file has no rows with any of the mapped columns filled in.');
  return { rows, columns, fieldMapping, ignoredColumns: columns.filter((column) => !used.has(column)) };
}

export async function parseMappingFile(content: Buffer, fileName: string | null, requested?: FieldMappingInput): Promise<ParsedMapping> {
  return toRows(await readRaw(content, fileName), requested);
}

/** Records posted by the provider's system: a list of flat objects, read through the same field mapping. */
export function parseMappingRecords(records: readonly unknown[], requested?: FieldMappingInput): ParsedMapping {
  const raw: RawRow[] = records.map((record, index) => {
    if (record === null || typeof record !== 'object' || Array.isArray(record)) throw new BadRequestException(`Record ${index + 1} is not an object.`);
    const data: Record<string, string> = {};
    for (const [key, value] of Object.entries(record as Record<string, unknown>)) {
      if (value !== null && typeof value === 'object') throw new BadRequestException(`Record ${index + 1}: the value of "${key}" must be text or a number.`);
      data[key] = value === null || value === undefined ? '' : String(value);
    }
    return { ref: `record ${index + 1}`, data };
  });
  // every record is read with the first record's keys: a record that lacks one simply leaves that reference blank
  const keys = new Set<string>();
  for (const { data } of raw) for (const key of Object.keys(data)) keys.add(key);
  for (const entry of raw) for (const key of keys) if (!(key in entry.data)) entry.data[key] = '';
  return toRows(raw, requested);
}
