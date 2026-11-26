import { evaluateUnitReadiness, ProblemReading, UnitReadingFacts, UnitReadinessFacts } from './unit-readiness.rules';

const CYCLE_CLOSED = { periodStart: '2026-11-01', periodEnd: '2026-11-30', closed: true };

const healthyReadings = (over: Partial<UnitReadingFacts> = {}): UnitReadingFacts => ({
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
  propertyId: 5,
  billable: true,
  cycle: CYCLE_CLOSED,
  meter: { subMeterId: 77, code: 'SMT-001', serialNumber: 'SN-1', status: 'active', assignedFrom: '2026-01-01', commissionedOn: '2026-01-02', initialReading: 0 },
  tariffResolved: true,
  hasCurrentCustomer: true,
  readings: healthyReadings(),
  ...over,
});

const codes = (f: UnitReadinessFacts) => evaluateUnitReadiness(f).reasons.map((r) => r.code);

const problem = (over: Partial<ProblemReading> = {}): ProblemReading => ({
  readingId: 900,
  meterCode: 'SMT-001',
  readingDate: '2026-11-04',
  readingValue: 900,
  approvalStatus: 'pending',
  anomalyCode: 'VAL-008',
  anomalySeverity: 'high',
  message: 'Reading 900 is lower than the previous reading 1012.5',
  reviewNote: null,
  ...over,
});

describe('evaluateUnitReadiness', () => {
  it('a healthy unit is READY with nothing to say', () => {
    expect(evaluateUnitReadiness(facts())).toEqual({ status: 'ready', reasons: [] });
  });

  describe('a unit that is not billable', () => {
    it('is reported (not silently omitted) as not billable, with why it is ignored — the property readiness does not count it', () => {
      const e = evaluateUnitReadiness(facts({ billable: false, meter: null, tariffResolved: false }));
      expect(e.status).toBe('not_billable');
      expect(e.reasons).toHaveLength(1);
      expect(e.reasons[0]).toMatchObject({ code: 'NOT_BILLABLE', severity: 'info' });
      expect(e.reasons[0].message).toMatch(/no active cooling service agreement/);
    });
  });

  describe('the confirmed rules, unit by unit (same strict precedence as the property)', () => {
    it('no billing cycle: NOT READY, a property-scope reason with the action that fixes it', () => {
      const e = evaluateUnitReadiness(facts({ cycle: null }));
      expect(e.status).toBe('not_ready');
      expect(e.reasons[0]).toMatchObject({ code: 'NO_BILLING_CYCLE', severity: 'not_ready', scope: 'property' });
      expect(e.reasons[0].action).toMatchObject({ type: 'open_billing_cycles', params: { propertyId: 5 } });
    });

    it('cycle not closed yet: NOT READY, names the window', () => {
      const e = evaluateUnitReadiness(facts({ cycle: { ...CYCLE_CLOSED, closed: false } }));
      expect(e.status).toBe('not_ready');
      expect(e.reasons[0]).toMatchObject({ code: 'CYCLE_NOT_CLOSED' });
      expect(e.reasons[0].message).toContain('2026-11-01 → 2026-11-30');
    });

    it('no tariff: NOT READY', () => {
      const e = evaluateUnitReadiness(facts({ tariffResolved: false }));
      expect(e.status).toBe('not_ready');
      expect(e.reasons.map((r) => r.code)).toEqual(['MISSING_TARIFF']);
      expect(e.reasons[0].action).toMatchObject({ type: 'open_tariffs' });
    });

    it('no meter mapped: NOT READY, and it is never ALSO reported as "missing a reading" (an unmapped unit is not double counted)', () => {
      const e = evaluateUnitReadiness(facts({ meter: null, readings: healthyReadings({ total: 0, accepted: 0 }) }));
      expect(e.status).toBe('not_ready');
      expect(e.reasons.map((r) => r.code)).toEqual(['NO_METER_MAPPED']);
      expect(e.reasons[0].action).toMatchObject({ type: 'map_meter', params: { unitId: 10, propertyId: 5 } });
    });

    it('a mapped meter that sent nothing in the period: NOT READY, names the meter and the window', () => {
      const e = evaluateUnitReadiness(facts({ readings: healthyReadings({ total: 0, accepted: 0 }) }));
      expect(e.status).toBe('not_ready');
      expect(e.reasons[0]).toMatchObject({ code: 'NO_READING' });
      expect(e.reasons[0].message).toBe('Meter SMT-001 sent no reading between 2026-11-01 and 2026-11-30.');
      expect(e.reasons[0].action).toMatchObject({ type: 'open_meter', params: { subMeterId: 77 } });
    });

    it('with no cycle there is no window, so "no reading" is not evaluated (only the cycle is reported)', () => {
      expect(codes(facts({ cycle: null, readings: healthyReadings({ total: 0, accepted: 0 }) }))).toEqual(['NO_BILLING_CYCLE']);
    });

    it('a critical or high unresolved anomaly: NOT READY, with the reading behind it', () => {
      const e = evaluateUnitReadiness(facts({ readings: healthyReadings({ unresolved: { critical: 0, high: 1, medium: 0, low: 0 }, problems: [problem()] }) }));
      expect(e.status).toBe('not_ready');
      expect(e.reasons[0]).toMatchObject({ code: 'ANOMALY_HIGH', severity: 'not_ready' });
      expect(e.reasons[0].message).toContain('1 unresolved critical/high anomaly');
      expect(e.reasons[0].message).toContain('2026-11-04: Reading 900 is lower than the previous reading 1012.5');
      expect(e.reasons[0].readings).toHaveLength(1);
      expect(e.reasons[0].action).toMatchObject({ type: 'review_readings', params: { unitId: 10, periodStart: '2026-11-01', periodEnd: '2026-11-30' } });
    });

    it('only medium or low unresolved anomalies: ON HOLD, not NOT READY', () => {
      const e = evaluateUnitReadiness(facts({ readings: healthyReadings({ unresolved: { critical: 0, high: 0, medium: 1, low: 1 }, problems: [problem({ anomalySeverity: 'medium' })] }) }));
      expect(e.status).toBe('on_hold');
      expect(e.reasons[0]).toMatchObject({ code: 'ANOMALY_LOW', severity: 'on_hold' });
      expect(e.reasons[0].message).toContain('2 unresolved medium/low anomalies');
    });

    it('high and low together report the high one only (as the property-level rule does: else-if)', () => {
      const e = evaluateUnitReadiness(facts({ readings: healthyReadings({ unresolved: { critical: 0, high: 1, medium: 0, low: 3 } }) }));
      expect(e.reasons.map((r) => r.code)).toEqual(['ANOMALY_HIGH']);
    });

    it('a REJECTED reading holds the unit back (an unresolved reading) and says it was rejected and why', () => {
      const rejected = problem({ approvalStatus: 'rejected', anomalyCode: null, anomalySeverity: null, message: null, reviewNote: 'sensor fault' });
      const e = evaluateUnitReadiness(facts({ readings: healthyReadings({ rejected: 1, unresolved: { critical: 0, high: 1, medium: 0, low: 0 }, problems: [rejected] }) }));
      expect(e.status).toBe('not_ready');
      expect(e.reasons[0].message).toContain('2026-11-04: rejected — sensor fault');
    });

    it('NOT READY beats ON HOLD beats READY, whatever order the facts arrive in', () => {
      const e = evaluateUnitReadiness(
        facts({ tariffResolved: false, readings: healthyReadings({ unresolved: { critical: 0, high: 0, medium: 1, low: 0 }, problems: [problem()] }) }),
      );
      expect(e.status).toBe('not_ready');
      expect(e.reasons.map((r) => r.severity)).toEqual(['not_ready', 'on_hold']);
    });
  });

  describe('advisories: facts the confirmed rules do not use — they inform, they never change the status', () => {
    it('an inactive meter, an uncommissioned meter, one single reading, an inactive unit and no customer: still READY, with every one of them listed', () => {
      const e = evaluateUnitReadiness(
        facts({
          unit: { id: 10, unitNumber: '101', floorNumber: 1, status: 'inactive' },
          meter: { subMeterId: 77, code: 'SMT-001', serialNumber: null, status: 'inactive', assignedFrom: '2026-01-01', commissionedOn: null, initialReading: null },
          readings: healthyReadings({ total: 1, accepted: 1 }),
          hasCurrentCustomer: false,
        }),
      );
      expect(e.status).toBe('ready');
      expect(e.reasons.map((r) => [r.code, r.severity])).toEqual([
        ['METER_INACTIVE', 'advisory'],
        ['METER_NOT_COMMISSIONED', 'advisory'],
        ['ONLY_ONE_READING', 'advisory'],
        ['UNIT_NOT_ACTIVE', 'advisory'],
        ['NO_CURRENT_CUSTOMER', 'info'],
      ]);
    });

    it('the commissioning advisory offers the commissioning action for that meter', () => {
      const e = evaluateUnitReadiness(facts({ meter: { subMeterId: 77, code: 'SMT-001', serialNumber: null, status: 'active', assignedFrom: null, commissionedOn: null, initialReading: null } }));
      expect(e.reasons).toHaveLength(1);
      expect(e.reasons[0].action).toMatchObject({ type: 'commission_meter', params: { subMeterId: 77, unitId: 10 } });
    });

    it('"only one reading" is shown for exactly one accepted reading — not for none (that is the confirmed NO_READING rule) and not for two or more', () => {
      expect(codes(facts({ readings: healthyReadings({ total: 1, accepted: 1 }) }))).toEqual(['ONLY_ONE_READING']);
      expect(codes(facts({ readings: healthyReadings({ total: 1, accepted: 0, pending: 1 }) }))).toEqual([]);
      expect(codes(facts({ readings: healthyReadings({ total: 3, accepted: 3 }) }))).toEqual([]);
    });

    // D6: one valid reading satisfies readiness (item 5). Bill generation opens a single reading from the previous valid reading of the same meter or a verified
    // commissioning baseline (opening-reading.rules.ts), so the advisory appears only when generation could NOT open it; the unit's status is "ready" either way.
    it('D6 — "only one reading" is NOT shown when generation can open the reading, and still is (saying why) when it needs manual review', () => {
      const withOpening = evaluateUnitReadiness(facts({ readings: healthyReadings({ total: 1, accepted: 1, opening: { ok: true } }) }));
      expect(withOpening.status).toBe('ready');
      expect(withOpening.reasons.map((r) => r.code)).toEqual([]);

      const needsReview = evaluateUnitReadiness(
        facts({ readings: healthyReadings({ total: 1, accepted: 1, opening: { ok: false, reason: 'the previous valid reading of meter SMT-7 is dated 2026-06-20, before the start of the preceding billing window' } }) }),
      );
      expect(needsReview.status).toBe('ready');
      expect(needsReview.reasons.map((r) => r.code)).toEqual(['ONLY_ONE_READING']);
      expect(needsReview.reasons[0].severity).toBe('advisory');
      expect(needsReview.reasons[0].message).toMatch(/will not be billed automatically — manual review is needed: the previous valid reading of meter SMT-7 is dated 2026-06-20/);

      // absent = no opening known: the generic advisory, exactly the previous behaviour
      const unknown = evaluateUnitReadiness(facts({ readings: healthyReadings({ total: 1, accepted: 1 }) }));
      expect(unknown.reasons.map((r) => r.code)).toEqual(['ONLY_ONE_READING']);
      expect(unknown.reasons[0].message).toMatch(/no earlier accepted reading of this meter to open from/);
    });

    it('having no customer is information only: readings are collected regardless, and nothing blocks', () => {
      const e = evaluateUnitReadiness(facts({ hasCurrentCustomer: false }));
      expect(e.status).toBe('ready');
      expect(e.reasons).toHaveLength(1);
      expect(e.reasons[0]).toMatchObject({ code: 'NO_CURRENT_CUSTOMER', severity: 'info', action: null });
      expect(e.reasons[0].message).toMatch(/Readings are collected regardless/);
    });
  });
});
