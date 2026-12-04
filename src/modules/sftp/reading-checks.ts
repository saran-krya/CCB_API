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
 *
 * Every check that applies is reported (evaluateReadingChecks), each with the risk points it adds and whether it is BLOCKING (a reading with a blocking finding is never auto-approved,
 * whatever the risk setting says). The reading stores the worst one in `anomaly_code`; evaluateReading keeps the original "the first / worst finding" contract for callers that want one.
 */

/** Limits the checks use. The defaults are the ones approved on 2026-11-18 (the first three); an administrator may tune them all in Settings > Attributes. */
export interface ReadingCheckSettings {
  /** This many identical readings in a row (this one included) from a meter that used to consume = stuck. */
  stuckReadings: number;
  /** A day's consumption above this many times the meter's recent average = spike. */
  spikeMultiplier: number;
  /** The recent history must span at least this many days before a spike can be called (a new meter has no "normal" yet). */
  spikeMinHistoryDays: number;
  /** A day's consumption above this many times the LARGEST day the meter has accepted recently = excessive (0 switches the check off). */
  maxDailyMultiple: number;
  /** A day's consumption above this many kWh is excessive whatever the history says (0 = no hard limit). */
  hardMaxDailyKwh: number;
}

export const DEFAULT_READING_CHECK_SETTINGS: ReadingCheckSettings = {
  stuckReadings: 3,
  spikeMultiplier: 3,
  spikeMinHistoryDays: 7,
  maxDailyMultiple: 5,
  hardMaxDailyKwh: 0,
};

/** How many of the meter's most recent accepted readings feed the "recent average". */
export const RECENT_AVERAGE_READINGS = 31;

/** The recent history must span at least this many days before the "largest day" rule is applied. */
const EXCESSIVE_MIN_HISTORY_DAYS = 14;

/** An accepted reading of the meter (approved, with a value), as the checks see it. */
export interface HistoricReading {
  date: string;
  value: number;
}

/** A VERIFIED reset / roll-over / baseline correction of the meter's register (meter_events): from `eventDate` on, the register restarts at `baselineAfter`. */
export interface VerifiedMeterEvent {
  id: number;
  eventType: 'reset' | 'rollover' | 'baseline_correction';
  eventDate: string;
  readingBefore: number | null;
  baselineAfter: number;
}

/** The issued bill that covers the reading's unit and date. */
export interface BilledCoverage {
  billReference: string | null;
  periodStart: string;
  periodEnd: string;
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
  /** Verified register events of the meter dated on or before the reading, in any order: a reading after one is compared with the register as it restarted, not with the old one. */
  events?: readonly VerifiedMeterEvent[];
  /** The day the meter's assignment ended BECAUSE IT WAS REPLACED, when the reading is not covered by any assignment: the old device is still reporting. */
  replacedOn?: string | null;
  /** An issued (not cancelled) bill covers the reading's unit and date. */
  billed?: BilledCoverage | null;
  /** The meter's registered unit of measure and the reading's unit, both as written. */
  meterUnitOfMeasure?: string | null;
  readingUnit?: string | null;
  /** The source is set up for certain communities / properties and this meter lies outside them: the sentence saying so. */
  outOfScope?: string | null;
}

export interface ReadingCheckFinding {
  code: ReadingAnomalyCode;
  severity: AnomalySeverity;
  message: string;
  /** What the finding adds to the reading's risk score (0-100). */
  points: number;
  /** A reading with a blocking finding is never auto-approved. */
  blocking: boolean;
  /** The figures behind it: names and numbers only. */
  details?: Record<string, unknown>;
}

/**
 * How much each finding weighs, and whether it blocks automatic approval. One table, so the score, the approval rule and every screen read the same numbers. The row-level
 * validation findings (VAL-001 … 006, made by ValidationService) are listed too: they all block, because a reading with no meter, value, date or unit is not a reading.
 */
export const FINDING_WEIGHTS: Record<ReadingAnomalyCode, { points: number; blocking: boolean }> = {
  [ReadingAnomalyCode.MISSING_METER_ID]: { points: 90, blocking: true },
  [ReadingAnomalyCode.MISSING_READING_VALUE]: { points: 70, blocking: true },
  [ReadingAnomalyCode.NON_NUMERIC_READING_VALUE]: { points: 70, blocking: true },
  [ReadingAnomalyCode.NEGATIVE_READING_VALUE]: { points: 55, blocking: true },
  [ReadingAnomalyCode.MISSING_READING_DATE]: { points: 25, blocking: true },
  [ReadingAnomalyCode.MISSING_UNIT]: { points: 25, blocking: true },
  [ReadingAnomalyCode.UNMAPPED_METER]: { points: 60, blocking: true },
  [ReadingAnomalyCode.READING_DECREASED]: { points: 70, blocking: true },
  [ReadingAnomalyCode.STUCK_METER]: { points: 30, blocking: false },
  [ReadingAnomalyCode.CONSUMPTION_SPIKE]: { points: 40, blocking: false },
  [ReadingAnomalyCode.FUTURE_DATE]: { points: 40, blocking: true },
  [ReadingAnomalyCode.REPLACED_DEVICE]: { points: 80, blocking: true },
  [ReadingAnomalyCode.BILLED_PERIOD]: { points: 85, blocking: true },
  [ReadingAnomalyCode.EXCESSIVE_CONSUMPTION]: { points: 55, blocking: false },
  [ReadingAnomalyCode.UNIT_MISMATCH]: { points: 35, blocking: false },
  // a meter outside the communities / properties its source is set up for: the source is probably mapped to the wrong meter, so the reading is held for a person, never approved by the system
  [ReadingAnomalyCode.OUT_OF_SCOPE_METER]: { points: 45, blocking: true },
};

const fmt = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(4).replace(/0+$/, '').replace(/\.$/, ''));

const finding = (code: ReadingAnomalyCode, severity: AnomalySeverity, message: string, details?: Record<string, unknown>): ReadingCheckFinding => ({
  code,
  severity,
  message,
  points: FINDING_WEIGHTS[code].points,
  blocking: FINDING_WEIGHTS[code].blocking,
  ...(details ? { details } : {}),
});

/** A unit of measure compared the way people write it: case, spaces, dots and the superscript ³ do not matter (`kWh` = `KWH` = `kw.h`, `m³` = `m3`). */
export function normalizeUnitOfMeasure(unit: string | null | undefined): string {
  return (unit ?? '').toLowerCase().replace(/³/g, '3').replace(/[\s._-]+/g, '');
}

/** Energy units a meter's register may be in while its source still delivers kWh (a source with a conversion always hands over kWh, whatever the register itself counts in). */
const ENERGY_UNITS = new Set(['kwh', 'mwh', 'gwh', 'wh', 'gj', 'mj', 'kj', 'btu', 'trh', 'rth']);

/** Whether a reading's unit is consistent with the unit the meter is registered with. Either side unknown = consistent (nothing to compare). */
export function unitsConsistent(meterUnitOfMeasure: string | null | undefined, readingUnit: string | null | undefined): boolean {
  const meter = normalizeUnitOfMeasure(meterUnitOfMeasure);
  const reading = normalizeUnitOfMeasure(readingUnit);
  if (!meter || !reading || meter === reading) return true;
  return reading === 'kwh' && ENERGY_UNITS.has(meter);
}

/**
 * The register as the reading sees it once VERIFIED events are taken into account: the newest event on or before the reading is a discontinuity — readings dated before it belong to the
 * old register and are left out of every comparison, and the first reading after it must not be below the value the register restarted at (`baselineAfter`).
 */
export function applyMeterEvents(
  history: readonly HistoricReading[],
  commissioning: HistoricReading | null | undefined,
  events: readonly VerifiedMeterEvent[] | undefined,
): { history: readonly HistoricReading[]; previous: HistoricReading | null; event: VerifiedMeterEvent | null } {
  const newest = (events ?? []).reduce<VerifiedMeterEvent | null>((best, e) => (!best || e.eventDate > best.eventDate ? e : best), null);
  if (!newest) return { history, previous: history[0] ?? commissioning ?? null, event: null };
  const after = history.filter((h) => h.date >= newest.eventDate);
  return { history: after, previous: after[0] ?? { date: newest.eventDate, value: newest.baselineAfter }, event: newest };
}

/** Every finding for one reading, worst first (ties keep the order the checks ran in). Empty when it passes every check. */
export function evaluateReadingChecks(input: ReadingCheckInput): ReadingCheckFinding[] {
  const { meterCode, readingDate, value, settings } = input;

  if (!input.known) {
    return [finding(ReadingAnomalyCode.UNMAPPED_METER, AnomalySeverity.HIGH, `Meter ${meterCode} is not registered in CCB, so this reading cannot be linked to a unit`)];
  }
  if (!input.mapped) {
    if (input.replacedOn) {
      return [
        finding(
          ReadingAnomalyCode.REPLACED_DEVICE,
          AnomalySeverity.HIGH,
          `Meter ${meterCode} was replaced on ${input.replacedOn}; this reading is dated ${readingDate}, after the replacement — the old device is still reporting`,
          { replacedOn: input.replacedOn },
        ),
      ];
    }
    return [finding(ReadingAnomalyCode.UNMAPPED_METER, AnomalySeverity.HIGH, `Meter ${meterCode} was not mapped to a unit on ${readingDate}, so this reading cannot be linked to a unit`)];
  }
  if (readingDate > input.today) {
    return [finding(ReadingAnomalyCode.FUTURE_DATE, AnomalySeverity.MEDIUM, `Reading date ${readingDate} is in the future (today is ${input.today})`)];
  }

  const found: ReadingCheckFinding[] = [];

  // checks that do not depend on the value
  if (input.billed) {
    const ref = input.billed.billReference ? ` ${input.billed.billReference}` : '';
    found.push(
      finding(
        ReadingAnomalyCode.BILLED_PERIOD,
        AnomalySeverity.HIGH,
        `Reading ${readingDate} falls in the period of the issued bill${ref} (${input.billed.periodStart} to ${input.billed.periodEnd}): it cannot change that bill — a person decides whether a billing adjustment is needed`,
        { billReference: input.billed.billReference, periodStart: input.billed.periodStart, periodEnd: input.billed.periodEnd },
      ),
    );
  }
  if (!unitsConsistent(input.meterUnitOfMeasure, input.readingUnit)) {
    found.push(
      finding(
        ReadingAnomalyCode.UNIT_MISMATCH,
        AnomalySeverity.MEDIUM,
        `The reading is in "${input.readingUnit}" but meter ${meterCode} is registered in "${input.meterUnitOfMeasure}" — check the source's unit conversion and the meter identifier mapping`,
        { meterUnitOfMeasure: input.meterUnitOfMeasure, readingUnit: input.readingUnit },
      ),
    );
  }
  if (input.outOfScope) {
    found.push(finding(ReadingAnomalyCode.OUT_OF_SCOPE_METER, AnomalySeverity.MEDIUM, input.outOfScope));
  }

  if (value !== null) {
    const { history, previous, event } = applyMeterEvents(input.history, input.commissioning, input.events);

    if (previous && value < previous.value) {
      // a counter that went backwards: nothing else about the value is worth judging
      const why = event ? `the register restarted at ${fmt(event.baselineAfter)} on ${event.eventDate} (verified ${event.eventType.replace('_', ' ')})` : 'the meter counter went backwards';
      found.push(
        finding(
          ReadingAnomalyCode.READING_DECREASED,
          AnomalySeverity.HIGH,
          `Reading ${fmt(value)} is lower than the previous reading ${fmt(previous.value)} (${previous.date}) — ${why}`,
          { previousValue: previous.value, previousDate: previous.date, ...(event ? { eventId: event.id } : {}) },
        ),
      );
    } else {
      if (previous && history.length >= 2) {
        const window = history.slice(0, RECENT_AVERAGE_READINGS);
        const oldest = window[window.length - 1];
        const newest = window[0];
        const spanDays = daysBetweenIso(oldest.date, newest.date);
        const averagePerDay = spanDays > 0 ? (newest.value - oldest.value) / spanDays : 0;
        const days = Math.max(1, daysBetweenIso(previous.date, readingDate));
        const perDay = (value - previous.value) / days;

        if (spanDays >= settings.spikeMinHistoryDays && averagePerDay > 0 && perDay > settings.spikeMultiplier * averagePerDay) {
          found.push(
            finding(
              ReadingAnomalyCode.CONSUMPTION_SPIKE,
              AnomalySeverity.MEDIUM,
              `Consumption of ${fmt(value - previous.value)} over ${days} day(s) is ${fmt(Math.round((perDay / averagePerDay) * 10) / 10)}× the meter's recent average of ${fmt(Math.round(averagePerDay * 100) / 100)} per day`,
              { perDay, averagePerDay, multiplier: settings.spikeMultiplier },
            ),
          );
        }

        if (settings.maxDailyMultiple > 0 && spanDays >= EXCESSIVE_MIN_HISTORY_DAYS) {
          let largest = 0;
          for (let i = 0; i + 1 < window.length; i += 1) {
            const gap = Math.max(1, daysBetweenIso(window[i + 1].date, window[i].date));
            largest = Math.max(largest, (window[i].value - window[i + 1].value) / gap);
          }
          if (largest > 0 && perDay > settings.maxDailyMultiple * largest) {
            found.push(
              finding(
                ReadingAnomalyCode.EXCESSIVE_CONSUMPTION,
                AnomalySeverity.MEDIUM,
                `Consumption of ${fmt(Math.round(perDay * 100) / 100)} per day is more than ${fmt(settings.maxDailyMultiple)}× the largest day this meter has had recently (${fmt(Math.round(largest * 100) / 100)})`,
                { perDay, largestDay: largest, multiple: settings.maxDailyMultiple },
              ),
            );
          }
        }
      }

      if (previous && settings.hardMaxDailyKwh > 0 && !found.some((f) => f.code === ReadingAnomalyCode.EXCESSIVE_CONSUMPTION)) {
        const days = Math.max(1, daysBetweenIso(previous.date, readingDate));
        const perDay = (value - previous.value) / days;
        if (perDay > settings.hardMaxDailyKwh) {
          found.push(
            finding(
              ReadingAnomalyCode.EXCESSIVE_CONSUMPTION,
              AnomalySeverity.MEDIUM,
              `Consumption of ${fmt(Math.round(perDay * 100) / 100)} per day is above the configured limit of ${fmt(settings.hardMaxDailyKwh)} per day`,
              { perDay, hardMaxDailyKwh: settings.hardMaxDailyKwh },
            ),
          );
        }
      }

      if (settings.stuckReadings >= 2 && history.length >= settings.stuckReadings - 1) {
        const sameAsThis = history.slice(0, settings.stuckReadings - 1).every((h) => h.value === value);
        const usedToConsume = history.some((h) => h.value !== value);
        if (sameAsThis && usedToConsume) {
          found.push(
            finding(
              ReadingAnomalyCode.STUCK_METER,
              AnomalySeverity.MEDIUM,
              `Reading ${fmt(value)} is unchanged for ${settings.stuckReadings} readings in a row (since ${history[settings.stuckReadings - 2].date}) from a meter that was consuming`,
              { readings: settings.stuckReadings },
            ),
          );
        }
      }
    }
  }

  // worst first; Array.prototype.sort is stable, so equal weights keep the order the checks ran in
  return found.sort((a, b) => b.points - a.points);
}

/** The finding for one reading — the worst — or null when it passes every check (the original contract: one finding or none). */
export function evaluateReading(input: ReadingCheckInput): ReadingCheckFinding | null {
  return evaluateReadingChecks(input)[0] ?? null;
}

/** Reads one attribute value the administrator may have set; anything unusable falls back to the default, and the result is kept inside sane bounds. */
export function readSetting(raw: string | null | undefined, fallback: number, min: number, max: number): number {
  const n = Number((raw ?? '').trim());
  if (!raw || !Number.isFinite(n) || n < min || n > max) return fallback;
  return n;
}
