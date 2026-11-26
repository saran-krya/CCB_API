/**
 * Turns the date / timestamp text of a source into CCB's reading date (`YYYY-MM-DD`, the business day in the source's configured zone) and, when the
 * source sent a time of day, the instant it was taken. Formats are token patterns (no library, nothing executed): YYYY YY MM DD HH mm ss SSS and the
 * separators - / . : space T, plus the special formats `iso`, `epoch_s` and `epoch_ms`.
 */

export type ParsedTimestamp =
  | { ok: true; date: string; instant: Date | null; hasTime: boolean }
  | { ok: false; reason: string };

const TOKEN_REGEX: Record<string, string> = {
  YYYY: '(\\d{4})',
  YY: '(\\d{2})',
  MM: '(\\d{2})',
  DD: '(\\d{2})',
  HH: '(\\d{2})',
  mm: '(\\d{2})',
  ss: '(\\d{2})',
  SSS: '(\\d{3})',
};
const TOKEN_ORDER = ['YYYY', 'SSS', 'YY', 'MM', 'DD', 'HH', 'mm', 'ss'];

const pad2 = (n: number) => String(n).padStart(2, '0');
const isoDate = (y: number, m: number, d: number) => `${String(y).padStart(4, '0')}-${pad2(m)}-${pad2(d)}`;

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** Offset (ms) of `timeZone` from UTC at the instant `ts`. */
function zoneOffsetMs(ts: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(ts));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - Math.floor(ts / 1000) * 1000;
}

/** The instant at which the wall clock of `timeZone` showed the given local fields (two passes settle the daylight-saving edge). */
export function zonedToInstant(y: number, mo: number, d: number, h: number, mi: number, s: number, ms: number, timeZone: string): Date {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s, ms);
  let instant = guess - zoneOffsetMs(guess, timeZone);
  instant = guess - zoneOffsetMs(instant, timeZone);
  return new Date(instant);
}

/** The calendar date `instant` falls on in `timeZone`. */
export function instantToZonedDate(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return isoDate(get('year'), get('month'), get('day'));
}

function validCalendar(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return d <= last;
}

interface CompiledFormat {
  regex: RegExp;
  tokens: string[];
}
const compiledCache = new Map<string, CompiledFormat>();

function compileFormat(format: string): CompiledFormat {
  const cached = compiledCache.get(format);
  if (cached) return cached;
  const tokens: string[] = [];
  let pattern = '';
  let i = 0;
  while (i < format.length) {
    const token = TOKEN_ORDER.find((t) => format.startsWith(t, i));
    if (token) {
      tokens.push(token);
      pattern += TOKEN_REGEX[token];
      i += token.length;
    } else {
      const ch = format[i];
      if (!/[-/.: T]/.test(ch)) throw new Error(`"${ch}" is not allowed in a date format (use YYYY YY MM DD HH mm ss SSS and - / . : space T).`);
      pattern += ch === ' ' ? '\\s+' : ch === '.' ? '\\.' : ch === '/' ? '\\/' : ch === 'T' ? '[Tt]' : ch;
      i += 1;
    }
  }
  const compiled = { regex: new RegExp(`^${pattern}$`), tokens };
  compiledCache.set(format, compiled);
  return compiled;
}

/** True when `format` is a usable date format (checked when a mapping is saved). */
export function isValidDateFormat(format: string): boolean {
  if (format === 'iso' || format === 'epoch_s' || format === 'epoch_ms') return true;
  if (!format || format.length > 40) return false;
  try {
    const { tokens } = compileFormat(format);
    return tokens.includes('DD') && tokens.includes('MM') && (tokens.includes('YYYY') || tokens.includes('YY'));
  } catch {
    return false;
  }
}

const ISO_PATTERN = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?\s*(Z|z|[+-]\d{2}:?\d{2})?)?$/;

export function parseDateTime(raw: string, options: { format: string; timezone: string }): ParsedTimestamp {
  const text = (raw ?? '').trim();
  const { format, timezone } = options;
  if (!text) return { ok: false, reason: 'the date is empty' };

  if (format === 'epoch_s' || format === 'epoch_ms') {
    if (!/^\d{1,16}$/.test(text)) return { ok: false, reason: `"${text.slice(0, 30)}" is not an epoch number` };
    const ms = format === 'epoch_s' ? Number(text) * 1000 : Number(text);
    const instant = new Date(ms);
    if (Number.isNaN(instant.getTime())) return { ok: false, reason: 'the epoch value is out of range' };
    return { ok: true, date: instantToZonedDate(instant, timezone), instant, hasTime: true };
  }

  if (format === 'iso') {
    const m = ISO_PATTERN.exec(text);
    if (!m) return { ok: false, reason: `"${text.slice(0, 30)}" is not an ISO 8601 date` };
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (!validCalendar(y, mo, d)) return { ok: false, reason: `"${text.slice(0, 30)}" is not a real calendar date` };
    if (m[4] === undefined) return { ok: true, date: isoDate(y, mo, d), instant: null, hasTime: false };
    const [h, mi, s] = [Number(m[4]), Number(m[5]), Number(m[6] ?? 0)];
    if (h > 23 || mi > 59 || s > 59) return { ok: false, reason: `"${text.slice(0, 30)}" has an invalid time` };
    const ms = m[7] ? Number(m[7].slice(0, 3).padEnd(3, '0')) : 0;
    if (m[8]) {
      const zone = m[8].toUpperCase();
      const offsetMs = zone === 'Z' ? 0 : (zone.startsWith('-') ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.replace(':', '').slice(3, 5))) * 60_000;
      const instant = new Date(Date.UTC(y, mo - 1, d, h, mi, s, ms) - offsetMs);
      return { ok: true, date: instantToZonedDate(instant, timezone), instant, hasTime: true };
    }
    return { ok: true, date: isoDate(y, mo, d), instant: zonedToInstant(y, mo, d, h, mi, s, ms, timezone), hasTime: true };
  }

  let compiled: CompiledFormat;
  try {
    compiled = compileFormat(format);
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'invalid date format' };
  }
  const m = compiled.regex.exec(text);
  if (!m) return { ok: false, reason: `"${text.slice(0, 30)}" does not match the date format ${format}` };
  const fields: Record<string, number> = {};
  compiled.tokens.forEach((token, index) => {
    fields[token] = Number(m[index + 1]);
  });
  const y = fields.YYYY ?? 2000 + (fields.YY ?? 0);
  const [mo, d] = [fields.MM, fields.DD];
  if (!validCalendar(y, mo, d)) return { ok: false, reason: `"${text.slice(0, 30)}" is not a real calendar date` };
  const hasTime = compiled.tokens.includes('HH');
  if (!hasTime) return { ok: true, date: isoDate(y, mo, d), instant: null, hasTime: false };
  const [h, mi, s, ms] = [fields.HH, fields.mm ?? 0, fields.ss ?? 0, fields.SSS ?? 0];
  if (h > 23 || mi > 59 || s > 59) return { ok: false, reason: `"${text.slice(0, 30)}" has an invalid time` };
  return { ok: true, date: isoDate(y, mo, d), instant: zonedToInstant(y, mo, d, h, mi, s, ms, timezone), hasTime: true };
}

/** Parses `HH:mm[:ss]` (a separate time column) into h/m/s, or null. */
export function parseTimeOfDay(raw: string): { h: number; mi: number; s: number } | null {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec((raw ?? '').trim());
  if (!m) return null;
  const [h, mi, s] = [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
  return h > 23 || mi > 59 || s > 59 ? null : { h, mi, s };
}
