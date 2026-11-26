import { formatReadingValue, parseReadingNumber } from '../../sftp/reading-values.util';
import { instantToZonedDate, parseDateTime, parseTimeOfDay, zonedToInstant } from './date-parser';
import { FieldRule, MapResult, MappedReading, MappingConfig, RawRecord, RejectedRow, TransformStep } from './mapping.types';
import { getFirstByPath, parsePath } from './safe-path';
import { buildConversionTable, CANONICAL_UNIT, normalizeToKwh } from './unit-normalization';

/** A mapping that cannot be applied to this payload at all (as opposed to a single bad row). */
export class MappingError extends Error {}

/** Input longer than this is never matched against an administrator-supplied regular expression (bounds the worst case of a pathological pattern). */
export const MAX_REGEX_INPUT = 200;

/** True when a `{` at `i` opens a quantifier with a FIXED count (`{3}`): it cannot make a repeated group backtrack, unlike `{1,3}` or `{2,}`. */
const isFixedCount = (pattern: string, i: number): boolean => /^\{\d+\}/.test(pattern.slice(i));
const isAnyQuantifier = (pattern: string, i: number): boolean => /^\{\d+(,\d*)?\}/.test(pattern.slice(i));

/**
 * A conservative check of an administrator's regular expression: valid, short, no back-references, and no group that is REPEATED while its own body can repeat or
 * choose — alternation or a quantifier inside a quantified group (`(a|aa)+`, `(\\d+\\.?)+`, `(([a-z])+.)+`) is what makes a backtracking engine take exponential time.
 * It errs on the side of refusing: a pattern that is refused can nearly always be written without the repeated group (`[ab]+` for `(a|b)+`). Combined with the
 * input cap (MAX_REGEX_INPUT) this keeps every accepted pattern cheap; fixed counts such as `(\\d{3})+` are fine.
 */
export function isSafeRegex(pattern: string): boolean {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > 120) return false;
  if (/\\[1-9]/.test(pattern)) return false; // back-references
  try {
    new RegExp(pattern);
  } catch {
    return false;
  }
  const stack: Array<{ risky: boolean }> = [];
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i];
    if (c === '\\') {
      i += 1; // an escaped character is a literal (or a class like \d): never structure
    } else if (c === '[') {
      // a character class: its contents are literals; skip to the closing bracket
      i += 1;
      if (pattern[i] === '^') i += 1;
      if (pattern[i] === ']') i += 1;
      while (i < pattern.length && pattern[i] !== ']') i += pattern[i] === '\\' ? 2 : 1;
    } else if (c === '(') {
      stack.push({ risky: false });
      if (pattern[i + 1] === '?') {
        // (?: (?= (?! (?<= (?<! (?<name>  — the marker is not a quantifier
        if (pattern[i + 2] === '<' && pattern[i + 3] !== '=' && pattern[i + 3] !== '!') i = pattern.indexOf('>', i);
        else i += pattern[i + 2] === '<' ? 3 : 2;
        if (i < 0) return false;
      }
    } else if (c === ')') {
      const group = stack.pop();
      const next = pattern[i + 1];
      const repeated = next === '*' || next === '+' || (next === '{' && isAnyQuantifier(pattern, i + 1));
      if (group && repeated && group.risky) return false;
    } else if (c === '|') {
      for (const group of stack) group.risky = true;
    } else if (c === '*' || c === '+' || c === '?' || (c === '{' && isAnyQuantifier(pattern, i) && !isFixedCount(pattern, i))) {
      for (const group of stack) group.risky = true;
    }
  }
  return stack.length === 0;
}

function boundedMatch(pattern: string, text: string): RegExpExecArray | null {
  if (text.length > MAX_REGEX_INPUT) return null;
  return new RegExp(pattern).exec(text);
}

export function applyTransforms(input: string, steps: readonly TransformStep[] = []): string {
  let value = input;
  for (const step of steps) {
    switch (step.op) {
      case 'trim':
        value = value.trim();
        break;
      case 'upper':
        value = value.toUpperCase();
        break;
      case 'lower':
        value = value.toLowerCase();
        break;
      case 'strip':
        value = [...value].filter((ch) => !step.chars.includes(ch)).join('');
        break;
      case 'replace':
        value = step.find ? value.split(step.find).join(step.with ?? '') : value;
        break;
      case 'prefix':
        value = `${step.value}${value}`;
        break;
      case 'suffix':
        value = `${value}${step.value}`;
        break;
      case 'substring':
        value = value.substring(step.start, step.end);
        break;
      case 'extract': {
        const match = isSafeRegex(step.pattern) ? boundedMatch(step.pattern, value) : null;
        value = match ? (match[step.group ?? 1] ?? '') : '';
        break;
      }
    }
  }
  return value;
}

/** The named groups of the file-name pattern (empty when there is no pattern). A name that does not match the pattern is a MappingError. */
export function fileNameGroups(mapping: Pick<MappingConfig, 'fileName'>, fileName?: string | null): Record<string, string> {
  if (!mapping.fileName?.pattern) return {};
  if (!isSafeRegex(mapping.fileName.pattern)) throw new MappingError('The file name pattern is not a safe regular expression.');
  const match = boundedMatch(mapping.fileName.pattern, fileName ?? '');
  if (!match) throw new MappingError(`The file name "${(fileName ?? '').slice(0, 80)}" does not match the configured pattern.`);
  return Object.fromEntries(Object.entries(match.groups ?? {}).map(([k, v]) => [k, v ?? '']));
}

const scalarToText = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
};

function readColumn(data: Record<string, unknown>, column: string): string {
  if (Object.prototype.hasOwnProperty.call(data, column)) return scalarToText(data[column]);
  const wanted = column.trim().toLowerCase();
  const key = Object.keys(data).find((k) => k.trim().toLowerCase() === wanted);
  return key === undefined ? '' : scalarToText(data[key]);
}

export function readField(record: RawRecord, rule: FieldRule | undefined, mapping: Pick<MappingConfig, 'format'>, groups: Record<string, string>): string {
  if (!rule) return '';
  let text = '';
  if (rule.const !== undefined) text = String(rule.const);
  else if (rule.fromFileName !== undefined) text = groups[rule.fromFileName] ?? '';
  else if (rule.from !== undefined) {
    if (mapping.format === 'csv' || mapping.format === 'xlsx') {
      text = readColumn((record.data ?? {}) as Record<string, unknown>, rule.from);
    } else {
      text = scalarToText(getFirstByPath(record.data, parsePath(rule.from)));
    }
  }
  text = applyTransforms(text, rule.transforms);
  if (text.trim() === '' && rule.default !== undefined) text = applyTransforms(rule.default, rule.transforms);
  return text;
}

const escapeForRegex = (c: string): string => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The reading's text in the one notation the ingestion core reads (`-1234.5`), according to the notation the source DECLARED. The declared notation is enforced:
 * a thousands separator is only removed where it really groups three digits, and a text that does not follow the declared notation (`12,5` when `,` is the
 * thousands mark; `1234.5` when `.` is the thousands mark) is passed on as it is, so the core flags it instead of silently rescaling it 10-1000 times.
 */
function valueText(raw: string, mapping: MappingConfig): string {
  const text = raw.trim();
  const { decimalSeparator, thousandsSeparator } = mapping.value;
  const dec = escapeForRegex(decimalSeparator);
  const sep = thousandsSeparator ? escapeForRegex(thousandsSeparator) : null;
  const toCanonical = (t: string) => (decimalSeparator === ',' ? t.replace(',', '.') : t);
  // plain digits with an optional fractional part
  if (new RegExp(`^[+-]?\\d+(?:${dec}\\d+)?$`).test(text)) return toCanonical(text);
  // digits grouped by the declared thousands separator: 1,234,567.89
  if (sep && new RegExp(`^[+-]?\\d{1,3}(?:${sep}\\d{3})+(?:${dec}\\d+)?$`).test(text)) return toCanonical(text.split(thousandsSeparator as string).join(''));
  // Not in the declared notation. A text that carries a separator the notation does not allow there (12,5 when "," is only a thousands mark; 1234.5 when "." is
  // the thousands mark and "," the decimal point) is AMBIGUOUS: it is made unreadable so the row keeps its raw text and is flagged for review, never guessed.
  const foreign = decimalSeparator === "," ? "." : ",";
  if (text.includes(foreign) || (thousandsSeparator && text.includes(thousandsSeparator))) return "";
  return text; // anything else is left as received for the number reader / the core to judge, exactly as before
}

/** Maps parsed records to CCB readings: extracts the canonical fields, parses the timestamp, converts the unit to kWh, and applies the daily pick rule.
 *  Rows with an unreadable meter id / date / value are PASSED ON (their raw text kept) so the ingestion core flags them for review exactly as it does for an SFTP
 *  file; only a unit that cannot be converted rejects a row, because a value in an unknown unit must never reach a reviewer as if it were kWh. */
export function mapRecords(records: readonly RawRecord[], mapping: MappingConfig, fileName?: string | null): MapResult {
  const groups = fileNameGroups(mapping, fileName);
  const conversions = buildConversionTable(mapping.units.conversions).table;
  const readings: MappedReading[] = [];
  const rejected: RejectedRow[] = [];

  for (const record of records) {
    const meterKey = readField(record, mapping.fields.meterKey, mapping, groups).trim();
    const dateText = readField(record, mapping.fields.readingDate, mapping, groups).trim();
    const timeText = mapping.fields.readingTime ? readField(record, mapping.fields.readingTime, mapping, groups).trim() : '';
    const unitText = mapping.fields.unit ? readField(record, mapping.fields.unit, mapping, groups).trim() : '';

    // date / time
    let readingDate = dateText;
    let observedAt: string | null = null;
    const parsedDate = parseDateTime(dateText, { format: mapping.date.format, timezone: mapping.date.timezone });
    if (parsedDate.ok) {
      readingDate = parsedDate.date;
      let instant = parsedDate.instant;
      if (!parsedDate.hasTime && timeText) {
        const time = parseTimeOfDay(timeText);
        if (time) {
          const [y, m, d] = parsedDate.date.split('-').map(Number);
          instant = zonedToInstant(y, m, d, time.h, time.mi, time.s, 0, mapping.date.timezone);
          readingDate = instantToZonedDate(instant, mapping.date.timezone);
        }
      }
      observedAt = instant ? instant.toISOString() : null;
    }

    // value + unit
    const parsedValue = parseReadingNumber(valueText(readField(record, mapping.fields.value, mapping, groups), mapping));
    let value: string;
    let unit: string;
    if (!parsedValue.ok) {
      value = readField(record, mapping.fields.value, mapping, groups).trim();
      unit = unitText || mapping.units.defaultUnit || (mapping.units.mode === 'strict' ? CANONICAL_UNIT : '');
    } else if (mapping.units.mode === 'passthrough') {
      value = formatReadingValue(parsedValue.value);
      unit = unitText || mapping.units.defaultUnit || '';
    } else {
      const normalized = normalizeToKwh(parsedValue.value, unitText, mapping.units, conversions);
      if (!normalized.ok) {
        rejected.push({ rowRef: record.ref, reason: normalized.reason, field: 'unit' });
        continue;
      }
      value = formatReadingValue(normalized.value);
      unit = normalized.unit;
    }

    readings.push({ meterKey, readingDate, observedAt, value, unit, rowRef: record.ref });
  }

  const picked = pickDaily(readings, mapping.date.pick);
  return {
    readings: picked.readings,
    rejected,
    stats: { received: records.length, mapped: picked.readings.length, rejected: rejected.length, pickedAway: picked.pickedAway },
  };
}

/** One reading per meter per day: among a meter's timestamped values of one day keep the last (or first) one. Rows without a time of day are never dropped here
 *  (the ingestion core's duplicate / conflict handling decides about those). */
export function pickDaily(readings: MappedReading[], pick: MappingConfig['date']['pick']): { readings: MappedReading[]; pickedAway: number } {
  if (pick === 'only') return { readings, pickedAway: 0 };
  const best = new Map<string, MappedReading>();
  for (const reading of readings) {
    if (!reading.observedAt || !/^\d{4}-\d{2}-\d{2}$/.test(reading.readingDate) || !reading.meterKey) continue;
    const key = `${reading.meterKey}\u0000${reading.readingDate}`;
    const current = best.get(key);
    if (!current) best.set(key, reading);
    else {
      const later = reading.observedAt > (current.observedAt as string);
      if ((pick === 'last_in_day' && later) || (pick === 'first_in_day' && !later && reading.observedAt !== current.observedAt)) best.set(key, reading);
    }
  }
  const kept: MappedReading[] = [];
  let pickedAway = 0;
  for (const reading of readings) {
    if (!reading.observedAt || !/^\d{4}-\d{2}-\d{2}$/.test(reading.readingDate) || !reading.meterKey) {
      kept.push(reading);
      continue;
    }
    if (best.get(`${reading.meterKey}\u0000${reading.readingDate}`) === reading) kept.push(reading);
    else pickedAway += 1;
  }
  return { readings: kept, pickedAway };
}

/** The canonical rows the ingestion core consumes (`meter_id`, `reading_date`, `reading_value`, `unit`), with each row's source reference and time of day. */
export function toCoreRows(readings: readonly MappedReading[], meterIdFor: (meterKey: string, readingDate: string) => string = (k) => k) {
  return {
    rows: readings.map((r) => ({ meter_id: meterIdFor(r.meterKey, r.readingDate), reading_date: r.readingDate, reading_value: r.value, unit: r.unit })),
    rowRefs: readings.map((r) => r.rowRef),
    observedAt: readings.map((r) => r.observedAt),
  };
}
