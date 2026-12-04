import { windowCovers } from '../meter/meter-mapping.rules';
import type { VerifiedMeterEvent } from '../sftp/reading-checks';

/**
 * Consumption of a unit whose meter was REPLACED inside a billing period, and the rules that decide whether a unit's meter data can be billed at all
 * (pure maths, no database).
 *
 * Why this exists. `BillingManagementService.calculateConsumption` measures a period as "the newest reading of the unit minus the oldest
 * reading of the unit". That is right while ONE meter measures the unit. After a replacement the unit's readings come from two registers
 * (the old meter's, which stops, and the new meter's, which starts near its opening reading), so the subtraction mixes two meters: the
 * result is negative (the bill is blocked) or silently wrong. This file measures each meter on its own and adds the parts up:
 *
 *   old meter : the period's opening reading of that meter  ->  the final reading recorded when it was taken off the unit
 *   new meter : the opening reading recorded when it took the unit over  ->  the period's closing reading of that meter
 *
 * and never subtracts a reading of one meter from a reading of another.
 *
 * Where the dates come from. `meter_assignments` holds, per meter and unit, a half-open window [effective_from, effective_to) (the
 * same convention `windowCovers` / the reading ingestion use: on the day of a replacement D the old window ends and the new one starts, so a
 * reading dated D belongs to exactly one of them). `final_reading` / `initial_reading` are the registers recorded at that hand-over. The
 * billing period is inclusive on both ends, like the `BETWEEN` of the single-meter calculation.
 *
 * When this applies. Only when a hand-over between two assignments of the unit lies inside the period (see `planMeterChain`). A unit with
 * no hand-over in the period stays on the original single-meter path, untouched — except that its readings must all come from ONE meter
 * (see `mixedMeterBlock`): readings of two meters under one assignment cannot be told apart by a subtraction, so the unit is blocked instead.
 *
 * Nothing here is invented: every boundary reading must exist, be consistent with the meter's other readings and be in order, otherwise the
 * unit is BLOCKED with the reason (a wrong bill is worse than a late one), exactly as the single-meter path blocks a negative result.
 *
 * The SAME functions answer for Billing Readiness (`checkMeterChangeBilling`), so what readiness calls ready is what billing will bill.
 */

/** One period a meter measured the unit, with the registers recorded when it started and when it stopped. */
export interface UnitAssignmentFact {
  id: number;
  unitId: number;
  subMeterId: number;
  subMeterCode: string | null;
  /** First day the meter measures the unit (inclusive). */
  effectiveFrom: string;
  /** The day it stopped (EXCLUSIVE); null = still open. */
  effectiveTo: string | null;
  /** The register when the meter started on the unit: the opening reading of a replacement. */
  initialReading: number | null;
  /** The register when the meter stopped: the closing reading of the meter that was replaced. */
  finalReading: number | null;
}

/** A stored reading of the unit inside the billing period. */
export interface PeriodReadingFact {
  id: number;
  /** The meter that sent it (null for a reading with no meter link: it can never be tied to a segment). */
  subMeterId: number | null;
  /** The meter's business code, when the caller has it (only used to word a message). */
  subMeterCode?: string | null;
  readingDate: string;
  /** null = the row has no usable value (blank, not numeric, out of range). */
  readingValue: number | null;
  /** The reading is NOT used: a reviewer rejected it, or it has not been approved (a reading that waits for review never enters a bill). It stays on file. */
  rejected: boolean;
}

/** A VERIFIED reset / roll-over / baseline correction of a meter's register, as the bill needs it (see meter_events). */
export type EventPoint = Pick<VerifiedMeterEvent, 'id' | 'eventType' | 'eventDate' | 'readingBefore' | 'baselineAfter'>;

/**
 * Consumption from `opening` to `closing` on a register that was reset, rolled over or re-baselined in between: every verified event splits the stretch into two registers, each measured on
 * its own — (the value just BEFORE the event − the stretch's start) + (the next stretch's end − the value the register restarted at, `baselineAfter`) — so the jump itself is never
 * consumption. Events are taken in date order. An event with no `readingBefore` recorded, or figures that contradict each other (a reading before the event below where the stretch started,
 * a closing below the restart value), BLOCK the unit with the reason: a wrong bill is worse than a late one.
 */
export function consumptionAcrossEvents(opening: number, closing: number, events: readonly EventPoint[]): { kind: 'ok'; consumption: number } | { kind: 'blocked'; reason: string } {
  let total = 0;
  let start = opening;
  for (const e of [...events].sort((a, b) => a.eventDate.localeCompare(b.eventDate))) {
    const what = e.eventType.replace('_', ' ');
    if (e.readingBefore === null || !Number.isFinite(e.readingBefore)) {
      return { kind: 'blocked', reason: `has a ${what} on ${e.eventDate} (event #${e.id}) with no reading before it recorded, so the consumption around it cannot be measured` };
    }
    if (e.readingBefore < start) {
      return { kind: 'blocked', reason: `has a ${what} on ${e.eventDate} (event #${e.id}) whose reading before it (${fmt(e.readingBefore)}) is lower than where the stretch started (${fmt(start)}) — the figures contradict each other` };
    }
    total += e.readingBefore - start;
    start = e.baselineAfter;
  }
  if (closing < start) {
    return { kind: 'blocked', reason: `reads ${fmt(closing)}, lower than the value its register restarted at (${fmt(start)}) — the figures contradict each other` };
  }
  total += closing - start;
  return { kind: 'ok', consumption: round4(total) };
}

/** Both ends inclusive, like the reading filter of the single-meter calculation. */
export interface BillingPeriod {
  start: string;
  end: string;
}

/** Why a unit's meter data cannot be billed. Readiness maps these to the page that fixes them. */
export type MeterBlockCode =
  | 'OVERLAPPING_METERS'
  | 'UNMETERED_GAP'
  | 'MISSING_OPENING_READING'
  | 'MISSING_FINAL_READING'
  | 'NO_METER_READING'
  | 'CONFLICTING_READINGS'
  | 'READING_BELOW_OPENING'
  | 'READING_ABOVE_FINAL'
  | 'NEGATIVE_CONSUMPTION'
  | 'NO_METERED_DAYS'
  | 'MIXED_METER_READINGS';

export interface MeterBlock {
  code: MeterBlockCode;
  /** One or two plain sentences: what is wrong and what to do about it. No bill-run wording: callers add their own. */
  reason: string;
  /** The meter at fault, when one is. */
  subMeterId?: number;
  /** The assignment whose recorded reading is missing / wrong, when there is one: what the "record the reading" action targets. */
  assignmentId?: number;
}

export type Blocked = { kind: 'blocked' } & MeterBlock;

export interface ChainSegment {
  assignment: UnitAssignmentFact;
  /** The meter took the unit over from the previous one inside the period: its opening is the recorded initial reading. */
  startsAtHandover: boolean;
  /** The next meter took the unit over from this one inside the period: its closing is the recorded final reading. */
  endsAtHandover: boolean;
  /** At least one day of the period lies inside its window. One that has none contributes nothing and needs no reading. */
  measuresDays: boolean;
}

export type MeterChainPlan =
  /** No hand-over inside the period: the original single-meter calculation applies, unchanged. */
  | { kind: 'single' }
  | { kind: 'chain'; segments: ChainSegment[] }
  | Blocked;

export interface SegmentConsumption {
  assignmentId: number;
  subMeterId: number;
  subMeterCode: string | null;
  opening: number;
  openingFrom: 'reading' | 'initial reading';
  closing: number;
  closingFrom: 'reading' | 'final reading';
  consumption: number;
}

export type ChainConsumption =
  | {
      kind: 'ok';
      consumption: number;
      segments: SegmentConsumption[];
      /** Readings of the unit in the period that belong to no segment (another meter / outside its window): left out, never subtracted. */
      ignoredReadings: number;
    }
  | Blocked;

const round4 = (n: number): number => Math.round(n * 10000) / 10000;
const fmt = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(4).replace(/0+$/, '').replace(/\.$/, ''));
const MS_PER_DAY = 86_400_000;
const previousDay = (iso: string): string => new Date(Date.parse(`${iso}T00:00:00Z`) - MS_PER_DAY).toISOString().slice(0, 10);
const label = (a: Pick<UnitAssignmentFact, 'id' | 'subMeterCode' | 'subMeterId'>): string => `meter ${a.subMeterCode ?? `#${a.subMeterId}`}`;
const isNumber = (value: number | null | undefined): value is number => typeof value === 'number' && Number.isFinite(value);

const block = (code: MeterBlockCode, reason: string, a?: Pick<UnitAssignmentFact, 'id' | 'subMeterId'>): Blocked => ({
  kind: 'blocked',
  code,
  reason,
  ...(a ? { subMeterId: a.subMeterId, assignmentId: a.id } : {}),
});

/** True when some day of the period is measured by this assignment (a window with no days, `from == to`, measures nothing). */
function measuresDays(a: UnitAssignmentFact, period: BillingPeriod): boolean {
  return a.effectiveFrom <= period.end && (a.effectiveTo === null || (a.effectiveTo > a.effectiveFrom && a.effectiveTo > period.start));
}

/**
 * Decides HOW a unit's period is measured, from its assignment history.
 *
 * A hand-over is a pair of consecutive assignments of the unit where the first ended on the day the second started (the replacement day D).
 * The period needs the multi-meter calculation exactly when such a D lies inside it (period start <= D <= period end):
 *
 *   - mid-period, last day and first day replacements, several replacements, or two on the same day  -> a chain
 *   - no assignment, one assignment, or a replacement entirely before / after the period                 -> single (original path)
 *   - two meters measured the unit in the period but with days between them where none did               -> blocked
 *     (consumption in those days was never measured; billing the rest would under-bill silently)
 *
 * A unit whose first meter simply started inside the period (an earlier gap, or no earlier assignment) is NOT a replacement: single.
 */
export function planMeterChain(assignments: readonly UnitAssignmentFact[], period: BillingPeriod): MeterChainPlan {
  const sorted = [...assignments].sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? -1 : a.effectiveFrom > b.effectiveFrom ? 1 : a.id - b.id));
  const inPeriod = sorted.filter((a) => a.effectiveFrom <= period.end && (a.effectiveTo === null || a.effectiveTo > period.start));
  if (inPeriod.length === 0) return { kind: 'single' };

  const chain = [...inPeriod];
  // Replacement on the FIRST day: the old window ends on the period's first day, so it has no day inside the period and is not in
  // `inPeriod` — but the hand-over IS inside the period, and the new meter's opening is the recorded initial reading.
  const first = inPeriod[0];
  const previous = sorted[sorted.indexOf(first) - 1];
  if (first.effectiveFrom === period.start && previous && previous.effectiveTo === first.effectiveFrom) chain.unshift(previous);

  if (chain.length < 2) return { kind: 'single' };

  for (let i = 0; i < chain.length - 1; i++) {
    const current = chain[i];
    const next = chain[i + 1];
    if (current.effectiveTo === null) {
      return block(
        'OVERLAPPING_METERS',
        `${label(current)} is still open on the unit while ${label(next)} also measures it (from ${next.effectiveFrom}) — the unit has overlapping meters. Resolve the meter assignment history for this unit.`,
        current,
      );
    }
    if (current.effectiveTo > next.effectiveFrom) {
      return block(
        'OVERLAPPING_METERS',
        `${label(current)} measured the unit until ${current.effectiveTo} but ${label(next)} already measured it from ${next.effectiveFrom} — the two assignments overlap. Resolve the meter assignment history for this unit.`,
        current,
      );
    }
    if (current.effectiveTo < next.effectiveFrom) {
      return block(
        'UNMETERED_GAP',
        `no meter measured the unit between ${current.effectiveTo} (${label(current)} was taken off) and ${next.effectiveFrom} (${label(next)} was mapped), so the consumption in between was never measured. Resolve the meter assignment history for this unit.`,
        current,
      );
    }
  }

  return {
    kind: 'chain',
    segments: chain.map((assignment, i) => ({
      assignment,
      startsAtHandover: i > 0,
      endsAtHandover: i < chain.length - 1,
      measuresDays: measuresDays(assignment, period),
    })),
  };
}

interface OwnReadings {
  /** The qualifying readings of the segment's own meter, inside its window and the period, oldest first. */
  list: PeriodReadingFact[];
}

/** Readings of the segment's own meter that qualify: the meter's, inside its window and the period, with a usable value, not rejected. */
function ownReadings(a: UnitAssignmentFact, readings: readonly PeriodReadingFact[], period: BillingPeriod): OwnReadings {
  const list = readings
    .filter(
      (r) =>
        r.subMeterId === a.subMeterId &&
        isNumber(r.readingValue) &&
        !r.rejected &&
        r.readingDate >= period.start &&
        r.readingDate <= period.end &&
        windowCovers(a, r.readingDate),
    )
    .sort((x, y) => (x.readingDate < y.readingDate ? -1 : x.readingDate > y.readingDate ? 1 : x.id - y.id));
  return { list };
}

/**
 * The reading on the earliest / latest day. Several readings on that day agree (a duplicate) or conflict: a conflict is not guessed at.
 * (The database and the ingestion allow one reading per meter and day, so a conflict means damaged data.)
 */
function edgeReading(own: OwnReadings, which: 'earliest' | 'latest'): { value: number; date: string } | { conflictOn: string } | null {
  if (own.list.length === 0) return null;
  const date = which === 'earliest' ? own.list[0].readingDate : own.list[own.list.length - 1].readingDate;
  const values = new Set(own.list.filter((r) => r.readingDate === date).map((r) => r.readingValue as number));
  if (values.size > 1) return { conflictOn: date };
  return { value: [...values][0], date };
}

/**
 * The consumption of a planned chain: the sum of each meter's own measurement. Returns `blocked` (with the reason) when a boundary reading
 * is missing, contradicts the meter's other readings or runs backwards; never a guess.
 */
export function computeChainConsumption(
  segments: readonly ChainSegment[],
  readings: readonly PeriodReadingFact[],
  period: BillingPeriod,
  /** Verified register events by meter: a stretch that contains one is measured around it (consumptionAcrossEvents), never as closing − opening. */
  events?: ReadonlyMap<number, readonly EventPoint[]>,
): ChainConsumption {
  const parts: SegmentConsumption[] = [];
  const claimed = new Set<number>();

  for (const segment of segments) {
    if (!segment.measuresDays) continue; // no day of this meter is inside the period: nothing to measure, nothing required
    const a = segment.assignment;
    const own = ownReadings(a, readings, period);
    own.list.forEach((r) => claimed.add(r.id));
    const lastDay = a.effectiveTo !== null && a.effectiveTo <= period.end ? previousDay(a.effectiveTo) : period.end;
    const firstDay = a.effectiveFrom > period.start ? a.effectiveFrom : period.start;
    const span = `${firstDay} to ${lastDay}`;
    const windowEvents = (events?.get(a.subMeterId) ?? []).filter((e) => e.eventDate >= firstDay && e.eventDate <= lastDay);
    let openingDate = firstDay;
    let closingDate = lastDay;

    // ── opening ──────────────────────────────────────────────────────────────────────────────────────────────────
    let opening: number;
    let openingFrom: SegmentConsumption['openingFrom'];
    if (segment.startsAtHandover) {
      if (!isNumber(a.initialReading)) {
        return block(
          'MISSING_OPENING_READING',
          `${label(a)} took the unit over on ${a.effectiveFrom} but its opening reading was not recorded, so its consumption since that day cannot be measured. Record the opening reading of ${label(a)}.`,
          a,
        );
      }
      opening = a.initialReading;
      openingFrom = 'initial reading';
      openingDate = a.effectiveFrom;
      const below = windowEvents.length > 0 ? undefined : own.list.find((r) => (r.readingValue as number) < opening);
      if (below) {
        return block(
          'READING_BELOW_OPENING',
          `${label(a)} read ${fmt(below.readingValue as number)} on ${below.readingDate}, lower than the opening reading ${fmt(opening)} recorded when it took the unit over on ${a.effectiveFrom} — the readings contradict each other. Correct the reading or the opening reading.`,
          a,
        );
      }
    } else {
      const edge = edgeReading(own, 'earliest');
      if (edge === null) {
        return block(
          'NO_METER_READING',
          `${label(a)} has no reading dated ${span} (the days it measured the unit in this billing period), so there is nothing to measure its consumption from. Resolve the missing reading.`,
          a,
        );
      }
      if ('conflictOn' in edge) {
        return block(
          'CONFLICTING_READINGS',
          `${label(a)} has conflicting readings for ${edge.conflictOn}, the day its consumption in this billing period starts from. Resolve the duplicate reading.`,
          a,
        );
      }
      opening = edge.value;
      openingFrom = 'reading';
      openingDate = edge.date;
    }

    // ── closing ──────────────────────────────────────────────────────────────────────────────────────────────────
    let closing: number;
    let closingFrom: SegmentConsumption['closingFrom'];
    if (segment.endsAtHandover) {
      if (!isNumber(a.finalReading)) {
        return block(
          'MISSING_FINAL_READING',
          `${label(a)} was taken off the unit on ${a.effectiveTo} but its final reading was not recorded, so its consumption up to that day cannot be measured. Record the final reading of ${label(a)} on the replacement.`,
          a,
        );
      }
      closing = a.finalReading;
      closingFrom = 'final reading';
      closingDate = a.effectiveTo ?? lastDay;
      const above = windowEvents.length > 0 ? undefined : own.list.find((r) => (r.readingValue as number) > closing);
      if (above) {
        return block(
          'READING_ABOVE_FINAL',
          `${label(a)} read ${fmt(above.readingValue as number)} on ${above.readingDate}, higher than the final reading ${fmt(closing)} recorded when it was taken off the unit on ${a.effectiveTo} — the readings contradict each other. Correct the reading or the final reading.`,
          a,
        );
      }
    } else {
      const edge = edgeReading(own, 'latest');
      if (edge === null) {
        return block(
          'NO_METER_READING',
          `${label(a)} has no reading dated ${span} (the days it measured the unit in this billing period), so there is nothing to measure its consumption up to. Resolve the missing reading.`,
          a,
        );
      }
      if ('conflictOn' in edge) {
        return block(
          'CONFLICTING_READINGS',
          `${label(a)} has conflicting readings for ${edge.conflictOn}, the day its consumption in this billing period ends at. Resolve the duplicate reading.`,
          a,
        );
      }
      closing = edge.value;
      closingFrom = 'reading';
      closingDate = edge.date;
    }

    let consumption = round4(closing - opening);
    const eventsInside = windowEvents.filter((e) => e.eventDate > openingDate && e.eventDate <= closingDate);
    if (eventsInside.length > 0) {
      const across = consumptionAcrossEvents(opening, closing, eventsInside);
      if (across.kind === 'blocked') return block('NEGATIVE_CONSUMPTION', `${label(a)} ${across.reason} (${span}). Correct or re-verify the event, or the readings.`, a);
      consumption = across.consumption;
    }
    if (consumption < 0) {
      return block(
        'NEGATIVE_CONSUMPTION',
        `${label(a)} shows negative consumption (${fmt(consumption)} kWh: ${fmt(opening)} to ${fmt(closing)}) for ${span} — blocked, not billed as zero. Correct the readings.`,
        a,
      );
    }
    parts.push({ assignmentId: a.id, subMeterId: a.subMeterId, subMeterCode: a.subMeterCode, opening, openingFrom, closing, closingFrom, consumption });
  }

  if (parts.length === 0) {
    return block(
      'NO_METERED_DAYS',
      `no meter measured the unit on any day of this billing period (${period.start} to ${period.end}) — the assignments recorded for it cover no day of it. Resolve the meter assignment history for this unit.`,
    );
  }

  const ignoredReadings = readings.filter(
    (r) => isNumber(r.readingValue) && !r.rejected && r.readingDate >= period.start && r.readingDate <= period.end && !claimed.has(r.id),
  ).length;
  return { kind: 'ok', consumption: round4(parts.reduce((sum, p) => sum + p.consumption, 0)), segments: parts, ignoredReadings };
}

// ── one meter per unit and period (the readings of a unit with NO hand-over in the period) ──────────────────────────────────────────────────

/** The readings of one meter inside the period: how many, and from which day to which. */
export interface MeterReadingGroup {
  subMeterId: number;
  subMeterCode: string | null;
  readings: number;
  firstDate: string;
  lastDate: string;
}

/**
 * The distinct meters behind a unit's readings in the period. EVERY stored row counts, whatever its status or value: it is the exact set of rows the
 * single-meter calculation reads, and a row of a second meter is a subtraction across two registers whether or not it was rejected or blank.
 * A row with no meter link (`subMeterId` null) says nothing about which meter it is, so it never counts as a second meter.
 */
export function groupReadingsByMeter(readings: readonly PeriodReadingFact[], period?: BillingPeriod): MeterReadingGroup[] {
  const groups = new Map<number, MeterReadingGroup>();
  for (const r of readings) {
    if (r.subMeterId === null || r.subMeterId === undefined) continue;
    if (period && (r.readingDate < period.start || r.readingDate > period.end)) continue;
    const g = groups.get(r.subMeterId);
    if (!g) {
      groups.set(r.subMeterId, { subMeterId: r.subMeterId, subMeterCode: r.subMeterCode ?? null, readings: 1, firstDate: r.readingDate, lastDate: r.readingDate });
    } else {
      g.readings += 1;
      if (r.readingDate < g.firstDate) g.firstDate = r.readingDate;
      if (r.readingDate > g.lastDate) g.lastDate = r.readingDate;
    }
  }
  return [...groups.values()].sort((a, b) => (a.firstDate < b.firstDate ? -1 : a.firstDate > b.firstDate ? 1 : a.subMeterId - b.subMeterId));
}

/**
 * Readings from MORE THAN ONE meter, but no hand-over between those meters inside the period (so the unit would be measured the original way):
 * the newest reading minus the oldest would subtract one meter's register from another's. Blocked instead of billed — with no data modified.
 * Null when the readings come from at most one meter.
 */
export function mixedMeterBlock(groups: readonly MeterReadingGroup[], period: BillingPeriod): Blocked | null {
  if (groups.length < 2) return null;
  const named = groups
    .map((g) => `meter ${g.subMeterCode ?? `#${g.subMeterId}`} (${g.readings} reading${g.readings === 1 ? '' : 's'}, ${g.firstDate} to ${g.lastDate})`)
    .join(' and ');
  return {
    kind: 'blocked',
    code: 'MIXED_METER_READINGS',
    reason: `readings from more than one meter are recorded for this unit between ${period.start} and ${period.end}: ${named} — but the unit's meter assignments show no replacement in that period, so a bill would subtract one meter's register from another's. Record the meter replacement, or correct which meter these readings belong to.`,
  };
}

/**
 * What billing would do with this unit's meter data for the period, decided with the SAME rules billing applies — the single place Billing Readiness
 * asks. `not_applicable` = the unit has one meter in the period and its readings all come from it: the original rules (reading present, anomalies ...)
 * apply unchanged and nothing here adds to or removes from them.
 */
export type MeterChangeCheck = { kind: 'not_applicable' } | { kind: 'ok'; consumption: number } | Blocked;

export function checkMeterChangeBilling(
  assignments: readonly UnitAssignmentFact[],
  readings: readonly PeriodReadingFact[],
  period: BillingPeriod,
  events?: ReadonlyMap<number, readonly EventPoint[]>,
): MeterChangeCheck {
  const plan = planMeterChain(assignments, period);
  if (plan.kind === 'blocked') return plan;
  if (plan.kind === 'single') return mixedMeterBlock(groupReadingsByMeter(readings, period), period) ?? { kind: 'not_applicable' };
  const result = computeChainConsumption(plan.segments, readings, period, events);
  return result.kind === 'ok' ? { kind: 'ok', consumption: result.consumption } : result;
}
