/**
 * Strict parsing of the three cell types of a meter-reading row that can otherwise make MySQL reject the whole file
 * (the schema is DECIMAL(14,4), DATE and varchar columns, and the connection runs with STRICT_TRANS_TABLES): a value that
 * does not parse here is stored as NULL and reported as an anomaly instead of aborting the import.
 */

/** DECIMAL(14,4) holds ten integer digits. */
export const MAX_READING_ABS = 1e10;

/** Column lengths of meter_readings.meter_id / .unit / .anomaly_message. */
export const METER_ID_MAX_LENGTH = 100;
export const UNIT_LABEL_MAX_LENGTH = 20;
export const ANOMALY_MESSAGE_MAX_LENGTH = 255;

const PLAIN_NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

export type ReadingNumber =
  | { ok: true; value: number }
  | { ok: false; reason: 'missing' | 'not-numeric' | 'out-of-range' };

/** Parses a reading value as written in the file: a plain decimal or scientific number — no thousands separators, no decimal comma,
 *  no hex, no 'Infinity'/'NaN' (all of which `Number()` would accept or silently mis-read). */
export function parseReadingNumber(raw: string | null | undefined): ReadingNumber {
  const text = (raw ?? '').trim();
  if (!text) return { ok: false, reason: 'missing' };
  if (!PLAIN_NUMBER.test(text)) return { ok: false, reason: 'not-numeric' };
  const value = Number(text);
  if (!Number.isFinite(value)) return { ok: false, reason: 'not-numeric' };
  if (Math.abs(value) >= MAX_READING_ABS) return { ok: false, reason: 'out-of-range' };
  return { ok: true, value };
}

/** The text stored in the DECIMAL(14,4) column. */
export function formatReadingValue(value: number): string {
  return value.toFixed(4);
}

/** True only for a real calendar date written as YYYY-MM-DD (so '2026-13-40' and '9/28/2026' are refused before MySQL sees them). */
export { isValidIsoDate } from '../../common/utils/business-date.util';

/** Cuts a string to a column length (never throws, never returns undefined for a string input). */
export function clampText(value: string | null | undefined, max: number): string {
  const text = value ?? '';
  return text.length > max ? text.slice(0, max) : text;
}
