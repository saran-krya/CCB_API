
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

/**
 * A non-blocking note about a row that WAS imported. Today's only one: a Sub Meter file's Unit column. Registration never assigns a meter to a unit (the same rule as
 * POST sub-meters), so the unit the file named is kept here — in the result and in the import's audit row — and the user is told to assign the meter separately.
 */
export interface ImportWarningRecord {
  rowNumber: number;
  /** The business code of the meter the row created. */
  meterCode: string | null;
  /** The column the note is about (its internal field name). */
  field: string;
  /** What the file held in that column. */
  value: string;
  message: string;
}

export interface ImportSummary {
  batchId: string;
  fileName: string;
  importType: string;
  totalRows: number;
  successfulRows: number;
  failedRows: number;
  skippedRows: number;
  duplicateRows: number;
  warnings: number;
  durationMs: number;
  importedIds: number[];
  importedCodes: string[];
  failedRecords: ImportFailedRecord[];
  /** Notes on imported rows (see ImportWarningRecord); `warnings` is their count. */
  warningRecords?: ImportWarningRecord[];
}
