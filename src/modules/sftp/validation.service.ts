import { Injectable } from '@nestjs/common';
import { stat } from 'fs/promises';
import { extname } from 'path';
import { ACCEPTED_READING_FILE_EXTENSIONS } from './sftp.service';
import { isValidIsoDate, METER_ID_MAX_LENGTH, parseReadingNumber } from './reading-values.util';

const REQUIRED_HEADERS = ['meter_id', 'reading_date', 'reading_value', 'unit'] as const;

export enum AnomalySeverity {
  CRITICAL = 'critical',
  HIGH = 'high',
  MEDIUM = 'medium',
  LOW = 'low',
}

const SEVERITY_RANK: Record<AnomalySeverity, number> = {
  [AnomalySeverity.CRITICAL]: 4,
  [AnomalySeverity.HIGH]: 3,
  [AnomalySeverity.MEDIUM]: 2,
  [AnomalySeverity.LOW]: 1,
};

export interface FileValidationResult {
  valid: boolean;
  errors: string[];
}

/** Which rule a row failed — the stable key the ingestion maps to a stored anomaly code (the message text is for people and may change). */
export type RowValidationRule = 'REQUIRED' | 'NOT_NUMERIC' | 'OUT_OF_RANGE' | 'NEGATIVE' | 'BAD_DATE' | 'TOO_LONG';

export interface RowValidationError {
  row: number;
  field: string;
  message: string;
  severity: AnomalySeverity;
  rule?: RowValidationRule;
}

export interface RowValidationResult {
  valid: boolean;
  totalRows: number;
  validRows: number;
  invalidRows: number;
  errors: RowValidationError[];

  severityCounts: Record<AnomalySeverity, number>;
}

@Injectable()
export class ValidationService {
  async validateFile(localFilePath: string, rows: Record<string, string>[]): Promise<FileValidationResult> {
    const errors: string[] = [];

    const ext = extname(localFilePath).toLowerCase();
    if (!ACCEPTED_READING_FILE_EXTENSIONS.includes(ext as (typeof ACCEPTED_READING_FILE_EXTENSIONS)[number])) {
      errors.push(`File "${localFilePath}" must be one of: ${ACCEPTED_READING_FILE_EXTENSIONS.join(', ')}`);
    }

    let isEmpty = false;
    try {
      const { size } = await stat(localFilePath);
      isEmpty = size === 0;
    } catch {
      errors.push(`File "${localFilePath}" could not be read`);
    }
    if (isEmpty) {
      errors.push('File is empty');
    }

    if (rows.length === 0) {
      errors.push('CSV contains no data rows');
    } else {

      const presentHeaders = new Set(Object.keys(rows[0]));
      const missingHeaders = REQUIRED_HEADERS.filter((header) => !presentHeaders.has(header));
      if (missingHeaders.length > 0) {
        errors.push(`Missing required header(s): ${missingHeaders.join(', ')}`);
      }
    }

    return { valid: errors.length === 0, errors };
  }

  async validateRows(rows: Record<string, string>[]): Promise<RowValidationResult> {
    const errors: RowValidationError[] = [];

    rows.forEach((row, index) => {

      const rowNumber = index + 1;

      const meterId = row.meter_id?.trim();
      if (!meterId) {
        errors.push({ row: rowNumber, field: 'meter_id', message: 'meter_id is required', severity: AnomalySeverity.CRITICAL, rule: 'REQUIRED' });
      } else if (meterId.length > METER_ID_MAX_LENGTH) {
        errors.push({ row: rowNumber, field: 'meter_id', message: `meter_id is longer than ${METER_ID_MAX_LENGTH} characters`, severity: AnomalySeverity.CRITICAL, rule: 'TOO_LONG' });
      }

      const readingDate = row.reading_date?.trim();
      if (!readingDate) {
        errors.push({ row: rowNumber, field: 'reading_date', message: 'reading_date is required', severity: AnomalySeverity.LOW, rule: 'REQUIRED' });
      } else if (!isValidIsoDate(readingDate)) {
        errors.push({ row: rowNumber, field: 'reading_date', message: `reading_date "${readingDate.slice(0, 30)}" is not a valid date (expected YYYY-MM-DD)`, severity: AnomalySeverity.LOW, rule: 'BAD_DATE' });
      }

      const parsed = parseReadingNumber(row.reading_value);
      if (!parsed.ok && parsed.reason === 'missing') {
        errors.push({ row: rowNumber, field: 'reading_value', message: 'reading_value is required', severity: AnomalySeverity.HIGH, rule: 'REQUIRED' });
      } else if (!parsed.ok && parsed.reason === 'not-numeric') {
        errors.push({ row: rowNumber, field: 'reading_value', message: 'reading_value must be numeric', severity: AnomalySeverity.HIGH, rule: 'NOT_NUMERIC' });
      } else if (!parsed.ok) {
        errors.push({ row: rowNumber, field: 'reading_value', message: 'reading_value is out of range', severity: AnomalySeverity.HIGH, rule: 'OUT_OF_RANGE' });
      } else if (parsed.value < 0) {
        errors.push({ row: rowNumber, field: 'reading_value', message: 'Value cannot be negative', severity: AnomalySeverity.MEDIUM, rule: 'NEGATIVE' });
      }

      const unit = row.unit?.trim();
      if (!unit) {
        errors.push({ row: rowNumber, field: 'unit', message: 'unit is required', severity: AnomalySeverity.LOW, rule: 'REQUIRED' });
      }
    });

    const invalidRowNumbers = new Set(errors.map((e) => e.row));
    const invalidRows = invalidRowNumbers.size;
    const totalRows = rows.length;

    return {
      valid: errors.length === 0,
      totalRows,
      validRows: totalRows - invalidRows,
      invalidRows,
      errors,
      severityCounts: this.worstSeverityPerRow(errors),
    };
  }

  private worstSeverityPerRow(errors: RowValidationError[]): Record<AnomalySeverity, number> {
    const worstByRow = new Map<number, AnomalySeverity>();
    for (const error of errors) {
      const current = worstByRow.get(error.row);
      if (!current || SEVERITY_RANK[error.severity] > SEVERITY_RANK[current]) {
        worstByRow.set(error.row, error.severity);
      }
    }

    const counts: Record<AnomalySeverity, number> = {
      [AnomalySeverity.CRITICAL]: 0,
      [AnomalySeverity.HIGH]: 0,
      [AnomalySeverity.MEDIUM]: 0,
      [AnomalySeverity.LOW]: 0,
    };
    for (const severity of worstByRow.values()) {
      counts[severity] += 1;
    }
    return counts;
  }

  getWorstErrorPerRow(errors: RowValidationError[]): Map<number, RowValidationError> {
    const worstByRow = new Map<number, RowValidationError>();
    for (const error of errors) {
      const current = worstByRow.get(error.row);
      if (!current || SEVERITY_RANK[error.severity] > SEVERITY_RANK[current.severity]) {
        worstByRow.set(error.row, error);
      }
    }
    return worstByRow;
  }
}
