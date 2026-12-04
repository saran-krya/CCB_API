/**
 * THE ONE definition of a meter serial number, used by every writer of the inventory and every comparison made for it: the sync handlers (create and update), the duplicate probe, the review matching
 * and the manual register / edit forms. Before this there were three: trim + lower-case in the probe, trim + upper-case in the external meter master import, and trim only in the handler. (The master
 * import is a protected feature and keeps its own comparison: it agrees on case and surrounding whitespace, not on doubled whitespace inside a serial number.)
 *
 *   canonical   how a serial number is STORED: surrounding whitespace removed, every run of whitespace inside collapsed to one space, the case kept (a vendor's own spelling is kept for display).
 *               Blank means "no serial number" (null).
 *   key         how two serial numbers are COMPARED: the canonical form in upper case, computed BY THE DATABASE (`serial_key`, a VIRTUAL generated column per inventory table with a UNIQUE index,
 *               migration 1799950000000, from SERIAL_KEY_EXPRESSION). "sn 001", " SN  001" and "SN 001" are the same meter; "SN-001" and "SN001" are not (nothing else is normalised: dashes, zeros and
 *               letters are the vendor's). Every comparison with a stored serial number puts the same expression on both sides (serialKeySql), so the code never has to guess what the database will decide.
 *               The same goes for the lock two writers of one serial number take: its key is computed by the database too (MeterDuplicateService.lockKeys).
 *
 * The code deliberately has NO key function of its own: it was compared with MySQL 8 on every character of the first two Unicode planes, and no normalisation written in JavaScript can follow the
 * database's collation (full-width forms, other scripts' digits and a few hundred newer letters differ). Whitespace is the one thing both sides do the same way, so that is what canonicalSerial mirrors.
 */

/** Whitespace as the database sees it (ICU `[[:space:]]`: the Unicode White_Space set). */
// The code points are listed (not written as characters or escapes) so no line separator ever sits inside a regular expression literal.
const WHITESPACE_CODE_POINTS = [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000];
const WHITESPACE_RANGE = [0x2000, 0x200a];
const WHITESPACE_CLASS =
  WHITESPACE_CODE_POINTS.map((code) => String.fromCharCode(code)).join("") + String.fromCharCode(WHITESPACE_RANGE[0]) + "-" + String.fromCharCode(WHITESPACE_RANGE[1]);
const WHITESPACE_RUN = new RegExp("[" + WHITESPACE_CLASS + "]+", "g");

/** The stored form of a serial number, or null when there is none. */
export function canonicalSerial(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(WHITESPACE_RUN, ' ').trim();
  return text === '' ? null : text;
}

/**
 * The SQL that computes the key from a column. MUST equal what the migration creates the generated column with and what the entities map it with (a spec checks all three, and TypeORM compares
 * the text registered in `typeorm_metadata` with the entity's).
 */
export const SERIAL_KEY_EXPRESSION = "NULLIF(UPPER(TRIM(REGEXP_REPLACE(`serial_number`, '[[:space:]]+', ' '))), '')";

/**
 * The SQL that gives a value its EQUIVALENCE TOKEN: the hash of the collation's sort key of its serial key. Two serial numbers get the same token exactly when the database treats them as the same
 * serial number (case, whitespace, accents, full-width forms, other scripts' digits, ß/SS, Æ/AE …). The advisory lock of a serial number and the master-import matcher both use it, so neither has
 * to guess what the database will decide. `collation` is the one `serial_number` carries (validated by the caller before it is put into SQL).
 */
export function serialTokenSql(valueSql: string, collation: string): string {
  return `SHA2(HEX(WEIGHT_STRING(${serialKeySql(valueSql)} COLLATE ${collation})), 256)`;
}

/** The same expression over another column reference (`m.serial_number`), for the queries that compare a key without relying on the generated column being there yet. */
export function serialKeySql(column: string): string {
  return `NULLIF(UPPER(TRIM(REGEXP_REPLACE(${column}, '[[:space:]]+', ' '))), '')`;
}

/** What a value is, in words, for an error message that must say what was wrong with it. */
export function describeValueKind(value: unknown): string {
  if (Array.isArray(value)) return 'a list';
  if (typeof value === 'boolean') return 'true/false';
  if (typeof value === 'number') return Number.isFinite(value) ? 'a number that cannot be kept exactly' : 'not a number';
  if (typeof value === 'object' && value !== null) return 'an object';
  return typeof value;
}

/**
 * Reads a value a provider sent for a TEXT field. Text is text; a whole number is accepted as the digits it is (a numeric serial number is common); an object, a list, true/false and a number that
 * cannot be kept exactly are NOT turned into text ("[object Object]", "true") — they are refused with the field named. null / blank means "no value".
 */
export function readTextField(label: string, raw: unknown): { value: string | null } | { error: string } {
  if (raw === null || raw === undefined) return { value: null };
  if (typeof raw === 'string') return { value: raw };
  if (typeof raw === 'number' && Number.isSafeInteger(raw)) return { value: String(raw) };
  return { error: `${label} must be text, not ${describeValueKind(raw)}.` };
}
