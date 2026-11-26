import {
  AssignmentFact,
  BASELINE_EVIDENCE_ACTIONS,
  BaselineEvidence,
  OpeningFacts,
  OpeningVerdict,
  continuousSince,
  coveringAssignment,
  precedingWindowStart,
  resolveOpening,
} from './opening-reading.rules';

/**
 * What a unit's single reading opens from: the previous valid reading (same meter, continuous assignment, recent), or a VERIFIED commissioning baseline — otherwise manual
 * review. Pure rules, no mocks: every case of the brief (verified first reading, missing / unverified baseline, long gap, normal sequence, replacement, assignment
 * changes) is a plain fact set here.
 */

const UNIT = 10;
const WINDOW = { start: '2026-11-01', end: '2026-11-15' };

const assignment = (over: Partial<AssignmentFact> = {}): AssignmentFact => ({
  id: 1, subMeterId: 7, subMeterCode: 'SMT-7', unitId: UNIT, effectiveFrom: '2026-01-01', effectiveTo: null, commissionedOn: null, initialReading: null, ...over,
});

const evidenceOf = (over: Partial<BaselineEvidence> = {}): BaselineEvidence => ({
  action: 'COMMISSION', performedBy: 5, recordedAt: '2026-11-03T08:00:00.000Z', assignmentId: 1, subMeterId: 7, initialReading: 100, commissionedOn: '2026-11-03', ...over,
});

const facts = (over: Partial<OpeningFacts> = {}): OpeningFacts => ({
  unitId: UNIT,
  window: WINDOW,
  closing: { date: '2026-11-14', subMeterId: 7, value: 130 },
  previous: { date: '2026-10-14', value: 100 },
  assignments: [assignment()],
  evidence: null,
  ...over,
});

/** A meter with a commissioning baseline on its assignment (and nothing earlier): the first-ever reading case. */
const firstReading = (over: Partial<OpeningFacts> = {}, assignmentOver: Partial<AssignmentFact> = {}): OpeningFacts =>
  facts({ previous: null, assignments: [assignment({ commissionedOn: '2026-11-03', initialReading: 100, ...assignmentOver })], evidence: evidenceOf(), ...over });

const review = (verdict: OpeningVerdict) => {
  if (verdict.kind !== 'review') throw new Error(`expected a review verdict, got ${JSON.stringify(verdict)}`);
  return verdict;
};

describe('precedingWindowStart', () => {
  it('is the same day one month earlier, across a year end too', () => {
    expect(precedingWindowStart('2026-11-01')).toBe('2026-10-01');
    expect(precedingWindowStart('2026-01-05')).toBe('2025-12-05');
    expect(precedingWindowStart('2026-12-27')).toBe('2026-11-27');
  });

  it('rolls over the way the billing cycle\'s own day-of-month arithmetic does (a 31st that the earlier month lacks)', () => {
    expect(precedingWindowStart('2026-03-31')).toBe('2026-03-03'); // Feb 31 rolls to Mar 3, exactly as new Date(y, m, 31) does in BillingCycleService
  });
});

describe('coveringAssignment / continuousSince', () => {
  it('an assignment covers effective_from <= date < effective_to (the day it stopped belongs to what came next); an open one covers every later day', () => {
    const closed = assignment({ effectiveFrom: '2026-01-01', effectiveTo: '2026-10-10' });
    expect(coveringAssignment([closed], UNIT, 7, '2026-10-09')).toBe(closed);
    expect(coveringAssignment([closed], UNIT, 7, '2026-10-10')).toBeNull();
    expect(coveringAssignment([closed], UNIT, 7, '2025-12-31')).toBeNull();
    const open = assignment({ effectiveFrom: '2026-10-10' });
    expect(coveringAssignment([open], UNIT, 7, '2027-03-01')).toBe(open);
  });

  it('only the same meter on the same unit counts', () => {
    expect(coveringAssignment([assignment({ subMeterId: 8 })], UNIT, 7, '2026-11-14')).toBeNull();
    expect(coveringAssignment([assignment({ unitId: 99 })], UNIT, 7, '2026-11-14')).toBeNull();
  });

  it('the continuous stretch follows assignments of the same meter and unit that meet end-to-start, and stops at any gap or other meter', () => {
    const a1 = assignment({ id: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-06-01' });
    const a2 = assignment({ id: 2, effectiveFrom: '2026-06-01', effectiveTo: '2026-09-01' });
    const a3 = assignment({ id: 3, effectiveFrom: '2026-09-01' });
    expect(continuousSince([a1, a2, a3], a3)).toBe('2026-01-01');
    expect(continuousSince([a1, a3], a3)).toBe('2026-09-01'); // a1 ends 06-01, a3 starts 09-01: a gap
    expect(continuousSince([a1, a2, a3], assignment({ id: 3, subMeterId: 8, effectiveFrom: '2026-09-01' }))).toBe('2026-09-01'); // other meter
  });
});

describe('resolveOpening — the previous valid reading', () => {
  it('NORMAL monthly sequence: the reading of the preceding window opens this one', () => {
    expect(resolveOpening(facts())).toEqual({ kind: 'opening', value: 100, date: '2026-10-14', source: 'previous_reading' });
  });

  it('the first day of the preceding window is still recent enough; the day before it is not', () => {
    expect(resolveOpening(facts({ previous: { date: '2026-10-01', value: 90 } }))).toMatchObject({ kind: 'opening', value: 90 });
    const late = review(resolveOpening(facts({ previous: { date: '2026-09-30', value: 90 } })));
    expect(late.code).toBe('GAP_EXCEEDS_CYCLE');
  });

  it('LONG GAP: a previous reading months old is never an opening — manual review, saying the whole difference is not charged to this cycle', () => {
    const v = review(resolveOpening(facts({ previous: { date: '2026-06-20', value: 40 } })));
    expect(v.code).toBe('GAP_EXCEEDS_CYCLE');
    expect(v.reason).toContain('2026-06-20');
    expect(v.reason).toContain('2026-10-01');
    expect(v.reason).toMatch(/whole billing cycle has no reading/);
    expect(v.reason).toMatch(/not charged to this cycle automatically/);
  });

  it('there is no fixed day count: 40 days between the readings is fine when no whole cycle was skipped', () => {
    // previous Oct 2, closing Nov 14: 43 days, but the preceding window (from Oct 1) has a reading
    expect(resolveOpening(facts({ previous: { date: '2026-10-02', value: 95 } }))).toMatchObject({ kind: 'opening', value: 95 });
  });

  it('a previous reading with no usable value is not an opening (the loader never returns one; the rule is defensive)', () => {
    expect(review(resolveOpening(facts({ previous: { date: '2026-10-14', value: null } }))).code).toBe('NO_OPENING');
  });

  it('the previous reading wins over a recorded baseline (the baseline is for the meter\'s FIRST period only)', () => {
    const v = resolveOpening(facts({ assignments: [assignment({ commissionedOn: '2026-01-02', initialReading: 5 })], evidence: evidenceOf({ initialReading: 5, commissionedOn: '2026-01-02' }) }));
    expect(v).toMatchObject({ kind: 'opening', value: 100, source: 'previous_reading' });
  });
});

describe('resolveOpening — assignment continuity and identity', () => {
  it('a reading not linked to a meter cannot be checked: manual review', () => {
    expect(review(resolveOpening(facts({ closing: { date: '2026-11-14', subMeterId: null, value: 130 } }))).code).toBe('NO_ASSIGNMENT');
  });

  it('no assignment of THIS unit covers the reading for the meter it came from: manual review', () => {
    expect(review(resolveOpening(facts({ assignments: [assignment({ subMeterId: 8 })] }))).code).toBe('NO_ASSIGNMENT');
    expect(review(resolveOpening(facts({ assignments: [assignment({ unitId: 99 })] }))).code).toBe('NO_ASSIGNMENT');
    expect(review(resolveOpening(facts({ assignments: [] }))).code).toBe('NO_ASSIGNMENT');
  });

  it('ASSIGNMENT CHANGE: the meter was taken off the unit and put back later — its old reading is no opening for the new assignment', () => {
    const v = review(
      resolveOpening(
        facts({
          previous: { date: '2026-10-08', value: 100 }, // recent enough, same meter, same unit … but under the FIRST assignment
          assignments: [assignment({ id: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-10' }), assignment({ id: 2, effectiveFrom: '2026-10-20' })],
        }),
      ),
    );
    expect(v.code).toBe('NO_OPENING');
    expect(v.reason).toMatch(/earlier reading dated 2026-10-08 belongs to an earlier, non-continuous assignment/);
  });

  it('an assignment that follows the previous one without a break stays continuous: the earlier reading still opens it', () => {
    const v = resolveOpening(
      facts({
        previous: { date: '2026-10-08', value: 100 },
        assignments: [assignment({ id: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-10' }), assignment({ id: 2, effectiveFrom: '2026-10-10' })],
      }),
    );
    expect(v).toMatchObject({ kind: 'opening', value: 100, source: 'previous_reading' });
  });

  it('after a non-continuous re-assignment the NEW assignment\'s verified baseline opens the reading instead', () => {
    const v = resolveOpening(
      facts({
        previous: { date: '2026-10-08', value: 100 },
        assignments: [assignment({ id: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-10' }), assignment({ id: 2, effectiveFrom: '2026-10-20', commissionedOn: '2026-10-21', initialReading: 3 })],
        evidence: evidenceOf({ assignmentId: 2, initialReading: 3, commissionedOn: '2026-10-21' }),
      }),
    );
    expect(v).toEqual({ kind: 'opening', value: 3, date: '2026-10-21', source: 'commissioning_baseline' });
  });

  it('the day an assignment ended belongs to what came next: a reading dated that day is not covered by the ended one', () => {
    const v = review(resolveOpening(facts({ assignments: [assignment({ effectiveFrom: '2026-01-01', effectiveTo: '2026-11-14' })] })));
    expect(v.code).toBe('NO_ASSIGNMENT');
  });
});

describe('resolveOpening — the verified commissioning baseline (first-ever reading)', () => {
  it('VERIFIED first commissioning reading: meter, assignment, commissioning date and audit record agree — the baseline opens the reading', () => {
    expect(resolveOpening(firstReading())).toEqual({ kind: 'opening', value: 100, date: '2026-11-03', source: 'commissioning_baseline' });
  });

  it.each(BASELINE_EVIDENCE_ACTIONS)('an audit record written by %s is evidence (mapped with it, replaced with it, commissioned, or filled in later with a reason)', (action) => {
    expect(resolveOpening(firstReading({ evidence: evidenceOf({ action }) }))).toMatchObject({ kind: 'opening', source: 'commissioning_baseline' });
  });

  it('a baseline commissioned in the preceding window is recent enough (the first day of it, too); one commissioned before it is a gap', () => {
    expect(resolveOpening(firstReading({ evidence: evidenceOf({ commissionedOn: '2026-10-01' }) }, { commissionedOn: '2026-10-01' }))).toMatchObject({ kind: 'opening', date: '2026-10-01' });
    const old = review(resolveOpening(firstReading({ evidence: evidenceOf({ commissionedOn: '2026-09-15' }) }, { commissionedOn: '2026-09-15' })));
    expect(old.code).toBe('GAP_EXCEEDS_CYCLE');
    expect(old.reason).toMatch(/commissioned on 2026-09-15/);
  });

  it('REPLACEMENT before the window: the new meter\'s first period opens from the opening reading recorded when it took over (audited by the replacement)', () => {
    const v = resolveOpening(
      facts({
        previous: null,
        closing: { date: '2026-11-14', subMeterId: 12, value: 85 },
        assignments: [
          assignment({ id: 1, subMeterId: 11, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-20', commissionedOn: null, initialReading: null }),
          assignment({ id: 2, subMeterId: 12, subMeterCode: 'SMT-12', effectiveFrom: '2026-10-20', commissionedOn: '2026-10-20', initialReading: 5 }),
        ],
        evidence: evidenceOf({ action: 'REPLACE', assignmentId: 2, subMeterId: 12, initialReading: 5, commissionedOn: '2026-10-20' }),
      }),
    );
    expect(v).toEqual({ kind: 'opening', value: 5, date: '2026-10-20', source: 'commissioning_baseline' });
  });

  describe('MISSING baseline: manual review, never an automatic invoice', () => {
    it('nothing recorded on the assignment', () => {
      const v = review(resolveOpening(facts({ previous: null, evidence: null })));
      expect(v.code).toBe('NO_OPENING');
      expect(v.reason).toMatch(/no earlier valid reading to open from/);
      expect(v.reason).toMatch(/no commissioning baseline/);
    });

    it('an opening reading without a commissioning date, a negative or non-numeric one', () => {
      expect(review(resolveOpening(firstReading({}, { commissionedOn: null }))).code).toBe('NO_OPENING');
      expect(review(resolveOpening(firstReading({}, { initialReading: -1 }))).code).toBe('NO_OPENING');
      expect(review(resolveOpening(firstReading({}, { initialReading: Number.NaN }))).code).toBe('NO_OPENING');
      expect(review(resolveOpening(firstReading({}, { initialReading: null }))).code).toBe('NO_OPENING');
    });
  });

  describe('UNVERIFIED baseline: an initial_reading nothing vouches for is never used', () => {
    it('no audit record at all (typed into the database, imported without trace, backfilled)', () => {
      const v = review(resolveOpening(firstReading({ evidence: null })));
      expect(v.code).toBe('BASELINE_UNVERIFIED');
      expect(v.reason).toMatch(/not backed by an audit record of who recorded it and when/);
    });

    it('the audit record names nobody (a system write) or has no timestamp', () => {
      expect(review(resolveOpening(firstReading({ evidence: evidenceOf({ performedBy: null }) }))).code).toBe('BASELINE_UNVERIFIED');
      expect(review(resolveOpening(firstReading({ evidence: evidenceOf({ recordedAt: null }) }))).code).toBe('BASELINE_UNVERIFIED');
    });

    it('the figure was changed after it was recorded: the audit record says one thing, the assignment another', () => {
      const v = review(resolveOpening(firstReading({ evidence: evidenceOf({ initialReading: 50 }) })));
      expect(v.code).toBe('BASELINE_UNVERIFIED');
      expect(v.reason).toMatch(/changed after it was recorded: the audit record says 50/);
      expect(review(resolveOpening(firstReading({ evidence: evidenceOf({ commissionedOn: '2026-11-02' }) }))).code).toBe('BASELINE_UNVERIFIED');
    });

    it('the audit record belongs to another assignment or another meter', () => {
      expect(review(resolveOpening(firstReading({ evidence: evidenceOf({ assignmentId: 99 }) }))).code).toBe('BASELINE_UNVERIFIED');
      expect(review(resolveOpening(firstReading({ evidence: evidenceOf({ subMeterId: 99 }) }))).code).toBe('BASELINE_UNVERIFIED');
    });
  });

  describe('INVALID baseline: contradicts the assignment', () => {
    it('commissioned before the meter was assigned to the unit', () => {
      const v = review(resolveOpening(firstReading({}, { effectiveFrom: '2026-11-05', commissionedOn: '2026-11-03' })));
      expect(v.code).toBe('BASELINE_INVALID');
    });

    it('commissioned after the reading it is meant to open', () => {
      const v = review(resolveOpening(firstReading({}, { commissionedOn: '2026-11-15' })));
      expect(v.code).toBe('BASELINE_INVALID');
    });
  });
});
