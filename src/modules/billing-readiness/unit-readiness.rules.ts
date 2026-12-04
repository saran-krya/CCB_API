/**
 * Why is THIS unit not ready? — the per-unit explanation behind a property's readiness status.
 *
 * ADDITIVE and read-only: the property-level status (BillingReadinessService.evaluateProperty) is computed exactly as before by the confirmed rules
 * (BILLING_READINESS_BUSINESS_RULES_CONFIRMATION.md), and nothing here feeds back into it. This module only breaks that same judgement down by unit, in the
 * same strict precedence (NOT READY beats ON HOLD beats READY), and adds the checks the confirmed rules do not use as ADVISORIES — facts an operator needs
 * (meter not commissioned, meter inactive, only one reading, no customer yet) that never change a status.
 *
 * Pure functions: the service loads the facts, this decides. Every reason carries a plain-language sentence and the action that fixes it.
 */

import type { Blocked } from '../billing-management/meter-replacement-consumption.util';

export type UnitReadinessStatus = 'ready' | 'on_hold' | 'not_ready' | 'not_billable';

/** not_ready / on_hold decide the status (same rules as the property); advisory / info are facts that never change it. */
export type UnitReasonSeverity = 'not_ready' | 'on_hold' | 'advisory' | 'info';

export type UnitReasonCode =
  | 'NOT_BILLABLE'
  | 'NO_BILLING_CYCLE'
  | 'CYCLE_NOT_CLOSED'
  | 'MISSING_TARIFF'
  | 'NO_METER_MAPPED'
  | 'NO_READING'
  | 'METER_CHANGE_INCOMPLETE'
  | 'ANOMALY_HIGH'
  | 'ANOMALY_LOW'
  | 'METER_INACTIVE'
  | 'METER_NOT_COMMISSIONED'
  | 'ONLY_ONE_READING'
  | 'MISSING_READINGS'
  | 'NO_CURRENT_CUSTOMER';

/** What the operator does about it. The web maps `type` to a route; params carry the ids and the period. */
export type UnitReasonActionType =
  | 'open_billing_cycles'
  | 'open_tariffs'
  | 'map_meter'
  | 'open_meter'
  | 'commission_meter'
  | 'record_replacement_reading'
  | 'review_readings'
  | 'review_missing_readings'
  | 'open_unit';

export interface UnitReasonAction {
  type: UnitReasonActionType;
  label: string;
  params: Record<string, number | string | null>;
}

/** A reading that holds the unit back: an unresolved anomaly, a rejected reading, or a clean reading a reviewer sent back to pending (awaiting approval). */
export interface ProblemReading {
  readingId: number;
  meterCode: string;
  readingDate: string;
  readingValue: number | null;
  approvalStatus: 'pending' | 'approved' | 'rejected';
  anomalyCode: string | null;
  anomalySeverity: 'critical' | 'high' | 'medium' | 'low' | null;
  message: string | null;
  reviewNote: string | null;
}

export interface UnitReason {
  code: UnitReasonCode;
  severity: UnitReasonSeverity;
  /** `property` reasons come from the property's cycle and are the same for every unit of it. */
  scope: 'unit' | 'property';
  message: string;
  action: UnitReasonAction | null;
  /** The readings behind an anomaly reason (at most 5, newest first). */
  readings?: ProblemReading[];
}

export interface UnitMeterFacts {
  subMeterId: number;
  code: string | null;
  serialNumber: string | null;
  status: 'active' | 'inactive';
  assignedFrom: string | null;
  commissionedOn: string | null;
  initialReading: number | null;
}

export interface UnitReadingFacts {
  /** Every reading of the unit dated inside the period, whatever its status (what the confirmed "reading arrived" rule counts). */
  total: number;
  /** Approved, with a value, linked to the unit. */
  accepted: number;
  /**
   * What bill generation would open the unit's ONE accepted reading from (billing-readiness/opening-reading.rules.ts, the very verdict generation reaches): `ok` = a
   * previous valid reading of the same meter under a continuous assignment, or a verified commissioning baseline, recent enough — one reading is enough to bill;
   * `ok: false` = the unit would not be billed automatically and needs manual review, with the reason. Absent = not looked up (treated as no opening known).
   */
  opening?: { ok: true } | { ok: false; reason: string };
  pending: number;
  rejected: number;
  /** Unresolved readings by severity (a reading without a severity, a rejected or pending-again clean reading, counts as high). */
  unresolved: { critical: number; high: number; medium: number; low: number };
  /** Newest first, capped by the caller. */
  problems: ProblemReading[];
}

export interface UnitReadinessFacts {
  unit: { id: number; unitNumber: string; floorNumber: number | null; status: string };
  propertyId: number;
  /** The unit's own status is ACTIVE: the only definition of "billable" the property-level readiness uses. */
  billable: boolean;
  cycle: { periodStart: string; periodEnd: string; closed: boolean } | null;
  meter: UnitMeterFacts | null;
  tariffResolved: boolean;
  hasCurrentCustomer: boolean;
  readings: UnitReadingFacts;
  /** Days in the period for which a reading was EXPECTED from a source and has not arrived (open missing-reading records of the unit's meter). Advisory only. */
  missingDays?: { count: number; dates: string[] };
  /**
   * What bill generation would do with this unit's meter data for the period (BillingReadinessService's own question, MeterChangeReadinessService's answer):
   * `blocked` = it would refuse the unit; `ok` = a replacement it can measure; null / absent = the unit has one meter and its readings all come from it, so the
   * confirmed rules above judge it unchanged. Only supplied once the cycle has closed.
   */
  meterChange?: { kind: 'ok' } | Blocked | null;
}

export interface UnitReadinessEvaluation {
  status: UnitReadinessStatus;
  reasons: UnitReason[];
}

/** Bill generation needs an opening and a closing reading (BillingManagementService.calculateConsumption): two readings inside the period, or — D6 — one reading
 *  inside it plus an accepted earlier reading of the same meter to open from. The confirmed readiness rule only asks for one. When the one reading has no such opening
 *  the gap is shown as an advisory, never as a status change. */
export const READINGS_NEEDED_FOR_A_BILL = 2;

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** Where the operator goes to fix what blocks a replaced (or mixed-meter) unit: the missing reading is recorded on the assignment; the rest is looked at on the meter or the unit. */
function meterChangeAction(change: Blocked, unitId: number, propertyId: number): UnitReasonAction {
  const base = { unitId, propertyId };
  switch (change.code) {
    case 'MISSING_FINAL_READING':
    case 'MISSING_OPENING_READING':
      return {
        type: 'record_replacement_reading',
        label: 'Record the missing reading',
        params: { ...base, assignmentId: change.assignmentId ?? null, subMeterId: change.subMeterId ?? null },
      };
    case 'NO_METER_READING':
    case 'CONFLICTING_READINGS':
    case 'READING_BELOW_OPENING':
    case 'READING_ABOVE_FINAL':
    case 'NEGATIVE_CONSUMPTION':
      if (change.subMeterId) return { type: 'open_meter', label: 'Open the meter', params: { ...base, subMeterId: change.subMeterId } };
      return { type: 'open_unit', label: 'Open the unit', params: base };
    default:
      return { type: 'open_unit', label: 'Open the unit and its meter history', params: base };
  }
}

function describeProblems(problems: readonly ProblemReading[]): string {
  const first = problems[0];
  if (!first) return '';
  const note = first.reviewNote ? ` — ${first.reviewNote}` : '';
  // a rejected reading; a clean reading a reviewer sent back to pending (nothing is wrong with it, it just has to be approved again); otherwise the anomaly itself
  const what =
    first.approvalStatus === 'rejected' ? `rejected${note}` : !first.message && !first.anomalyCode ? `awaiting approval${note}` : first.message ?? first.anomalyCode ?? 'anomaly';
  return ` (e.g. ${first.readingDate}: ${what})`;
}

/** The status and the reasons for one unit. Reasons are ordered: what stops the unit first, then what holds it, then advisories. */
export function evaluateUnitReadiness(facts: UnitReadinessFacts): UnitReadinessEvaluation {
  const { unit, billable, cycle, meter, readings } = facts;
  const reasons: UnitReason[] = [];
  const base = { propertyId: facts.propertyId, unitId: unit.id };

  if (!billable) {
    return {
      status: 'not_billable',
      reasons: [
        {
          code: 'NOT_BILLABLE',
          severity: 'info',
          scope: 'unit',
          message:
            'This unit is not active, so it is not part of billing and the property\'s readiness ignores it. Readings from its meter are still collected.',
          action: { type: 'open_unit', label: 'Open the unit', params: { unitId: unit.id, propertyId: facts.propertyId } },
        },
      ],
    };
  }

  // ── the confirmed readiness rules, per unit ───────────────────────────────────────────────────────────────────
  if (!cycle) {
    reasons.push({
      code: 'NO_BILLING_CYCLE',
      severity: 'not_ready',
      scope: 'property',
      message: 'The property has no billing cycle, so there is no reading period to judge.',
      action: { type: 'open_billing_cycles', label: 'Set up the billing cycle', params: { propertyId: facts.propertyId } },
    });
  } else if (!cycle.closed) {
    reasons.push({
      code: 'CYCLE_NOT_CLOSED',
      severity: 'not_ready',
      scope: 'property',
      message: `The billing cycle ${cycle.periodStart} → ${cycle.periodEnd} has not closed yet; readiness is judged once its reading window has closed.`,
      action: { type: 'open_billing_cycles', label: 'View the billing cycle', params: { propertyId: facts.propertyId } },
    });
  }

  if (!facts.tariffResolved) {
    reasons.push({
      code: 'MISSING_TARIFF',
      severity: 'not_ready',
      scope: 'unit',
      message: 'No active tariff applies to this unit.',
      action: { type: 'open_tariffs', label: 'Configure the tariff', params: { propertyId: facts.propertyId, unitId: unit.id } },
    });
  }

  if (!meter) {
    reasons.push({
      code: 'NO_METER_MAPPED',
      severity: 'not_ready',
      scope: 'unit',
      message: 'No meter is mapped to this unit.',
      action: { type: 'map_meter', label: 'Map a meter to the unit', params: base },
    });
  } else if (readings.total === 0 && cycle) {
    reasons.push({
      code: 'NO_READING',
      severity: 'not_ready',
      scope: 'unit',
      message: `Meter ${meter.code ?? `#${meter.subMeterId}`} sent no reading between ${cycle.periodStart} and ${cycle.periodEnd}.`,
      action: { type: 'open_meter', label: 'Open the meter', params: { subMeterId: meter.subMeterId, unitId: unit.id, propertyId: facts.propertyId } },
    });
  }

  // Addendum (item 13): a replaced meter — or readings of two meters under one assignment — that bill generation could not measure holds the unit back,
  // for the same reason it would refuse the unit after approval. Judged only for a unit that already sent a reading (one with none is NO_READING above).
  const change = facts.meterChange;
  if (meter && cycle && change?.kind === 'blocked' && readings.total > 0) {
    reasons.push({
      code: 'METER_CHANGE_INCOMPLETE',
      severity: 'not_ready',
      scope: 'unit',
      message: sentence(change.reason),
      action: meterChangeAction(change, unit.id, facts.propertyId),
    });
  }

  const urgent = readings.unresolved.critical + readings.unresolved.high;
  const minor = readings.unresolved.medium + readings.unresolved.low;
  const reviewAction: UnitReasonAction = {
    type: 'review_readings',
    label: 'Review the readings',
    params: { ...base, periodStart: cycle?.periodStart ?? null, periodEnd: cycle?.periodEnd ?? null },
  };
  if (urgent > 0) {
    reasons.push({
      code: 'ANOMALY_HIGH',
      severity: 'not_ready',
      scope: 'unit',
      message: `${plural(urgent, 'unresolved critical/high anomaly', 'unresolved critical/high anomalies')} in the period${describeProblems(readings.problems)}. Approve, correct or reject each reading.`,
      action: reviewAction,
      readings: readings.problems,
    });
  } else if (minor > 0) {
    reasons.push({
      code: 'ANOMALY_LOW',
      severity: 'on_hold',
      scope: 'unit',
      message: `${plural(minor, 'unresolved medium/low anomaly', 'unresolved medium/low anomalies')} in the period${describeProblems(readings.problems)}. Approve, correct or reject each reading.`,
      action: reviewAction,
      readings: readings.problems,
    });
  }

  // ── advisories: facts the confirmed rules do not use; they never change the status ─────────────────────────────
  if (meter) {
    const label = meter.code ?? `#${meter.subMeterId}`;
    if (meter.status !== 'active') {
      reasons.push({
        code: 'METER_INACTIVE',
        severity: 'advisory',
        scope: 'unit',
        message: `Meter ${label} is inactive.`,
        action: { type: 'open_meter', label: 'Open the meter', params: { subMeterId: meter.subMeterId, unitId: unit.id, propertyId: facts.propertyId } },
      });
    }
    if (!meter.commissionedOn) {
      reasons.push({
        code: 'METER_NOT_COMMISSIONED',
        severity: 'advisory',
        scope: 'unit',
        message: `Meter ${label} has not been commissioned: no commissioning date and baseline reading are recorded.`,
        action: { type: 'commission_meter', label: 'Record the commissioning', params: { subMeterId: meter.subMeterId, unitId: unit.id, propertyId: facts.propertyId } },
      });
    }
    // Not for a unit with a meter change in the period: its boundary readings are the recorded final / opening readings plus one reading per meter, so
    // "two accepted readings" is not what generation needs there (the meter-change reason, or its absence, says whether it can be billed).
    // Nor when generation can open the one reading (D6): from the previous valid reading of the same meter, or a verified commissioning baseline — there is nothing to advise.
    if (cycle && readings.accepted > 0 && readings.accepted < READINGS_NEEDED_FOR_A_BILL && !change && readings.opening?.ok !== true) {
      const review = readings.opening?.ok === false ? readings.opening.reason : null;
      reasons.push({
        code: 'ONLY_ONE_READING',
        severity: 'advisory',
        scope: 'unit',
        message: review
          ? `Only ${plural(readings.accepted, 'accepted reading', 'accepted readings')} in the period, and it will not be billed automatically — manual review is needed: ${review}.`
          : `Only ${plural(readings.accepted, 'accepted reading', 'accepted readings')} in the period and no earlier accepted reading of this meter to open from; generating a bill needs an opening and a closing reading (${READINGS_NEEDED_FOR_A_BILL}).`,
        action: { type: 'review_readings', label: 'Review the readings', params: reviewAction.params },
      });
    }
  }
  // days a reading was expected and did not arrive: a fact the confirmed rules do not use, so it never changes the status — and nothing is estimated for them
  if (meter && cycle && facts.missingDays && facts.missingDays.count > 0) {
    const shown = facts.missingDays.dates.slice(0, 5).join(', ');
    const more = facts.missingDays.count > 5 ? ` and ${facts.missingDays.count - 5} more` : '';
    reasons.push({
      code: 'MISSING_READINGS',
      severity: 'advisory',
      scope: 'unit',
      message: `${plural(facts.missingDays.count, 'day', 'days')} between ${cycle.periodStart} and ${cycle.periodEnd} had no reading although one was expected (${shown}${more}). Nothing is estimated: billing uses the approved readings that exist.`,
      action: { type: 'review_missing_readings', label: 'See the missing readings', params: { ...base, periodStart: cycle.periodStart, periodEnd: cycle.periodEnd } },
    });
  }
  if (!facts.hasCurrentCustomer) {
    reasons.push({
      code: 'NO_CURRENT_CUSTOMER',
      severity: 'info',
      scope: 'unit',
      message:
        'No owner or tenant is registered for this unit yet. Readings are collected regardless; a bill cannot be generated for the unit until a customer is registered.',
      action: null,
    });
  }

  const status: UnitReadinessStatus = reasons.some((r) => r.severity === 'not_ready') ? 'not_ready' : reasons.some((r) => r.severity === 'on_hold') ? 'on_hold' : 'ready';
  return { status, reasons };
}
