/**
 * Calendar-date helpers for the operations side (meter assignments, reading checks).
 *
 * The business runs on Dubai time (the nightly SFTP run is scheduled in that zone), so "today" for an assignment or a
 * "reading date in the future" check is today in `Asia/Dubai`, not the server's zone and not UTC: between 20:00 and 24:00 UTC
 * the Dubai date is already tomorrow's.
 */
export const BUSINESS_TIME_ZONE = 'Asia/Dubai';

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Today's date as YYYY-MM-DD in the business time zone. */
export function todayInBusinessZone(now: Date = new Date()): string {
  // The en-CA locale writes a date as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** True only for a real calendar date written as YYYY-MM-DD (so '2026-13-40' and '9/28/2026' are refused before MySQL sees them). */
export function isValidIsoDate(raw: string | null | undefined): boolean {
  const text = (raw ?? '').trim();
  const m = ISO_DATE.exec(text);
  if (!m) return false;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (year < 1900 || year > 2100) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

/** `YYYY-MM-DD` of the day before / after, by calendar arithmetic (no time zone involved). */
export function addDaysIso(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (negative when `to` is earlier). Both are YYYY-MM-DD. */
export function daysBetweenIso(from: string, to: string): number {
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000);
}
