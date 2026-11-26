import { MS_PER_DAY } from '../../common/constants/time.constants';

/**
 * Opening / consumption / 30-day average of ONE stored reading, derived from that meter's history.
 *
 * The Readings List used to take `history[1]` as the opening of every row it showed. That is right only for the newest reading of a
 * meter: opened for a billing-cycle range, every earlier row got the wrong opening, consumption and deviation (the history is read
 * "as of" the end of the range and shared by all rows of the meter). The reading is now located in the history by id, and its own
 * predecessor is the opening.
 *
 * A reading that arrived with no usable value (blank, not numeric or out of range — kept on file as an anomaly) has no closing value,
 * so it has no consumption either; it never takes part in anybody else's opening or average. It used to be read as 0, which made the
 * next reading's consumption look like the whole meter total.
 */
export interface ReadingPoint {
  id: number;
  readingDate: string;
  readingValue?: string | number | null;
}

export interface ReadingConsumption {
  openingReading: number | null;
  closingReading: number | null;
  consumption: number | null;
  thirtyDayAvg: number | null;
  deviationPercent: number | null;
}

/** How many day-to-day differences make up the trailing average. */
export const TRAILING_AVERAGE_DAYS = 30;

/** Readings of one meter loaded for the maths: the trailing average's differences plus the reading itself. */
export const READING_HISTORY_ROWS = TRAILING_AVERAGE_DAYS + 1;

/** Ceiling for a very wide range request, so one call never loads years of readings per meter. */
export const MAX_READING_HISTORY_ROWS = 400;

/**
 * How many readings per meter to load. A single day needs the trailing window; a range (a billing cycle) needs the trailing window
 * BEHIND ITS FIRST DAY too, or the early rows of the range have no opening to measure from.
 */
export function historyRowsFor(startDate?: string | null, endDate?: string | null): number {
  if (!startDate || !endDate) return READING_HISTORY_ROWS;
  const days = Math.ceil((Date.parse(endDate) - Date.parse(startDate)) / MS_PER_DAY);
  return Number.isFinite(days) && days > 0 ? Math.min(days + READING_HISTORY_ROWS, MAX_READING_HISTORY_ROWS) : READING_HISTORY_ROWS;
}

/** A stored DECIMAL arrives as a string; blank / missing / not finite means "no value", never 0. */
export function readingNumber(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * @param reading     the reading being shown
 * @param historyDesc the meter's readings, newest first (the row being shown included when it carries a value)
 */
export function computeReadingConsumption(reading: ReadingPoint, historyDesc: readonly ReadingPoint[]): ReadingConsumption {
  const closingReading = readingNumber(reading.readingValue);
  const valued = historyDesc.filter((p) => readingNumber(p.readingValue) !== null);
  const at = closingReading === null ? -1 : valued.findIndex((p) => p.id === reading.id);

  const previous = at >= 0 ? valued[at + 1] : undefined;
  const openingReading = previous ? readingNumber(previous.readingValue) : null;
  const consumption = closingReading !== null && openingReading !== null ? closingReading - openingReading : null;

  const deltas: number[] = [];
  if (at >= 0) {
    for (let i = at; i < valued.length - 1 && deltas.length < TRAILING_AVERAGE_DAYS; i++) {
      deltas.push((readingNumber(valued[i].readingValue) as number) - (readingNumber(valued[i + 1].readingValue) as number));
    }
  }
  const thirtyDayAvg = deltas.length > 0 ? deltas.reduce((a, b) => a + b, 0) / deltas.length : null;
  const deviationPercent =
    thirtyDayAvg !== null && thirtyDayAvg !== 0 && consumption !== null ? ((consumption - thirtyDayAvg) / thirtyDayAvg) * 100 : null;

  return { openingReading, closingReading, consumption, thirtyDayAvg, deviationPercent };
}
