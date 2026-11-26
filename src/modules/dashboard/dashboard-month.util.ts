import { ISO_DATE_LENGTH } from '../../common/constants/time.constants';

/** The first and the last calendar day of a YYYY-MM month, as YYYY-MM-DD (UTC dates, the same way the bill dates are compared everywhere else). */
export function monthRange(month: string): { from: string; to: string } {
  const [year, monthNumber] = month.split('-').map(Number);
  const first = new Date(Date.UTC(year, monthNumber - 1, 1));
  // Day 0 of the next month is the last day of this one.
  const last = new Date(Date.UTC(year, monthNumber, 0));
  return { from: first.toISOString().slice(0, ISO_DATE_LENGTH), to: last.toISOString().slice(0, ISO_DATE_LENGTH) };
}

/** Today as YYYY-MM-DD (UTC) — what a due date is compared with to call a bill overdue. */
export function todayIso(now: Date = new Date()): string {
  return now.toISOString().slice(0, ISO_DATE_LENGTH);
}

/** An amount as it is shown: two decimals. */
export function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}
