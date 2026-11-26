import {
  BillingPeriod,
  PeriodReadingFact,
  UnitAssignmentFact,
  checkMeterChangeBilling,
  computeChainConsumption,
  groupReadingsByMeter,
  mixedMeterBlock,
  planMeterChain,
} from './meter-replacement-consumption.util';

const PERIOD: BillingPeriod = { start: '2026-10-01', end: '2026-10-31' };

let seq = 0;
const assignment = (o: Partial<UnitAssignmentFact> & Pick<UnitAssignmentFact, 'subMeterId' | 'effectiveFrom' | 'effectiveTo'>): UnitAssignmentFact => ({
  id: ++seq,
  unitId: 7,
  subMeterCode: `SM-${o.subMeterId}`,
  initialReading: null,
  finalReading: null,
  ...o,
});
const reading = (subMeterId: number | null, readingDate: string, readingValue: number | null, extra: Partial<PeriodReadingFact> = {}): PeriodReadingFact => ({
  id: ++seq,
  subMeterId,
  subMeterCode: subMeterId === null ? null : `SM-${subMeterId}`,
  readingDate,
  readingValue,
  rejected: false,
  ...extra,
});

describe('groupReadingsByMeter — which meters stand behind a unit\'s readings', () => {
  it('groups by meter with counts and first/last day, oldest meter first', () => {
    const groups = groupReadingsByMeter([reading(2, '2026-10-20', 40), reading(1, '2026-10-01', 1000), reading(1, '2026-10-15', 1140), reading(2, '2026-10-31', 85)], PERIOD);
    expect(groups).toEqual([
      { subMeterId: 1, subMeterCode: 'SM-1', readings: 2, firstDate: '2026-10-01', lastDate: '2026-10-15' },
      { subMeterId: 2, subMeterCode: 'SM-2', readings: 2, firstDate: '2026-10-20', lastDate: '2026-10-31' },
    ]);
  });

  it('counts EVERY stored row — rejected and blank ones too: they are rows the single-meter subtraction would read', () => {
    const groups = groupReadingsByMeter([reading(1, '2026-10-01', 10), reading(2, '2026-10-02', null), reading(3, '2026-10-03', 5, { rejected: true })], PERIOD);
    expect(groups.map((g) => g.subMeterId)).toEqual([1, 2, 3]);
  });

  it('a row with no meter link is never a second meter', () => {
    expect(groupReadingsByMeter([reading(1, '2026-10-01', 10), reading(null, '2026-10-05', 12)], PERIOD)).toHaveLength(1);
  });

  it('leaves out rows dated outside the period when asked to', () => {
    expect(groupReadingsByMeter([reading(1, '2026-10-01', 10), reading(2, '2026-09-30', 12), reading(3, '2026-11-01', 13)], PERIOD)).toHaveLength(1);
  });
});

describe('mixedMeterBlock — readings of two meters with no replacement between them', () => {
  it('is null for none, or one, meter', () => {
    expect(mixedMeterBlock([], PERIOD)).toBeNull();
    expect(mixedMeterBlock(groupReadingsByMeter([reading(1, '2026-10-01', 10), reading(1, '2026-10-30', 50)]), PERIOD)).toBeNull();
  });

  it('blocks with the meters, their reading counts and dates, and what to do about it', () => {
    const blocked = mixedMeterBlock(groupReadingsByMeter([reading(1, '2026-10-01', 10), reading(1, '2026-10-12', 30), reading(2, '2026-10-20', 4)]), PERIOD);
    expect(blocked).toMatchObject({ kind: 'blocked', code: 'MIXED_METER_READINGS' });
    expect(blocked?.reason).toContain('meter SM-1 (2 readings, 2026-10-01 to 2026-10-12)');
    expect(blocked?.reason).toContain('meter SM-2 (1 reading, 2026-10-20 to 2026-10-20)');
    expect(blocked?.reason).toMatch(/no replacement in that period/);
    expect(blocked?.reason).toMatch(/Record the meter replacement, or correct which meter these readings belong to/);
  });
});

describe('checkMeterChangeBilling — the one question Billing Readiness asks, answered by billing\'s own rules', () => {
  const replaced = () => [
    assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-16', finalReading: 1150 }),
    assignment({ subMeterId: 2, effectiveFrom: '2026-10-16', effectiveTo: null, initialReading: 5 }),
  ];
  const replacedReadings = () => [reading(1, '2026-10-01', 1000), reading(1, '2026-10-15', 1140), reading(2, '2026-10-16', 12), reading(2, '2026-10-31', 85)];

  it('a unit with one meter and readings from that meter is not affected: the original readiness rules apply unchanged', () => {
    const one = [assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: null })];
    expect(checkMeterChangeBilling(one, [reading(1, '2026-10-02', 5), reading(1, '2026-10-30', 9)], PERIOD)).toEqual({ kind: 'not_applicable' });
    expect(checkMeterChangeBilling(one, [], PERIOD)).toEqual({ kind: 'not_applicable' }); // "no reading at all" stays the ORIGINAL rule's business
    expect(checkMeterChangeBilling([], [reading(null, '2026-10-02', 5)], PERIOD)).toEqual({ kind: 'not_applicable' });
  });

  it('a complete replacement is ok, and says what billing will charge', () => {
    expect(checkMeterChangeBilling(replaced(), replacedReadings(), PERIOD)).toEqual({ kind: 'ok', consumption: 230 });
  });

  it('a replacement with no final reading is blocked, and points at the assignment whose reading is missing', () => {
    const assignments = replaced();
    assignments[0].finalReading = null;
    const check = checkMeterChangeBilling(assignments, replacedReadings(), PERIOD);
    expect(check).toMatchObject({ kind: 'blocked', code: 'MISSING_FINAL_READING', subMeterId: 1, assignmentId: assignments[0].id });
  });

  it('a replacement with no opening reading is blocked, and points at the NEW meter\'s assignment', () => {
    const assignments = replaced();
    assignments[1].initialReading = null;
    expect(checkMeterChangeBilling(assignments, replacedReadings(), PERIOD)).toMatchObject({ kind: 'blocked', code: 'MISSING_OPENING_READING', subMeterId: 2, assignmentId: assignments[1].id });
  });

  it('a replaced unit whose NEW meter has sent nothing is blocked even though the unit has plenty of readings (the old meter\'s)', () => {
    const check = checkMeterChangeBilling(replaced(), replacedReadings().filter((r) => r.subMeterId !== 2), PERIOD);
    expect(check).toMatchObject({ kind: 'blocked', code: 'NO_METER_READING', subMeterId: 2 });
  });

  it('readings from two meters with no replacement recorded are blocked', () => {
    const one = [assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: null })];
    expect(checkMeterChangeBilling(one, [reading(1, '2026-10-02', 5), reading(9, '2026-10-30', 9)], PERIOD)).toMatchObject({ kind: 'blocked', code: 'MIXED_METER_READINGS' });
  });

  it('a replacement the day before the period with an old-meter reading stranded inside it is blocked (the stray the single path would subtract)', () => {
    const assignments = [
      assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-09-30', finalReading: 900 }),
      assignment({ subMeterId: 2, effectiveFrom: '2026-09-30', effectiveTo: null, initialReading: 4 }),
    ];
    const readings = [reading(2, '2026-10-01', 9), reading(2, '2026-10-31', 59), reading(1, '2026-10-12', 99999)];
    expect(checkMeterChangeBilling(assignments, readings, PERIOD)).toMatchObject({ kind: 'blocked', code: 'MIXED_METER_READINGS' });
  });

  it('a gap between two meters inside the period is blocked, whatever the readings', () => {
    const assignments = [
      assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-10', finalReading: 500 }),
      assignment({ subMeterId: 2, effectiveFrom: '2026-10-14', effectiveTo: null, initialReading: 3 }),
    ];
    expect(checkMeterChangeBilling(assignments, [], PERIOD)).toMatchObject({ kind: 'blocked', code: 'UNMETERED_GAP', subMeterId: 1 });
  });

  it('PARITY: the verdict is exactly what plan + compute give (billing composes the same two functions)', () => {
    const cases: [UnitAssignmentFact[], PeriodReadingFact[]][] = [
      [replaced(), replacedReadings()],
      [replaced(), replacedReadings().filter((r) => r.readingDate !== '2026-10-31')],
      [replaced().map((a, i) => (i === 0 ? { ...a, finalReading: null } : a)), replacedReadings()],
    ];
    for (const [assignments, readings] of cases) {
      const plan = planMeterChain(assignments, PERIOD);
      if (plan.kind !== 'chain') throw new Error('fixture must be a chain');
      const direct = computeChainConsumption(plan.segments, readings, PERIOD);
      const check = checkMeterChangeBilling(assignments, readings, PERIOD);
      if (direct.kind === 'ok') expect(check).toEqual({ kind: 'ok', consumption: direct.consumption });
      else expect(check).toEqual(direct);
    }
  });
});

describe('block codes carry what the "record the reading" action and readiness need', () => {
  it('every block of a chain names a code, a plain sentence, and (when one assignment is at fault) which', () => {
    const assignments = [
      assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-16', finalReading: 1150 }),
      assignment({ subMeterId: 2, effectiveFrom: '2026-10-16', effectiveTo: null, initialReading: 5 }),
    ];
    const plan = planMeterChain(assignments, PERIOD);
    if (plan.kind !== 'chain') throw new Error('chain expected');
    const scenarios: [string, PeriodReadingFact[]][] = [
      ['NO_METER_READING', []],
      ['CONFLICTING_READINGS', [reading(1, '2026-10-01', 1000), reading(1, '2026-10-01', 1001), reading(2, '2026-10-31', 85)]],
      ['READING_ABOVE_FINAL', [reading(1, '2026-10-01', 1000), reading(1, '2026-10-15', 1200), reading(2, '2026-10-31', 85)]],
      ['READING_BELOW_OPENING', [reading(1, '2026-10-01', 1000), reading(2, '2026-10-17', 3), reading(2, '2026-10-31', 85)]],
    ];
    for (const [code, readings] of scenarios) {
      const result = computeChainConsumption(plan.segments, readings, PERIOD);
      expect(result).toMatchObject({ kind: 'blocked', code });
      const blocked = result as { reason: string; assignmentId?: number; subMeterId?: number };
      expect(blocked.reason.length).toBeGreaterThan(20);
      expect(blocked.assignmentId).toBeDefined();
      expect(blocked.subMeterId).toBeDefined();
    }
  });

  it('NEGATIVE_CONSUMPTION and NO_METERED_DAYS are reported with their own codes', () => {
    const middle = [
      assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-10', finalReading: 500 }),
      assignment({ subMeterId: 2, effectiveFrom: '2026-10-10', effectiveTo: '2026-10-20', initialReading: 90, finalReading: 60 }),
      assignment({ subMeterId: 3, effectiveFrom: '2026-10-20', effectiveTo: null, initialReading: 9 }),
    ];
    const plan = planMeterChain(middle, PERIOD);
    if (plan.kind !== 'chain') throw new Error('chain expected');
    expect(computeChainConsumption(plan.segments, [reading(1, '2026-10-01', 400), reading(3, '2026-10-31', 49)], PERIOD)).toMatchObject({ kind: 'blocked', code: 'NEGATIVE_CONSUMPTION', subMeterId: 2 });

    const empty = [
      assignment({ subMeterId: 1, effectiveFrom: '2026-10-12', effectiveTo: '2026-10-12' }),
      assignment({ subMeterId: 2, effectiveFrom: '2026-10-12', effectiveTo: '2026-10-12' }),
    ];
    const emptyPlan = planMeterChain(empty, PERIOD);
    if (emptyPlan.kind !== 'chain') throw new Error('chain expected');
    expect(computeChainConsumption(emptyPlan.segments, [], PERIOD)).toMatchObject({ kind: 'blocked', code: 'NO_METERED_DAYS' });
  });
});
