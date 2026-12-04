import { MeterStatus } from './entities/meter-status.enum';

/**
 * Which sub meters are EXPECTED to report — the one definition behind every "expected / received / missing" figure of Daily Meter Readings (the dashboard cards, the
 * property and community summaries, the received-vs-missing trend and the Reading List's Missing rows), so they can never disagree with each other.
 *
 * A UNIT sub meter is expected on a day when it was MEASURING A UNIT that day: a Meter Assignment (`meter_assignments`: one sub meter on one unit, half-open
 * `[effective_from, effective_to)`, history never edited away) covers the day. That is what makes the count honest:
 *   - a meter in stock, never assigned, or whose assignment has ended is NOT expected (it measures nothing);
 *   - a meter that was replaced IS still expected on the days before its replacement — the closed assignment is history, and today's status of the meter
 *     (retired / inactive since) does not erase it;
 *   - the status of the meter matters only for the assignment that is still OPEN (it is measuring now), and only for today and later: an inactive meter that is still
 *     mapped is not expected TODAY, but the assignment itself is what says it was installed on an earlier day (there is no status history, and the current status alone
 *     must not rewrite the past);
 *   - a MASTER meter is never counted: only `sub_meters` rows are looked at, and a master meter has no unit.
 * A sub meter without a sub meter code cannot be matched to a reading (a reading carries the meter's code), so it is not expected either — as before.
 */
export interface ExpectedRange {
  /** YYYY-MM-DD, inclusive */
  start: string;
  /** YYYY-MM-DD, inclusive (equal to `start` for one day) */
  end: string;
}

/** Today as a YYYY-MM-DD in the server's local time — the same calendar the readings and the rest of the application use. */
export function localToday(now: Date = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/** The named parameters the two conditions below use (`today` is passed in only by a test). */
export function expectedParams(range: ExpectedRange, today: string = localToday()): { expectedStart: string; expectedEnd: string; expectedToday: string } {
  return { expectedStart: range.start, expectedEnd: range.end, expectedToday: today };
}

/**
 * SQL condition: the sub meter `alias` is expected on at least one day of [:expectedStart, :expectedEnd]. For one day D this is "an assignment covers D"; for a range it
 * is "an assignment overlaps the range". The meter's status counts only for an assignment that is still open, and only when the range reaches today or later
 * (:expectedToday): an open assignment of an inactive meter still places the meter on a unit on the earlier days.
 */
export function expectedSubMeterCondition(alias: string): string {
  return (
    `${alias}.sub_meter_code IS NOT NULL AND EXISTS (` +
    'SELECT 1 FROM meter_assignments ema ' +
    `WHERE ema.sub_meter_id = ${alias}.id AND ema.deleted_at IS NULL ` +
    'AND ema.effective_from <= :expectedEnd ' +
    'AND (ema.effective_to IS NULL OR ema.effective_to > :expectedStart) ' +
    `AND (ema.effective_to IS NOT NULL OR ${alias}.status = '${MeterStatus.ACTIVE}' OR :expectedEnd < :expectedToday))`
  );
}

/** SQL condition: no reading of the sub meter `alias` (a reading carries the meter's code) is dated inside [:expectedStart, :expectedEnd] — the meter is MISSING. */
export function noReadingCondition(alias: string): string {
  return (
    'NOT EXISTS (SELECT 1 FROM meter_readings err ' +
    `WHERE err.meter_id = ${alias}.sub_meter_code AND err.reading_date BETWEEN :expectedStart AND :expectedEnd AND err.deleted_at IS NULL)`
  );
}
