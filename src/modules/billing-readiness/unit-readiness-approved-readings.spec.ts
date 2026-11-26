import { evaluateUnitReadiness, ProblemReading, UnitReadingFacts, UnitReadinessFacts } from './unit-readiness.rules';

/**
 * Approved readings, unit by unit (BILLING_READINESS_BUSINESS_RULES_CONFIRMATION.md items 1 to 3):
 *  - a unit is held back by every reading of its own that is not approved (an anomaly, a rejected reading, or a clean reading a reviewer sent back to pending);
 *  - the reason says WHICH kind, so the person who has to fix it is not told about an "anomaly" that is not one.
 */

const CYCLE_CLOSED = { periodStart: '2026-11-01', periodEnd: '2026-11-15', closed: true };

const readingsOf = (over: Partial<UnitReadingFacts> = {}): UnitReadingFacts => ({
  total: 2,
  accepted: 2,
  pending: 0,
  rejected: 0,
  unresolved: { critical: 0, high: 0, medium: 0, low: 0 },
  problems: [],
  ...over,
});

const facts = (over: Partial<UnitReadinessFacts> = {}): UnitReadinessFacts => ({
  unit: { id: 10, unitNumber: '101', floorNumber: 1, status: 'active' },
  propertyId: 41,
  billable: true,
  cycle: CYCLE_CLOSED,
  meter: { subMeterId: 77, code: 'SMT-001', serialNumber: 'SN-1', status: 'active', assignedFrom: '2026-01-01', commissionedOn: '2026-01-02', initialReading: 0 },
  tariffResolved: true,
  hasCurrentCustomer: true,
  readings: readingsOf(),
  ...over,
});

const problem = (over: Partial<ProblemReading> = {}): ProblemReading => ({
  readingId: 901,
  meterCode: 'SMT-001',
  readingDate: '2026-11-14',
  readingValue: 137,
  approvalStatus: 'pending',
  anomalyCode: null,
  anomalySeverity: null,
  message: null,
  reviewNote: null,
  ...over,
});

const urgentReason = (f: UnitReadinessFacts) => evaluateUnitReadiness(f).reasons.find((r) => r.code === 'ANOMALY_HIGH');

describe('evaluateUnitReadiness — a reading that is not approved', () => {
  it('a CLEAN reading sent back to pending holds the unit back as HIGH and says it is awaiting approval (not that it is an anomaly)', () => {
    const f = facts({
      readings: readingsOf({ accepted: 1, pending: 1, unresolved: { critical: 0, high: 1, medium: 0, low: 0 }, problems: [problem({ reviewNote: 'value corrected after a site check' })] }),
    });
    const evaluation = evaluateUnitReadiness(f);
    expect(evaluation.status).toBe('not_ready');
    const reason = urgentReason(f);
    expect(reason).toMatchObject({ code: 'ANOMALY_HIGH', severity: 'not_ready', scope: 'unit', action: { type: 'review_readings' } });
    expect(reason?.message).toContain('2026-11-14: awaiting approval — value corrected after a site check');
    expect(reason?.message).not.toContain('2026-11-14: anomaly');
    expect(reason?.readings).toHaveLength(1);
  });

  it('without a review note it still says awaiting approval', () => {
    const f = facts({ readings: readingsOf({ unresolved: { critical: 0, high: 1, medium: 0, low: 0 }, problems: [problem()] }) });
    expect(urgentReason(f)?.message).toContain('(e.g. 2026-11-14: awaiting approval)');
  });

  it('REGRESSION — a pending ANOMALY keeps its own message', () => {
    const f = facts({
      readings: readingsOf({
        unresolved: { critical: 0, high: 1, medium: 0, low: 0 },
        problems: [problem({ anomalyCode: 'VAL-008', anomalySeverity: 'high', message: 'Reading 900 is lower than the previous reading 1012.5' })],
      }),
    });
    expect(urgentReason(f)?.message).toContain('Reading 900 is lower than the previous reading 1012.5');
    expect(urgentReason(f)?.message).not.toContain('awaiting approval');
  });

  it('REGRESSION — a rejected reading is still described as rejected, with the reviewer\'s reason', () => {
    const f = facts({
      readings: readingsOf({ rejected: 1, unresolved: { critical: 0, high: 1, medium: 0, low: 0 }, problems: [problem({ approvalStatus: 'rejected', reviewNote: 'the display was misread' })] }),
    });
    expect(urgentReason(f)?.message).toContain('(e.g. 2026-11-14: rejected — the display was misread)');
  });

  it('REGRESSION — a unit whose readings are all approved is READY with nothing to say (an approved reading never blocks, item 3)', () => {
    expect(evaluateUnitReadiness(facts())).toEqual({ status: 'ready', reasons: [] });
  });
});
