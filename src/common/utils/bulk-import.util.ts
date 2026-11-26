import { BadRequestException } from '@nestjs/common';
import * as ExcelJS from 'exceljs';
import { FindOptionsWhere, ObjectLiteral, Repository } from 'typeorm';
import { ACCEPTED_IMPORT_MIME_TYPES, MAX_IMPORT_FILE_SIZE_BYTES, BYTES_PER_MB } from '../constants/file.constants';
// (ACCEPTED_IMPORT_MIME_TYPES now lives in file.constants.ts — promoted there, and the Meter importer
// updated to import it from the same place, the moment this became its second real consumer.)

/**
 * Phase 4 ("Client Data Management") — a generic, mechanical xlsx-parsing utility for the hierarchy
 * entities' bulk import (Community/Property/Unit), mirroring the shape of the one real
 * precedent in this codebase, `MeterService.importMeters()`/`runImport()`
 * (src/modules/meter/meter.service.ts) — same file-type/size guards, same header-to-field column mapping,
 * same blank-row skipping, same per-row isolation philosophy. Deliberately NOT a copy of that importer's
 * actual row-validation/creation logic: that part is genuinely bespoke to meters (M-Bus addressing,
 * serial/DTU uniqueness) and does not generalize. What DOES generalize — "turn an uploaded workbook into
 * an array of {rowNumber, values}" and "turn a free-text parent reference into one parent row or a clear
 * failure" — is all this file does. The actual `create()` call is each entity's own per-row callback, not
 * here, because it must reuse each entity's own service rather than be duplicated in a shared place.
 */

export enum ImportFailureReason {
  MISSING_REQUIRED = 'missing_required',
  NOT_FOUND = 'not_found',
  MISMATCH = 'mismatch',
  DUPLICATE = 'duplicate',
  OTHER = 'other',
}

export interface ImportFailedRecord {
  rowNumber: number;
  reason: string;
  reasonType: ImportFailureReason;
  values: Record<string, string | null>;
}

export interface ImportSummary {
  batchId: string;
  fileName: string;
  importType: string;
  totalRows: number;
  successfulRows: number;
  failedRows: number;
  importedIds: number[];
  failedRecords: ImportFailedRecord[];
}

export function generateImportBatchId(prefix: string): string {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const random = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `${prefix}-${stamp}-${random}`;
}

export interface ImportColumn<T> {
  /** The exact header text this column is labeled with in the template — matched case-insensitively. */
  header: string;
  field: keyof T;
  required?: boolean;
}

export interface ParsedImportRow<T> {
  rowNumber: number;
  /** Every configured column's raw cell value, trimmed to a string (or null if the cell was empty) —
   *  callers coerce further (to a number, a parent lookup, etc.) themselves, since that varies per field. */
  values: Partial<Record<keyof T, string | null>>;
}

export function assertValidImportFile(fileBuffer: Buffer | undefined, fileName: string, mimeType: string | undefined): void {
  if (!fileBuffer || fileBuffer.length === 0) throw new BadRequestException('Uploaded file is empty');
  if (fileBuffer.length > MAX_IMPORT_FILE_SIZE_BYTES) {
    throw new BadRequestException(`Uploaded file exceeds the ${MAX_IMPORT_FILE_SIZE_BYTES / BYTES_PER_MB}MB import size limit`);
  }
  if (!/\.xlsx$/i.test(fileName)) throw new BadRequestException('Only .xlsx files are accepted for import');
  if (mimeType && !ACCEPTED_IMPORT_MIME_TYPES.has(mimeType)) {
    throw new BadRequestException(`Unsupported file type "${mimeType}" — only .xlsx (Excel) files are accepted`);
  }
}

const ISO_DATE_LENGTH = 'YYYY-MM-DD'.length;
const ISO_MIDNIGHT_SUFFIX = 'T00:00:00.000Z';
const MAILTO_PREFIX = /^mailto:/i;

/** Flattens ONE ExcelJS cell value into the trimmed text a person would read in that cell — or null when
 *  the cell shows nothing. `String(value)` alone is wrong for every non-primitive ExcelJS hands back:
 *  a date-formatted cell is a JS Date (→ "Mon Jan 01 2024 …", which fails an ISO-date DTO field), and a
 *  rich-text, hyperlink (Excel turns a typed e-mail address into one) or formula cell is an object
 *  (→ "[object Object]"). A date at midnight UTC — what a date-only Excel cell is — becomes `YYYY-MM-DD`;
 *  a date-time keeps its full ISO form. */
export function importCellToString(value: unknown): string | null {
  if (value === null || value === undefined) return null;

  let text: string;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return 'Invalid Date';
    const iso = value.toISOString();
    text = iso.endsWith(ISO_MIDNIGHT_SUFFIX) ? iso.slice(0, ISO_DATE_LENGTH) : iso;
  } else if (typeof value === 'object') {
    const cell = value as Record<string, unknown>;
    if (Array.isArray(cell.richText)) {
      text = (cell.richText as Array<{ text?: unknown }>).map((part) => String(part?.text ?? '')).join('');
    } else if ('hyperlink' in cell) {
      // `text` is what the cell displays; fall back to the link target (minus a "mailto:") if it has none.
      const shown = importCellToString(cell.text);
      return shown ?? (typeof cell.hyperlink === 'string' ? cell.hyperlink.replace(MAILTO_PREFIX, '').trim() || null : null);
    } else if ('formula' in cell || 'sharedFormula' in cell) {
      return importCellToString(cell.result);
    } else if ('error' in cell) {
      text = String(cell.error);
    } else {
      text = String(value);
    }
  } else {
    text = String(value);
  }

  const trimmed = text.trim();
  return trimmed === '' ? null : trimmed;
}

/** Loads the workbook, maps its header row onto `columns` (case-insensitive, order-independent), and
 *  returns every non-blank data row's raw string values keyed by field name. Throws BadRequestException
 *  for a malformed workbook, an unrecognized header, or a missing required header — exactly the same
 *  upfront, whole-file rejections the Meter importer uses, since a column-mapping problem affects every
 *  row and isn't a per-row concern. A row whose every mapped cell is empty or whitespace-only is blank
 *  and skipped, never reported as a failure. */
export async function parseImportWorkbook<T>(
  fileBuffer: Buffer,
  fileName: string,
  mimeType: string | undefined,
  columns: ImportColumn<T>[],
): Promise<ParsedImportRow<T>[]> {
  assertValidImportFile(fileBuffer, fileName, mimeType);

  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(fileBuffer as never);
  } catch {
    throw new BadRequestException('Uploaded file is not a valid Excel (.xlsx) workbook');
  }
  const sheet = workbook.worksheets[0];
  if (!sheet || sheet.rowCount === 0) throw new BadRequestException('Uploaded file has no worksheet');

  const headerToField = new Map<string, keyof T>();
  for (const c of columns) headerToField.set(c.header.trim().toLowerCase(), c.field);

  const fieldColumnIndex = new Map<keyof T, number>();
  const unrecognizedHeaders: string[] = [];
  sheet.getRow(1).eachCell({ includeEmpty: false }, (cell, colNumber) => {
    const raw = cell.value;
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    const field = headerToField.get(trimmed.toLowerCase());
    if (field) fieldColumnIndex.set(field, colNumber);
    else unrecognizedHeaders.push(trimmed);
  });

  if (unrecognizedHeaders.length > 0) {
    throw new BadRequestException(`Unrecognized column(s): ${unrecognizedHeaders.join(', ')}.`);
  }
  const missingRequired = columns.filter((c) => c.required && !fieldColumnIndex.has(c.field));
  if (missingRequired.length > 0) {
    throw new BadRequestException(`Missing required column(s): ${missingRequired.map((c) => c.header).join(', ')}`);
  }

  const rows: ParsedImportRow<T>[] = [];
  for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber++) {
    const row = sheet.getRow(rowNumber);
    const values: Partial<Record<keyof T, string | null>> = {};
    let hasContent = false;
    for (const col of columns) {
      const idx = fieldColumnIndex.get(col.field);
      const text = idx !== undefined ? importCellToString(row.getCell(idx).value) : null;
      values[col.field] = text;
      if (text !== null) hasContent = true;
    }
    if (hasContent) rows.push({ rowNumber, values });
  }
  return rows;
}

/** One way to find candidate parent rows for a free-text reference typed in an import sheet. `code` is
 *  unique per table, so it identifies a parent unambiguously; `name` is NOT unique (every Community can
 *  have its own "Tower A"), so a name can match several rows. */
export interface ImportParentLookup<E> {
  /** The parent's display name, used only in failure messages ("Community", "Property", …). */
  label: string;
  /** Rows whose code equals `ref`. */
  byCode: (ref: string) => Promise<E[]>;
  /** Rows whose name equals `ref`, optionally narrowed to `scopeId` (e.g. a Phase's own Community). Only
   *  "none / exactly one / several" matters, so implementations need return no more than 2 rows. */
  byName: (ref: string, scopeId?: number) => Promise<E[]>;
  /** What `scopeId` identifies ("Community"), used only in the not-found message when a scope was applied. */
  scopeLabel?: string;
}

export type ImportParentResult<E> =
  | { entity: E }
  | { failure: { reason: string; reasonType: ImportFailureReason } };

/** Builds a resolver that turns a sheet's free-text parent reference into exactly one parent row — or a
 *  clear per-row failure. Resolution order: (1) by CODE, which is globally unique; (2) otherwise by NAME,
 *  accepted only when exactly one row carries that name. A name shared by several rows is REFUSED rather
 *  than guessed at (the previous `findOne` took an arbitrary one, silently attaching a row to the wrong
 *  parent), and the message tells the uploader to use the code. Results are memoized per distinct
 *  (reference, scope) for the life of the resolver, so a 5,000-row file naming the same Property costs one
 *  lookup, not 5,000 — create one resolver per import call, never share it across calls. */
export function createImportParentResolver<E>(lookup: ImportParentLookup<E>) {
  const memo = new Map<string, Promise<ImportParentResult<E>>>();

  const resolveUncached = async (ref: string, scopeId?: number): Promise<ImportParentResult<E>> => {
    const byCode = await lookup.byCode(ref);
    if (byCode.length === 1) return { entity: byCode[0] };

    if (byCode.length === 0) {
      const byName = await lookup.byName(ref, scopeId);
      if (byName.length === 1) return { entity: byName[0] };
      if (byName.length === 0) {
        return {
          failure: {
            reason: `${lookup.label} "${ref}" was not found (checked by code and by name${scopeId !== undefined ? `, within the same ${lookup.scopeLabel ?? 'parent'}` : ''})`,
            reasonType: ImportFailureReason.NOT_FOUND,
          },
        };
      }
    }
    return {
      failure: {
        reason: `${lookup.label} "${ref}" matches more than one record — use its code instead`,
        reasonType: ImportFailureReason.OTHER,
      },
    };
  };

  return (ref: string | null | undefined, scopeId?: number): Promise<ImportParentResult<E>> => {
    // A blank reference to a REQUIRED parent. (A caller whose parent column is optional simply doesn't call.)
    if (!ref) {
      return Promise.resolve({
        failure: { reason: `${lookup.label} is required`, reasonType: ImportFailureReason.MISSING_REQUIRED },
      });
    }
    const key = `${scopeId ?? ''}\u0000${ref}`;
    let pending = memo.get(key);
    if (!pending) {
      // A failed lookup (e.g. a dropped DB connection) is that row's failure, not the whole import's — the
      // rows already created must still be reported — and is NOT memoized, so the next row retries it.
      pending = resolveUncached(ref, scopeId).catch((): ImportParentResult<E> => {
        memo.delete(key);
        return {
          failure: { reason: `${lookup.label} "${ref}" could not be looked up — try again`, reasonType: ImportFailureReason.OTHER },
        };
      });
      memo.set(key, pending);
    }
    return pending;
  };
}

/** The standard `ImportParentLookup` over a TypeORM repository whose entity has `code` and `name`
 *  properties (every hierarchy parent does). `scope` narrows the by-NAME search when the caller knows more
 *  about the parent — e.g. a Unit row's Property must live under that row's own Community. Soft-deleted
 *  rows are excluded by `find()` itself. */
export function codeNameLookup<E extends ObjectLiteral>(
  label: string,
  repo: Repository<E>,
  scope?: { label: string; nameWhere: (ref: string, scopeId: number) => FindOptionsWhere<E> },
): ImportParentLookup<E> {
  const take = 2;
  return {
    label,
    scopeLabel: scope?.label,
    byCode: (ref) => repo.find({ where: { code: ref } as unknown as FindOptionsWhere<E>, take }),
    byName: (ref, scopeId) =>
      repo.find({
        where:
          scopeId !== undefined && scope
            ? scope.nameWhere(ref, scopeId)
            : ({ name: ref } as unknown as FindOptionsWhere<E>),
        take,
      }),
  };
}
