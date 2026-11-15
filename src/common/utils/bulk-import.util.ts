import { BadRequestException } from '@nestjs/common';
import * as ExcelJS from 'exceljs';
import { ACCEPTED_IMPORT_MIME_TYPES, MAX_IMPORT_FILE_SIZE_BYTES, BYTES_PER_MB } from '../constants/file.constants';
// (ACCEPTED_IMPORT_MIME_TYPES now lives in file.constants.ts — promoted there, and the Meter importer
// updated to import it from the same place, the moment this became its second real consumer.)

/**
 * Phase 4 ("Client Data Management") — a generic, mechanical xlsx-parsing utility for the 5 hierarchy
 * entities' bulk import (Community/Development/Phase/Property/Unit), mirroring the shape of the one real
 * precedent in this codebase, `MeterService.importMeters()`/`runImport()`
 * (src/modules/meter/meter.service.ts) — same file-type/size guards, same header-to-field column mapping,
 * same blank-row skipping, same per-row isolation philosophy. Deliberately NOT a copy of that importer's
 * actual row-validation/creation logic: that part is genuinely bespoke to meters (M-Bus addressing,
 * serial/DTU uniqueness) and does not generalize. What DOES generalize — "turn an uploaded workbook into
 * an array of {rowNumber, values}" — is all this function does. Parent-resolution-by-code and the actual
 * `create()` call are each entity's own per-row callback, not here, because those differ per entity and
 * must reuse each entity's own service rather than be duplicated in a shared place.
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

/** Loads the workbook, maps its header row onto `columns` (case-insensitive, order-independent), and
 *  returns every non-blank data row's raw string values keyed by field name. Throws BadRequestException
 *  for a malformed workbook, an unrecognized header, or a missing required header — exactly the same
 *  upfront, whole-file rejections the Meter importer uses, since a column-mapping problem affects every
 *  row and isn't a per-row concern. */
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
    const isBlank = !row.values || (Array.isArray(row.values) && (row.values as unknown[]).every((v) => v === null || v === undefined));
    if (isBlank) continue;

    const values: Partial<Record<keyof T, string | null>> = {};
    for (const col of columns) {
      const idx = fieldColumnIndex.get(col.field);
      const cellValue = idx !== undefined ? row.getCell(idx).value : null;
      values[col.field] = cellValue !== null && cellValue !== undefined ? String(cellValue).trim() : null;
    }
    rows.push({ rowNumber, values });
  }
  return rows;
}
