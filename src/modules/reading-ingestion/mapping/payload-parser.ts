import { Readable } from 'stream';
import * as ExcelJS from 'exceljs';
import { SaxesParser } from 'saxes';
// TS/CJS interop import, exactly as sftp.service.ts does for the same library.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import csvParser = require('csv-parser');
import { CsvOptions, MappingConfig, PayloadFormat, RawRecord, XlsxOptions } from './mapping.types';
import { evaluatePath, parsePath } from './safe-path';

/** A payload that cannot be read as the configured format. The message is safe to show to an administrator. */
export class PayloadParseError extends Error {}

export const MAX_PAYLOAD_BYTES = 50 * 1024 * 1024;
export const MAX_PAYLOAD_RECORDS = 500_000;
const MAX_XML_DEPTH = 64;

const decoder = (encoding: NonNullable<CsvOptions['encoding']>) => new TextDecoder(encoding === 'latin1' ? 'windows-1252' : encoding);

function decodeText(content: Buffer, encoding: NonNullable<CsvOptions['encoding']> = 'utf-8'): string {
  let text = decoder(encoding).decode(content);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text;
}

function assertSize(content: Buffer): void {
  if (content.length === 0) throw new PayloadParseError('The payload is empty.');
  if (content.length > MAX_PAYLOAD_BYTES) throw new PayloadParseError(`The payload is larger than ${MAX_PAYLOAD_BYTES / 1024 / 1024} MB.`);
}

// ── CSV ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
export async function parseCsv(content: Buffer, options: CsvOptions = {}): Promise<RawRecord[]> {
  assertSize(content);
  const text = decodeText(content, options.encoding);
  if (options.hasHeader === false && (!options.headers || options.headers.length === 0)) {
    throw new PayloadParseError('The file has no header row, so the column names must be listed in the CSV options.');
  }
  const parserOptions: Record<string, unknown> = {};
  if (options.delimiter) parserOptions.separator = options.delimiter;
  if (options.quote) parserOptions.quote = options.quote;
  if (options.skipLines) parserOptions.skipLines = options.skipLines;
  if (options.hasHeader === false) parserOptions.headers = options.headers;
  return new Promise<RawRecord[]>((resolve, reject) => {
    const records: RawRecord[] = [];
    const source = Readable.from([text]);
    source
      .pipe(csvParser(parserOptions))
      .on('data', (row: Record<string, string>) => {
        if (records.length >= MAX_PAYLOAD_RECORDS) {
          source.destroy();
          reject(new PayloadParseError(`More than ${MAX_PAYLOAD_RECORDS} rows.`));
          return;
        }
        const clean: Record<string, string> = {};
        for (const [key, value] of Object.entries(row)) clean[key.replace(/^\uFEFF/, '').trim()] = typeof value === 'string' ? value : String(value ?? '');
        records.push({ ref: `row ${records.length + 1}`, data: clean });
      })
      .on('end', () => resolve(records))
      .on('error', (err: Error) => reject(new PayloadParseError(`The CSV could not be read: ${err.message}`)));
  });
}

// ── XLSX ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * ExcelJS hands a date cell over as a Date whose UTC fields ARE the wall clock the workbook shows (Excel stores no zone). It is therefore written as that wall
 * clock — `YYYY-MM-DD`, `YYYY-MM-DDTHH:mm:ss[.SSS]` — with NO zone designator, so the mapping's own time zone decides what instant (and which business day) it is;
 * writing it as a real UTC instant (a trailing Z) would shift a 23:30 reading into the next day. A time-only cell (Excel keeps it on 1899-12-30) is `HH:mm:ss`.
 */
function wallClockText(value: Date): string {
  const h = value.getUTCHours();
  const mi = value.getUTCMinutes();
  const sec = value.getUTCSeconds();
  const ms = value.getUTCMilliseconds();
  const time = `${pad2(h)}:${pad2(mi)}:${pad2(sec)}${ms ? `.${String(ms).padStart(3, '0')}` : ''}`;
  if (value.getUTCFullYear() < 1900) return time;
  const date = `${value.getUTCFullYear()}-${pad2(value.getUTCMonth() + 1)}-${pad2(value.getUTCDate())}`;
  return h === 0 && mi === 0 && sec === 0 && ms === 0 ? date : `${date}T${time}`;
}

/** A cell as text: dates as their wall clock (above), a formula as its cached RESULT (a result of 0 is "0", not an empty cell), everything else as displayed. */
function cellToText(cell: ExcelJS.Cell): string {
  let value: unknown = cell.value;
  if (value !== null && typeof value === 'object' && !(value instanceof Date) && 'result' in value) value = (value as { result?: unknown }).result;
  if (value instanceof Date) return wallClockText(value);
  if (typeof value === 'number' && cell.type === ExcelJS.ValueType.Formula) return String(value);
  return (cell.text ?? '').trim();
}

export async function parseXlsx(content: Buffer, options: XlsxOptions = {}): Promise<RawRecord[]> {
  assertSize(content);
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(content as unknown as ArrayBuffer);
  } catch (err) {
    throw new PayloadParseError(`The Excel workbook could not be read: ${err instanceof Error ? err.message : 'unknown error'}`);
  }
  const sheet =
    typeof options.sheet === 'string' ? workbook.getWorksheet(options.sheet) : workbook.worksheets[(typeof options.sheet === 'number' ? options.sheet : 1) - 1];
  if (!sheet || sheet.rowCount === 0) throw new PayloadParseError('The workbook has no such worksheet, or it is empty.');
  const headerRow = options.headerRow ?? 1;
  const headers = new Map<number, string>();
  sheet.getRow(headerRow).eachCell({ includeEmpty: false }, (cell, col) => {
    const text = cellToText(cell);
    if (text) headers.set(col, text);
  });
  if (headers.size === 0) throw new PayloadParseError(`Row ${headerRow} of the worksheet holds no column names.`);
  const records: RawRecord[] = [];
  for (let r = headerRow + 1; r <= sheet.rowCount; r++) {
    const row = sheet.getRow(r);
    if (row.cellCount === 0) continue;
    if (records.length >= MAX_PAYLOAD_RECORDS) throw new PayloadParseError(`More than ${MAX_PAYLOAD_RECORDS} rows.`);
    const data: Record<string, string> = {};
    headers.forEach((header, col) => {
      data[header] = cellToText(row.getCell(col));
    });
    records.push({ ref: `row ${r}`, data });
  }
  return records;
}

// ── JSON ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
export function parseJson(content: Buffer, recordsPath?: string): RawRecord[] {
  assertSize(content);
  let root: unknown;
  try {
    root = JSON.parse(decodeText(content));
  } catch (err) {
    throw new PayloadParseError(`The payload is not valid JSON: ${err instanceof Error ? err.message : 'parse error'}`);
  }
  return recordsFromRoot(root, recordsPath);
}

function recordsFromRoot(root: unknown, recordsPath?: string): RawRecord[] {
  let matches: unknown[];
  if (recordsPath) {
    matches = evaluatePath(root, parsePath(recordsPath));
  } else {
    matches = Array.isArray(root) ? root : [root];
  }
  // a path that lands on one array (`$.data`) means "each element of it"; a wildcard path already returns the elements
  const records: unknown[] = matches.length === 1 && Array.isArray(matches[0]) ? (matches[0] as unknown[]) : matches;
  if (records.length > MAX_PAYLOAD_RECORDS) throw new PayloadParseError(`More than ${MAX_PAYLOAD_RECORDS} records.`);
  return records.map((data, index) => ({ ref: `record ${index + 1}`, data }));
}

// ── XML ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: Array<{ name: string; value: unknown }>;
  text: string;
}

function nodeValue(node: XmlNode): unknown {
  const text = node.text.trim();
  const hasAttrs = Object.keys(node.attrs).length > 0;
  if (!hasAttrs && node.children.length === 0) return text;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node.attrs)) out[`@${key}`] = value;
  for (const child of node.children) {
    const existing = out[child.name];
    if (existing === undefined) out[child.name] = child.value;
    else if (Array.isArray(existing)) existing.push(child.value);
    else out[child.name] = [existing, child.value];
  }
  if (text) out['#text'] = text;
  return out;
}

/** Parses XML into a plain object tree (attributes as `@name`, text of a mixed element as `#text`, repeated elements as arrays). saxes never loads an
 *  external entity or DTD and does not expand custom entities, so a hostile document cannot read files or blow up. */
export function xmlToObject(text: string): unknown {
  const parser = new SaxesParser({ xmlns: false });
  const stack: XmlNode[] = [];
  let root: { name: string; value: unknown } | null = null;
  let failure: Error | null = null;
  parser.on('error', (err) => {
    failure = failure ?? err;
  });
  parser.on('opentag', (tag) => {
    if (stack.length >= MAX_XML_DEPTH) {
      failure = failure ?? new Error(`The XML is nested deeper than ${MAX_XML_DEPTH} levels.`);
      return;
    }
    const attrs: Record<string, string> = {};
    for (const [key, value] of Object.entries(tag.attributes)) attrs[key] = String(value);
    stack.push({ name: tag.name, attrs, children: [], text: '' });
  });
  parser.on('text', (value) => {
    if (stack.length > 0) stack[stack.length - 1].text += value;
  });
  parser.on('cdata', (value) => {
    if (stack.length > 0) stack[stack.length - 1].text += value;
  });
  parser.on('closetag', () => {
    const node = stack.pop();
    if (!node) return;
    const value = nodeValue(node);
    if (stack.length > 0) stack[stack.length - 1].children.push({ name: node.name, value });
    else root = { name: node.name, value };
  });
  try {
    parser.write(text).close();
  } catch (err) {
    failure = failure ?? (err instanceof Error ? err : new Error('XML parse error'));
  }
  if (failure) throw new PayloadParseError(`The payload is not valid XML: ${(failure as Error).message.split('\n')[0]}`);
  const found = root as { name: string; value: unknown } | null;
  if (!found) throw new PayloadParseError('The XML has no root element.');
  return { [found.name]: found.value };
}

export function parseXml(content: Buffer, recordsPath?: string): RawRecord[] {
  assertSize(content);
  const tree = xmlToObject(decodeText(content));
  if (!recordsPath) {
    const rootName = Object.keys(tree as Record<string, unknown>)[0];
    return recordsFromRoot((tree as Record<string, unknown>)[rootName]);
  }
  return recordsFromRoot(tree, recordsPath);
}

/** Parses `content` as `mapping.format` into raw records. */
export async function parsePayload(content: Buffer, mapping: Pick<MappingConfig, 'format' | 'csv' | 'xlsx' | 'recordsPath'>): Promise<RawRecord[]> {
  const format: PayloadFormat = mapping.format;
  switch (format) {
    case 'csv':
      return parseCsv(content, mapping.csv);
    case 'xlsx':
      return parseXlsx(content, mapping.xlsx);
    case 'json':
      return parseJson(content, mapping.recordsPath);
    case 'xml':
      return parseXml(content, mapping.recordsPath);
    default:
      throw new PayloadParseError(`Unsupported payload format "${String(format)}".`);
  }
}
