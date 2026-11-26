import { daysBetweenIso } from '../../common/utils/business-date.util';
import { ReadingAnomalyCode } from './entities/meter-reading.entity';
import { AnomalySeverity } from './validation.service';

/**
 * Automatic checks of a reading against the meter's own history and its mapping — the checks the row-by-row file validation cannot make
 * (it sees one row at a time). Pure functions: the ingestion loads the history and the settings, this decides.
 *
 * A finding only FLAGS the reading for human review (anomaly + pending). It never deletes, changes or rejects a reading, and it never
 * touches billing: it reaches billing only the way every anomaly already does, through the readiness gate that holds a property back
 * while an anomaly in its period is unresolved.
 */

/** Limits the checks use. The defaults are the ones approved on 2026-11-18; an administrator may tune them in Settings > Attributes. */
export interface ReadingCheckSettings {
  /** This many identical readings in a row (this one included) from a meter that used to consume = stuck. */
  stuckReadings: number;
  /** A day's consumption above this many times the meter's recent average = spike. */
  spikeMultiplier: number;
  /** The recent history must span at least this many days before a spike can be called (a new meter has no "normal" yet). */
  spikeMinHistoryDays: number;
}

export const DEFAULT_READING_CHECK_SETTINGS: ReadingCheckSettings = {
  stuckReadings: 3,
  spikeMultiplier: 3,
  spikeMinHistoryDays: 7,
};

/** How many of the meter's most recent accepted readings feed the "recent average". */
export const RECENT_AVERAGE_READINGS = 31;

/** An accepted reading of the meter (approved, with a value), as the checks see it. */
export interface HistoricReading {
  date: string;
  value: number;
}

export interface ReadingCheckInput {
  meterCode: string;
  readingDate: string;
  /** The parsed value; null when the row has no usable value (the row-level validation already flags that, nothing to compare). */
  value: number | null;
  /** The meter exists in the registry. */
  known: boolean;
  /** The meter was mapped to a unit on the reading date. */
  mapped: boolean;
  /** Accepted readings of this meter dated STRICTLY BEFORE the reading, newest first. */
  history: readonly HistoricReading[];
  /** The reading recorded when the meter was commissioned on its unit: the floor for the first readings, when there is no history yet. */
  commissioning?: HistoricReading | null;
  today: string;
  settings: ReadingCheckSettings;
}

export interface ReadingCheckFinding {
  code: ReadingAnomalyCode;
  severity: AnomalySeverity;
  message: string;
}

const fmt = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(4).replace(/0+$/, '').replace(/\.$/, ''));

/** The finding for one reading, or null when it passes every check. The first check that fires wins (most fundamental first). */
export function evaluateReading(input: ReadingCheckInput): ReadingCheckFinding | null {
  const { meterCode, readingDate, value, history, settings } = input;

  if (!input.known) {
    return {
      code: ReadingAnomalyCode.UNMAPPED_METER,
      severity: AnomalySeverity.HIGH,
      message: `Meter ${meterCode} is not registered in CCB, so this reading cannot be linked to a unit`,
    };
  }
  if (!input.mapped) {
    return {
      code: ReadingAnomalyCode.UNMAPPED_METER,
      severity: AnomalySeverity.HIGH,
      message: `Meter ${meterCode} was not mapped to a unit on ${readingDate}, so this reading cannot be linked to a unit`,
    };
  }
  if (readingDate > input.today) {
    return {
      code: ReadingAnomalyCode.FUTURE_DATE,
      severity: AnomalySeverity.MEDIUM,
      message: `Reading date ${readingDate} is in the future (today is ${input.today})`,
    };
  }
  if (value === null) return null;

  const previous: HistoricReading | null = history[0] ?? input.commissioning ?? null;

  if (previous && value < previous.value) {
    return {
      code: ReadingAnomalyCode.READING_DECREASED,
      severity: AnomalySeverity.HIGH,
      message: `Reading ${fmt(value)} is lower than the previous reading ${fmt(previous.value)} (${previous.date}) — the meter counter went backwards`,
    };
  }

  if (previous && history.length >= 2) {
    const window = history.slice(0, RECENT_AVERAGE_READINGS);
    const oldest = window[window.length - 1];
    const newest = window[0];
    const spanDays = daysBetweenIso(oldest.date, newest.date);
    const averagePerDay = spanDays > 0 ? (newest.value - oldest.value) / spanDays : 0;
    if (spanDays >= settings.spikeMinHistoryDays && averagePerDay > 0) {
      const days = Math.max(1, daysBetweenIso(previous.date, readingDate));
      const perDay = (value - previous.value) / days;
      if (perDay > settings.spikeMultiplier * averagePerDay) {
        return {
          code: ReadingAnomalyCode.CONSUMPTION_SPIKE,
          severity: AnomalySeverity.MEDIUM,
          message: `Consumption of ${fmt(value - previous.value)} over ${days} day(s) is ${fmt(Math.round((perDay / averagePerDay) * 10) / 10)}× the meter's recent average of ${fmt(Math.round(averagePerDay * 100) / 100)} per day`,
        };
      }
    }
  }

  if (settings.stuckReadings >= 2 && history.length >= settings.stuckReadings - 1) {
    const sameAsThis = history.slice(0, settings.stuckReadings - 1).every((h) => h.value === value);
    const usedToConsume = history.some((h) => h.value !== value);
    if (sameAsThis && usedToConsume) {
      return {
        code: ReadingAnomalyCode.STUCK_METER,
        severity: AnomalySeverity.MEDIUM,
        message: `Reading ${fmt(value)} is unchanged for ${settings.stuckReadings} readings in a row (since ${history[settings.stuckReadings - 2].date}) from a meter that was consuming`,
      };
    }
  }

  return null;
}

/** Reads one attribute value the administrator may have set; anything unusable falls back to the default, and the result is kept inside sane bounds. */
export function readSetting(raw: string | null | undefined, fallback: number, min: number, max: number): number {
  const n = Number((raw ?? '').trim());
  if (!raw || !Number.isFinite(n) || n < min || n > max) return fallback;
  return n;
}
