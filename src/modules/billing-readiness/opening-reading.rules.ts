/**
 * The OPENING of a unit's consumption when the billing window holds a SINGLE reading — one pure function, used by BOTH bill generation and the readiness views, so
 * what readiness says a unit can be billed from is exactly what generation will do. No database here; OpeningReadingService loads the facts.
 *
 * Consumption is closing - opening (the approved formula, untouched). With one reading in the window the closing is that reading and the opening can only come from
 * what the system already holds — never invented, never estimated:
 *
 *   1. the PREVIOUS VALID READING: the latest accepted reading (approved, with a value, linked to the unit) of the SAME meter dated before the window — provided that
 *      meter has measured this unit under a CONTINUOUS assignment from that reading to the closing one (a meter that was taken off and put back, or moved, breaks the
 *      continuity: its old reading is no opening for the new assignment);
 *   2. otherwise the VERIFIED COMMISSIONING BASELINE of the assignment that measures the closing reading — the assignment's `initial_reading`, accepted only when the
 *      meter, the assignment, the commissioning date and the audit evidence all agree (see `resolveOpening`). An `initial_reading` that nothing vouches for is never used.
 *
 * Either opening must also be RECENT: dated no earlier than the start of the immediately PRECEDING billing window. There is no fixed number of days — the limit comes
 * from the billing cycle itself: if a whole cycle passed with no reading, the difference since the opening would be more than this cycle's consumption, so the unit is
 * NOT billed automatically; it goes to manual review instead (the whole accumulated difference is never charged to the current cycle).
 *
 * Anything that cannot be vouched for ends as a `review` verdict with a stable code and a sentence saying what is wrong and what to do — the unit is then not billed
 * automatically (it is listed under "Generate missing bills" with that reason) and appears as an advisory in the unit readiness view.
 */

export type OpeningSource = 'previous_reading' | 'commissioning_baseline';

/** Why a unit needs a person to look at it before it can be billed. Stable: it appears in the audit trail of the generation run. */
export type OpeningReviewCode =
  /** The reading is not linked to a meter, or no assignment of this unit covers its date for that meter. */
  | 'NO_ASSIGNMENT'
  /** No whole billing cycle may pass between the opening and the window: the opening is older than the preceding window. */
  | 'GAP_EXCEEDS_CYCLE'
  /** No usable previous reading and no commissioning baseline recorded on the assignment. */
  | 'NO_OPENING'
  /** A baseline is recorded but contradicts the assignment (commissioned outside it, or after the reading) or is not a valid figure. */
  | 'BASELINE_INVALID'
  /** A baseline is recorded but no audit record vouches for it (who recorded it, and when), or the audit record disagrees with it. */
  | 'BASELINE_UNVERIFIED';

export type OpeningVerdict =
  | { kind: 'opening'; value: number; date: string; source: OpeningSource }
  | { kind: 'review'; code: OpeningReviewCode; reason: string };

/** The unit's one reading in the window. The caller only builds this for an ACCEPTED reading (approved, with a value). */
export interface ClosingFact {
  date: string;
  subMeterId: number | null;
  value: number;
}

/** The latest accepted reading of the closing reading's meter on this unit dated before the window. */
export interface PreviousFact {
  date: string;
  value: number | null;
}

export interface AssignmentFact {
  id: number;
  subMeterId: number;
  subMeterCode?: string | null;
  unitId: number;
  /** First day the meter measures the unit. */
  effectiveFrom: string;
  /** The day it stopped (exclusive); null while open. */
  effectiveTo: string | null;
  commissionedOn: string | null;
  initialReading: number | null;
}

/** The audit record behind the assignment's baseline: the newest MAP / REPLACE / COMMISSION / RECORD_READING entry of the meter that carries this assignment's figure. */
export interface BaselineEvidence {
  action: string;
  performedBy: number | null;
  recordedAt: string | null;
  assignmentId: number | null;
  subMeterId: number;
  initialReading: number | null;
  commissionedOn: string | null;
}

export interface OpeningFacts {
  unitId: number;
  window: { start: string; end: string };
  closing: ClosingFact;
  previous: PreviousFact | null;
  /** Every assignment of this unit (any meter), history included. */
  assignments: readonly AssignmentFact[];
  /** Evidence for the assignment that covers the closing reading, if the audit trail holds any. */
  evidence: BaselineEvidence | null;
}

/** The audit actions that can carry a baseline reading (see METER_AUDIT_ACTION). */
export const BASELINE_EVIDENCE_ACTIONS = ['MAP', 'REPLACE', 'COMMISSION', 'RECORD_READING'] as const;

const SAME_READING_TOLERANCE = 0.00005; // a reading is stored with 4 decimals

const sameReading = (a: number | null, b: number | null): boolean => a !== null && b !== null && Math.abs(a - b) < SAME_READING_TOLERANCE;
const isFiniteNumber = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n);

const review = (code: OpeningReviewCode, reason: string): OpeningVerdict => ({ kind: 'review', code, reason });

/**
 * The start of the billing window immediately before the one starting at `windowStart` ('YYYY-MM-DD'): the same day of the month, one month earlier — the way the
 * billing cycle recurs (BillingCycleService rolls day-of-month numbers across months with the same date arithmetic).
 */
export function precedingWindowStart(windowStart: string): string {
  const [y, m, d] = windowStart.split('-').map(Number);
  return new Date(Date.UTC(y, m - 2, d)).toISOString().slice(0, 10);
}

/** The assignment of `subMeterId` that measured the unit on `date`: effective_from <= date < effective_to (open = no end). */
export function coveringAssignment(assignments: readonly AssignmentFact[], unitId: number, subMeterId: number, date: string): AssignmentFact | null {
  return assignments.find((a) => a.unitId === unitId && a.subMeterId === subMeterId && a.effectiveFrom <= date && (a.effectiveTo === null || date < a.effectiveTo)) ?? null;
}

/**
 * The first day of the CONTINUOUS stretch the meter has measured this unit up to `covering`: assignments of the same meter on the same unit that follow each other
 * without a day in between (one ends the day the next starts). Anything earlier belongs to a different, non-continuous assignment.
 */
export function continuousSince(assignments: readonly AssignmentFact[], covering: AssignmentFact): string {
  let since = covering.effectiveFrom;
  const same = assignments.filter((a) => a.unitId === covering.unitId && a.subMeterId === covering.subMeterId);
  for (;;) {
    const before = same.find((a) => a.effectiveTo !== null && a.effectiveTo === since && a.id !== covering.id);
    if (!before) return since;
    since = before.effectiveFrom;
  }
}

export function resolveOpening(facts: OpeningFacts): OpeningVerdict {
  const { unitId, window, closing, previous, assignments, evidence } = facts;
  const limit = precedingWindowStart(window.start);

  if (closing.subMeterId === null) {
    return review('NO_ASSIGNMENT', `the reading dated ${closing.date} is not linked to a meter, so its meter and assignment cannot be checked`);
  }
  const covering = coveringAssignment(assignments, unitId, closing.subMeterId, closing.date);
  if (!covering) {
    return review('NO_ASSIGNMENT', `no meter assignment of this unit covers the reading dated ${closing.date} for the meter it came from, so the meter's continuity cannot be checked`);
  }
  const meter = covering.subMeterCode ?? `#${covering.subMeterId}`;

  // 1. the previous valid reading of the same meter, under a continuous assignment
  let skippedPrevious: string | null = null;
  if (previous && isFiniteNumber(previous.value)) {
    const since = continuousSince(assignments, covering);
    if (previous.date >= since) {
      if (previous.date < limit) {
        return review(
          'GAP_EXCEEDS_CYCLE',
          `the previous valid reading of meter ${meter} is dated ${previous.date}, before the start of the preceding billing window (${limit}) — at least one whole billing cycle has no reading, and the whole difference is not charged to this cycle automatically`,
        );
      }
      return { kind: 'opening', value: previous.value, date: previous.date, source: 'previous_reading' };
    }
    skippedPrevious = previous.date;
  }

  // 2. the verified commissioning baseline of the assignment that measures the reading
  const initial = covering.initialReading;
  const note = skippedPrevious ? ` (its earlier reading dated ${skippedPrevious} belongs to an earlier, non-continuous assignment of the meter, so it is not an opening)` : '';
  if (!isFiniteNumber(initial) || initial < 0 || covering.commissionedOn === null) {
    return review(
      'NO_OPENING',
      `meter ${meter} has no earlier valid reading to open from${note} and no commissioning baseline (commissioning date and opening reading) recorded on its assignment`,
    );
  }
  if (covering.commissionedOn < covering.effectiveFrom || covering.commissionedOn > closing.date) {
    return review(
      'BASELINE_INVALID',
      `the commissioning date ${covering.commissionedOn} of meter ${meter} is outside its assignment to this unit (from ${covering.effectiveFrom}) and the reading dated ${closing.date}`,
    );
  }
  if (!evidence) {
    return review(
      'BASELINE_UNVERIFIED',
      `the baseline reading ${initial} of meter ${meter} (commissioned ${covering.commissionedOn}) is not backed by an audit record of who recorded it and when — record the commissioning through the meter's commissioning action`,
    );
  }
  if (evidence.assignmentId !== covering.id || evidence.subMeterId !== covering.subMeterId) {
    return review('BASELINE_UNVERIFIED', `the audit record of the baseline reading of meter ${meter} belongs to another meter or assignment`);
  }
  if (evidence.performedBy === null) {
    return review('BASELINE_UNVERIFIED', `the baseline reading ${initial} of meter ${meter} was recorded without a named user, so nobody answers for it`);
  }
  if (!evidence.recordedAt) {
    return review('BASELINE_UNVERIFIED', `the audit record of the baseline reading of meter ${meter} has no timestamp`);
  }
  if (!sameReading(evidence.initialReading, initial) || (evidence.commissionedOn !== null && evidence.commissionedOn !== covering.commissionedOn)) {
    return review(
      'BASELINE_UNVERIFIED',
      `the baseline of meter ${meter} was changed after it was recorded: the audit record says ${evidence.initialReading ?? 'none'} (${evidence.commissionedOn ?? 'no date'}), the assignment holds ${initial} (${covering.commissionedOn})`,
    );
  }
  if (covering.commissionedOn < limit) {
    return review(
      'GAP_EXCEEDS_CYCLE',
      `meter ${meter} was commissioned on ${covering.commissionedOn}, before the start of the preceding billing window (${limit}), and has no reading since — at least one whole billing cycle has no reading, and the whole difference is not charged to this cycle automatically`,
    );
  }
  return { kind: 'opening', value: initial, date: covering.commissionedOn, source: 'commissioning_baseline' };
}
