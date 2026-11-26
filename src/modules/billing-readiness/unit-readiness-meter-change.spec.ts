import { Blocked } from '../billing-management/meter-replacement-consumption.util';
import { evaluateUnitReadiness, UnitReadingFacts, UnitReadinessFacts } from './unit-readiness.rules';

/**
 * Addendum item 13, per unit: a replaced meter (or readings of two meters under one assignment) that bill generation could not measure holds the unit
 * back (NOT READY), with the action that fixes it. Units the addendum does not concern are judged exactly as before.
 */

const CYCLE_CLOSED = { periodStart: '2026-11-01', periodEnd: '2026-11-30', closed: true };

const readings = (over: Partial<UnitReadingFacts> = {}): UnitReadingFacts => ({
  total: 4,
  accepted: 4,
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
  readings: readings(),
  ...over,
});

const blocked = (over: Partial<Blocked> = {}): Blocked => ({
  kind: 'blocked',
  code: 'MISSING_FINAL_READING',
  reason: 'meter SMT-009 was taken off the unit on 2026-11-16 but its final reading was not recorded, so its consumption up to that day cannot be measured. Record the final reading of meter SMT-009 on the replacement.',
  subMeterId: 9,
  assignmentId: 31,
  ...over,
});

const change = (f: UnitReadinessFacts) => evaluateUnitReadiness(f).reasons.find((r) => r.code === 'METER_CHANGE_INCOMPLETE');

describe('unit readiness — a meter change billing could not measure', () => {
  it('makes the unit NOT READY, in plain words, pointing at the assignment whose reading is missing', () => {
    const e = evaluateUnitReadiness(facts({ meterChange: blocked() }));
    expect(e.status).toBe('not_ready');
    const reason = change(facts({ meterChange: blocked() }));
    expect(reason).toMatchObject({ severity: 'not_ready', scope: 'unit' });
    expect(reason?.message).toMatch(/^Meter SMT-009 was taken off the unit on 2026-11-16 but its final reading was not recorded/); // capitalised sentence
    expect(reason?.action).toEqual({ type: 'record_replacement_reading', label: 'Record the missing reading', params: { unitId: 10, propertyId: 5, assignmentId: 31, subMeterId: 9 } });
  });

  it('a missing OPENING reading goes to the same "record the reading" action', () => {
    const reason = change(facts({ meterChange: blocked({ code: 'MISSING_OPENING_READING', subMeterId: 12, assignmentId: 32 }) }));
    expect(reason?.action).toMatchObject({ type: 'record_replacement_reading', params: { assignmentId: 32, subMeterId: 12 } });
  });

  it.each(['NO_METER_READING', 'CONFLICTING_READINGS', 'READING_BELOW_OPENING', 'READING_ABOVE_FINAL', 'NEGATIVE_CONSUMPTION'] as const)(
    '%s sends the operator to the meter whose readings are at fault',
    (code) => {
      expect(change(facts({ meterChange: blocked({ code, subMeterId: 9 }) }))?.action).toEqual({
        type: 'open_meter',
        label: 'Open the meter',
        params: { unitId: 10, propertyId: 5, subMeterId: 9 },
      });
    },
  );

  it.each(['OVERLAPPING_METERS', 'UNMETERED_GAP', 'NO_METERED_DAYS', 'MIXED_METER_READINGS'] as const)('%s sends the operator to the unit and its meter history', (code) => {
    expect(change(facts({ meterChange: blocked({ code, subMeterId: undefined, assignmentId: undefined }) }))?.action).toMatchObject({
      type: 'open_unit',
      params: { unitId: 10, propertyId: 5 },
    });
  });

  it('a replacement billing CAN measure adds no reason, and the unit stays READY', () => {
    const e = evaluateUnitReadiness(facts({ meterChange: { kind: 'ok' } }));
    expect(e).toEqual({ status: 'ready', reasons: [] });
  });

  it('REGRESSION — a unit with no meter-change verdict is judged exactly as before (READY, nothing added)', () => {
    expect(evaluateUnitReadiness(facts())).toEqual({ status: 'ready', reasons: [] });
    expect(evaluateUnitReadiness(facts({ meterChange: null }))).toEqual({ status: 'ready', reasons: [] });
  });

  it('the "only one reading" advisory still appears for an ordinary unit, but not for one with a meter change (its boundary readings are the recorded ones)', () => {
    const one = readings({ total: 1, accepted: 1 });
    expect(evaluateUnitReadiness(facts({ readings: one })).reasons.map((r) => r.code)).toContain('ONLY_ONE_READING');
    expect(evaluateUnitReadiness(facts({ readings: one, meterChange: { kind: 'ok' } })).reasons.map((r) => r.code)).not.toContain('ONLY_ONE_READING');
    expect(evaluateUnitReadiness(facts({ readings: one, meterChange: blocked() })).reasons.map((r) => r.code)).not.toContain('ONLY_ONE_READING');
  });

  it('a unit that sent no reading at all is NO_READING, not also METER_CHANGE_INCOMPLETE (never double-reported)', () => {
    const codes = evaluateUnitReadiness(facts({ readings: readings({ total: 0, accepted: 0 }), meterChange: blocked() })).reasons.map((r) => r.code);
    expect(codes).toContain('NO_READING');
    expect(codes).not.toContain('METER_CHANGE_INCOMPLETE');
  });

  it('an unmapped unit is NO_METER_MAPPED only; a unit with no cycle is judged by the cycle first', () => {
    expect(evaluateUnitReadiness(facts({ meter: null, meterChange: blocked() })).reasons.map((r) => r.code)).not.toContain('METER_CHANGE_INCOMPLETE');
    expect(change(facts({ cycle: null, meterChange: blocked() }))).toBeUndefined();
  });

  it('keeps the strict precedence: NOT READY from the meter change beats the ON HOLD of a low anomaly', () => {
    const f = facts({ readings: readings({ unresolved: { critical: 0, high: 0, medium: 0, low: 1 } }), meterChange: blocked() });
    expect(evaluateUnitReadiness(f).status).toBe('not_ready');
  });

  it('a unit that is not billable stays not billable, whatever its meters did', () => {
    expect(evaluateUnitReadiness(facts({ billable: false, meterChange: blocked() })).status).toBe('not_billable');
  });
});
