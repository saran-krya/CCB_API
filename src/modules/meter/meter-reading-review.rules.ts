import { ReadingApprovalStatus, ReadingRiskLevel } from '../sftp/entities/meter-reading.entity';
import { approvalTierOf } from '../sftp/reading-risk';

/**
 * What a reviewer may do to ONE reading, decided from the reading's CURRENT state — the single place the review transitions are defined, so the approve / revoke /
 * reject / correct endpoints can never disagree about them. Pure: MeterService loads the facts (inside the transaction, with the reading row locked) and acts on the verdict.
 *
 *   approve   PENDING -> APPROVED          (needs a value and a unit)         APPROVED: nothing to do        REJECTED: refused — correct it (or withdraw the rejection) first
 *   revoke    APPROVED -> PENDING          PENDING: nothing to do             REJECTED -> PENDING is "reopen": a reason is mandatory
 *   reject    PENDING | APPROVED -> REJECTED (reason mandatory, in the DTO)   REJECTED: nothing to do (the first reviewer, time and reason stay)
 *   correct   any -> PENDING with the new value (reason mandatory, in the DTO) a pending reading that already holds that value: nothing to do
 *
 * A reading that is part of a GENERATED bill (a bill that is not cancelled covers its unit and its date) may not be revoked, reopened, rejected or corrected: the invoice
 * is a financial snapshot, and a reading edit must never silently disagree with it. A billing adjustment is the way to change what was billed. Approving a billed reading
 * that is still pending changes nothing about the invoice (it only completes the review), so it stays possible.
 *
 * "Nothing to do" is never written: re-approving would overwrite who approved the reading and when, and every duplicate click or second reviewer would add an audit row for a
 * change that never happened.
 */
export const REVIEW_ACTION = {
  APPROVE: 'approve',
  REVOKE: 'revoke',
  REJECT: 'reject',
  CORRECT: 'correct',
} as const;
export type ReviewAction = (typeof REVIEW_ACTION)[keyof typeof REVIEW_ACTION];

/** The audit verb written for a transition that was applied. `REOPEN` is a rejected reading going back to pending (a distinct verb: it is not an approval being revoked). */
export const REVIEW_AUDIT = {
  APPROVE: 'APPROVE',
  REVOKE: 'REVOKE',
  REOPEN: 'REOPEN',
  REJECT: 'REJECT',
  CORRECT: 'CORRECT',
} as const;
export type ReviewAuditVerb = (typeof REVIEW_AUDIT)[keyof typeof REVIEW_AUDIT];

export const REVIEW_BLOCK = {
  BILLED: 'BILLED',
  REJECTED_NEEDS_CORRECTION: 'REJECTED_NEEDS_CORRECTION',
  NO_VALUE: 'NO_VALUE',
  NO_UNIT: 'NO_UNIT',
  REASON_REQUIRED: 'REASON_REQUIRED',
  /** A HIGH / CRITICAL risk reading is approved only by a reviewer who also holds the senior permission. */
  SENIOR_REVIEW_REQUIRED: 'SENIOR_REVIEW_REQUIRED',
} as const;
export type ReviewBlockCode = (typeof REVIEW_BLOCK)[keyof typeof REVIEW_BLOCK];

/** The generated bill a reading is part of. */
export interface BillingOfReading {
  billId: number;
  /** The bill's business code (null on a row that has none yet). */
  billReference: string | null;
  billStatus: string;
  periodStart: string;
  periodEnd: string;
}

/** A reading a bulk review request could not act on, and why (the rest of the batch still goes through). */
export interface ReadingReviewBlock {
  id: number;
  code: ReviewBlockCode;
  reason: string;
}

export interface ReviewFacts {
  status: ReadingApprovalStatus;
  hasValue: boolean;
  hasUnit: boolean;
  /** The generated bill the reading is part of; null when it is in no bill. */
  billing: BillingOfReading | null;
  /** A (non-empty) reason or note came with the request. */
  hasReason: boolean;
  /** `correct` only: the corrected value equals the value the reading already holds. */
  sameValue?: boolean;
  /** How risky the automatic checks judged the reading (risk-based approval); absent = a reading from before the score existed (standard review). */
  riskLevel?: ReadingRiskLevel | null;
  /** The reviewer also holds the senior permission (METER_READING_APPROVE_HIGH_RISK). */
  canApproveHighRisk?: boolean;
}

export type ReviewVerdict =
  | { kind: 'apply'; to: ReadingApprovalStatus; audit: ReviewAuditVerb }
  | { kind: 'unchanged' }
  | { kind: 'blocked'; code: ReviewBlockCode; reason: string };

const BILLED_VERB: Record<ReviewAction, string> = {
  [REVIEW_ACTION.APPROVE]: 'approved',
  [REVIEW_ACTION.REVOKE]: 'revoked or reopened',
  [REVIEW_ACTION.REJECT]: 'rejected',
  [REVIEW_ACTION.CORRECT]: 'corrected',
};

/** The business error for a billed reading: what it is part of, and that a billing adjustment is how to change it. */
export function billedReason(action: ReviewAction, billing: BillingOfReading): string {
  const reference = billing.billReference ?? `#${billing.billId}`;
  return (
    `This reading is part of bill ${reference} (${billing.periodStart} to ${billing.periodEnd}), so it cannot be ${BILLED_VERB[action]} here: ` +
    'an issued invoice is never changed through a reading. A billing adjustment is required.'
  );
}

export const REJECTED_NEEDS_CORRECTION_REASON =
  'A rejected reading cannot be approved directly: correct it (a new value and a reason), or reopen it with a reason, and approve it afterwards.';
export const NO_VALUE_REASON = 'The reading has no value — correct it before approving';
export const seniorReviewReason = (level: ReadingRiskLevel | null | undefined): string =>
  `This reading is ${level ?? 'high'} risk: it needs a reviewer who also holds the senior approval permission ("Approve High-Risk Meter Readings"). Ask one to review it.`;
export const HIGH_RISK_NOTE_REASON = 'A high-risk reading is approved with a note: say what was checked (a site visit, the device display, the provider\'s confirmation).';
export const NO_UNIT_REASON = 'The reading is not linked to a unit — map its meter to a unit before approving';
export const REOPEN_REASON_REQUIRED_REASON = 'A reason is required to reopen a rejected reading — say why the rejection no longer stands.';

const blocked = (code: ReviewBlockCode, reason: string): ReviewVerdict => ({ kind: 'blocked', code, reason });

export function decideReview(action: ReviewAction, facts: ReviewFacts): ReviewVerdict {
  const { status, billing } = facts;
  switch (action) {
    case REVIEW_ACTION.APPROVE:
      if (status === ReadingApprovalStatus.APPROVED) return { kind: 'unchanged' };
      if (status === ReadingApprovalStatus.REJECTED) return blocked(REVIEW_BLOCK.REJECTED_NEEDS_CORRECTION, REJECTED_NEEDS_CORRECTION_REASON);
      // Approving makes a reading 'accepted'. A reading with no value, or one that belongs to no unit, has nothing to accept: correct it, or map its meter to a unit, first.
      if (!facts.hasValue) return blocked(REVIEW_BLOCK.NO_VALUE, NO_VALUE_REASON);
      if (!facts.hasUnit) return blocked(REVIEW_BLOCK.NO_UNIT, NO_UNIT_REASON);
      // risk-based approval: the system never approves a high-risk reading and an ordinary reviewer may not either — a senior reviewer does, with a note
      if (approvalTierOf(facts.riskLevel) === 'senior') {
        if (!facts.canApproveHighRisk) return blocked(REVIEW_BLOCK.SENIOR_REVIEW_REQUIRED, seniorReviewReason(facts.riskLevel));
        if (!facts.hasReason) return blocked(REVIEW_BLOCK.REASON_REQUIRED, HIGH_RISK_NOTE_REASON);
      }
      return { kind: 'apply', to: ReadingApprovalStatus.APPROVED, audit: REVIEW_AUDIT.APPROVE };

    case REVIEW_ACTION.REVOKE:
      if (status === ReadingApprovalStatus.PENDING) return { kind: 'unchanged' };
      if (billing) return blocked(REVIEW_BLOCK.BILLED, billedReason(action, billing));
      if (status === ReadingApprovalStatus.REJECTED) {
        if (!facts.hasReason) return blocked(REVIEW_BLOCK.REASON_REQUIRED, REOPEN_REASON_REQUIRED_REASON);
        return { kind: 'apply', to: ReadingApprovalStatus.PENDING, audit: REVIEW_AUDIT.REOPEN };
      }
      return { kind: 'apply', to: ReadingApprovalStatus.PENDING, audit: REVIEW_AUDIT.REVOKE };

    case REVIEW_ACTION.REJECT:
      if (status === ReadingApprovalStatus.REJECTED) return { kind: 'unchanged' };
      if (billing) return blocked(REVIEW_BLOCK.BILLED, billedReason(action, billing));
      return { kind: 'apply', to: ReadingApprovalStatus.REJECTED, audit: REVIEW_AUDIT.REJECT };

    case REVIEW_ACTION.CORRECT:
      if (billing) return blocked(REVIEW_BLOCK.BILLED, billedReason(action, billing));
      if (status === ReadingApprovalStatus.PENDING && facts.sameValue) return { kind: 'unchanged' };
      return { kind: 'apply', to: ReadingApprovalStatus.PENDING, audit: REVIEW_AUDIT.CORRECT };
  }
}
