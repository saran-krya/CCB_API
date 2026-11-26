import { ReadingApprovalStatus } from '../sftp/entities/meter-reading.entity';
import { BillingOfReading, ReviewFacts, billedReason, decideReview } from './meter-reading-review.rules';

const { PENDING, APPROVED, REJECTED } = ReadingApprovalStatus;

const BILL: BillingOfReading = { billId: 9, billReference: 'BILL-0009', billStatus: 'issued', periodStart: '2026-09-01', periodEnd: '2026-09-30' };

const facts = (over: Partial<ReviewFacts> = {}): ReviewFacts => ({ status: PENDING, hasValue: true, hasUnit: true, billing: null, hasReason: true, ...over });

describe('decideReview — the review transitions of a reading', () => {
  describe('approve', () => {
    it('PENDING -> APPROVED, audited as APPROVE', () => {
      expect(decideReview('approve', facts({ status: PENDING }))).toEqual({ kind: 'apply', to: APPROVED, audit: 'APPROVE' });
    });

    it('an approved reading is left as it is (the original approver and time must not be overwritten)', () => {
      expect(decideReview('approve', facts({ status: APPROVED }))).toEqual({ kind: 'unchanged' });
    });

    it('a REJECTED reading can never be approved directly — it must be corrected or reopened first', () => {
      const verdict = decideReview('approve', facts({ status: REJECTED }));
      expect(verdict).toMatchObject({ kind: 'blocked', code: 'REJECTED_NEEDS_CORRECTION' });
    });

    it('needs a value, then a unit', () => {
      expect(decideReview('approve', facts({ hasValue: false, hasUnit: false }))).toMatchObject({ kind: 'blocked', code: 'NO_VALUE' });
      expect(decideReview('approve', facts({ hasUnit: false }))).toMatchObject({ kind: 'blocked', code: 'NO_UNIT' });
    });

    it('a billed reading that is still pending may be approved: that only completes the review, the invoice is untouched', () => {
      expect(decideReview('approve', facts({ billing: BILL }))).toEqual({ kind: 'apply', to: APPROVED, audit: 'APPROVE' });
    });
  });

  describe('revoke', () => {
    it('APPROVED -> PENDING, audited as REVOKE', () => {
      expect(decideReview('revoke', facts({ status: APPROVED, hasReason: false }))).toEqual({ kind: 'apply', to: PENDING, audit: 'REVOKE' });
    });

    it('a pending reading has nothing to revoke', () => {
      expect(decideReview('revoke', facts({ status: PENDING }))).toEqual({ kind: 'unchanged' });
    });

    it('REJECTED -> PENDING is a REOPEN: it needs a reason, and it is audited under its own verb', () => {
      expect(decideReview('revoke', facts({ status: REJECTED, hasReason: false }))).toMatchObject({ kind: 'blocked', code: 'REASON_REQUIRED' });
      expect(decideReview('revoke', facts({ status: REJECTED, hasReason: true }))).toEqual({ kind: 'apply', to: PENDING, audit: 'REOPEN' });
    });

    it('a billed reading can be neither revoked nor reopened', () => {
      expect(decideReview('revoke', facts({ status: APPROVED, billing: BILL }))).toMatchObject({ kind: 'blocked', code: 'BILLED' });
      expect(decideReview('revoke', facts({ status: REJECTED, billing: BILL }))).toMatchObject({ kind: 'blocked', code: 'BILLED' });
    });
  });

  describe('reject', () => {
    it('PENDING or APPROVED -> REJECTED, audited as REJECT', () => {
      expect(decideReview('reject', facts({ status: PENDING }))).toEqual({ kind: 'apply', to: REJECTED, audit: 'REJECT' });
      expect(decideReview('reject', facts({ status: APPROVED }))).toEqual({ kind: 'apply', to: REJECTED, audit: 'REJECT' });
    });

    it('a rejected reading is left as it is (its first reviewer, time and reason stay)', () => {
      expect(decideReview('reject', facts({ status: REJECTED }))).toEqual({ kind: 'unchanged' });
    });

    it('a billed reading cannot be rejected', () => {
      expect(decideReview('reject', facts({ status: APPROVED, billing: BILL }))).toMatchObject({ kind: 'blocked', code: 'BILLED' });
    });
  });

  describe('correct', () => {
    it('any state -> PENDING with the new value, audited as CORRECT — the explicit way a rejected reading becomes eligible again', () => {
      for (const status of [PENDING, APPROVED, REJECTED]) {
        expect(decideReview('correct', facts({ status, sameValue: false }))).toEqual({ kind: 'apply', to: PENDING, audit: 'CORRECT' });
      }
    });

    it('a pending reading that already holds the value is left as it is, but an approved or rejected one still goes back to pending', () => {
      expect(decideReview('correct', facts({ status: PENDING, sameValue: true }))).toEqual({ kind: 'unchanged' });
      expect(decideReview('correct', facts({ status: APPROVED, sameValue: true }))).toMatchObject({ kind: 'apply' });
      expect(decideReview('correct', facts({ status: REJECTED, sameValue: true }))).toMatchObject({ kind: 'apply' });
    });

    it('a billed reading cannot be corrected, whatever its state', () => {
      for (const status of [PENDING, APPROVED, REJECTED]) {
        expect(decideReview('correct', facts({ status, billing: BILL }))).toMatchObject({ kind: 'blocked', code: 'BILLED' });
      }
    });
  });

  describe('the billed business error', () => {
    it('names the bill and its period, and says a billing adjustment is required', () => {
      const text = billedReason('correct', BILL);
      expect(text).toContain('bill BILL-0009 (2026-09-01 to 2026-09-30)');
      expect(text).toContain('cannot be corrected');
      expect(text).toContain('billing adjustment is required');
    });

    it('falls back to the bill id when the bill has no business code yet', () => {
      expect(billedReason('revoke', { ...BILL, billReference: null })).toContain('bill #9');
    });
  });
});
