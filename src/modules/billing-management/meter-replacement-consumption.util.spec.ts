import {
  BillingPeriod,
  ChainSegment,
  PeriodReadingFact,
  UnitAssignmentFact,
  computeChainConsumption,
  planMeterChain,
} from './meter-replacement-consumption.util';

const PERIOD: BillingPeriod = { start: '2026-10-01', end: '2026-10-31' };

let seq = 0;
const nextId = (): number => ++seq;

const assignment = (o: Partial<UnitAssignmentFact> & Pick<UnitAssignmentFact, 'subMeterId' | 'effectiveFrom' | 'effectiveTo'>): UnitAssignmentFact => ({
  id: nextId(),
  unitId: 7,
  subMeterCode: `SM-${o.subMeterId}`,
  initialReading: null,
  finalReading: null,
  ...o,
});

const reading = (subMeterId: number | null, readingDate: string, readingValue: number | null, extra: Partial<PeriodReadingFact> = {}): PeriodReadingFact => ({
  id: nextId(),
  subMeterId,
  readingDate,
  readingValue,
  rejected: false,
  ...extra,
});

/** The textbook case: meter 1 until 16 Oct (final reading 1150), meter 2 from 16 Oct (opening reading 5). */
const midPeriod = () => ({
  assignments: [
    assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-16', finalReading: 1150 }),
    assignment({ subMeterId: 2, effectiveFrom: '2026-10-16', effectiveTo: null, initialReading: 5 }),
  ],
  readings: [
    reading(1, '2026-10-01', 1000),
    reading(1, '2026-10-08', 1060),
    reading(1, '2026-10-15', 1140),
    reading(2, '2026-10-16', 12),
    reading(2, '2026-10-20', 40),
    reading(2, '2026-10-31', 85),
  ],
});

/** Plan + compute in one go, the way the billing service uses them. */
function run(assignments: UnitAssignmentFact[], readings: PeriodReadingFact[], period: BillingPeriod = PERIOD) {
  const plan = planMeterChain(assignments, period);
  if (plan.kind !== 'chain') return plan;
  return computeChainConsumption(plan.segments, readings, period);
}

const blockedReason = (result: ReturnType<typeof run>): string => {
  expect(result.kind).toBe('blocked');
  return (result as { reason: string }).reason;
};

describe('planMeterChain — when a unit needs the multi-meter calculation', () => {
  it('a unit with no assignment history is measured the original way', () => {
    expect(planMeterChain([], PERIOD)).toEqual({ kind: 'single' });
  });

  it('a unit with exactly one assignment (open) is measured the original way', () => {
    expect(planMeterChain([assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: null })], PERIOD)).toEqual({ kind: 'single' });
  });

  it('a unit whose only assignment started inside the period (its first meter) is measured the original way', () => {
    expect(planMeterChain([assignment({ subMeterId: 1, effectiveFrom: '2026-10-12', effectiveTo: null, initialReading: 3 })], PERIOD)).toEqual({ kind: 'single' });
  });

  it('a unit whose only assignment ended inside the period (decommissioned, nothing took over) is measured the original way', () => {
    expect(planMeterChain([assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-20', finalReading: 900 })], PERIOD)).toEqual({ kind: 'single' });
  });

  it('a replacement the day BEFORE the period is measured the original way (the period holds only the new meter)', () => {
    const plan = planMeterChain(
      [
        assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-09-30', finalReading: 900 }),
        assignment({ subMeterId: 2, effectiveFrom: '2026-09-30', effectiveTo: null, initialReading: 4 }),
      ],
      PERIOD,
    );
    expect(plan).toEqual({ kind: 'single' });
  });

  it('a replacement the day AFTER the period is measured the original way (the period holds only the old meter)', () => {
    const plan = planMeterChain(
      [
        assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-11-01', finalReading: 900 }),
        assignment({ subMeterId: 2, effectiveFrom: '2026-11-01', effectiveTo: null, initialReading: 4 }),
      ],
      PERIOD,
    );
    expect(plan).toEqual({ kind: 'single' });
  });

  it('a gap that ends before the period starts (an old unmapping, then a new meter) is measured the original way', () => {
    const plan = planMeterChain(
      [
        assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-08-10', finalReading: 900 }),
        assignment({ subMeterId: 2, effectiveFrom: '2026-09-15', effectiveTo: null, initialReading: 4 }),
      ],
      PERIOD,
    );
    expect(plan).toEqual({ kind: 'single' });
  });

  it('a gap that starts inside the period but whose second meter starts after it is measured the original way (one meter in the period)', () => {
    const plan = planMeterChain(
      [
        assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-10', finalReading: 900 }),
        assignment({ subMeterId: 2, effectiveFrom: '2026-11-05', effectiveTo: null, initialReading: 4 }),
      ],
      PERIOD,
    );
    expect(plan).toEqual({ kind: 'single' });
  });

  it('a replacement in the middle of the period is a chain of two segments with the hand-over flags set', () => {
    const { assignments } = midPeriod();
    const plan = planMeterChain(assignments, PERIOD);
    expect(plan.kind).toBe('chain');
    const segments = (plan as { segments: ChainSegment[] }).segments;
    expect(segments.map((s) => [s.assignment.subMeterId, s.startsAtHandover, s.endsAtHandover, s.measuresDays])).toEqual([
      [1, false, true, true],
      [2, true, false, true],
    ]);
  });

  it('a replacement on the FIRST day is still a chain: the old meter has no day in the period and needs no reading', () => {
    const plan = planMeterChain(
      [
        assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-01', finalReading: 900 }),
        assignment({ subMeterId: 2, effectiveFrom: '2026-10-01', effectiveTo: null, initialReading: 4 }),
      ],
      PERIOD,
    );
    expect(plan.kind).toBe('chain');
    const segments = (plan as { segments: ChainSegment[] }).segments;
    expect(segments.map((s) => [s.assignment.subMeterId, s.startsAtHandover, s.endsAtHandover, s.measuresDays])).toEqual([
      [1, false, true, false],
      [2, true, false, true],
    ]);
  });

  it('a replacement on the LAST day is a chain: the new meter measures that one day', () => {
    const plan = planMeterChain(
      [
        assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-31', finalReading: 900 }),
        assignment({ subMeterId: 2, effectiveFrom: '2026-10-31', effectiveTo: null, initialReading: 4 }),
      ],
      PERIOD,
    );
    expect(plan.kind).toBe('chain');
    const segments = (plan as { segments: ChainSegment[] }).segments;
    expect(segments.map((s) => [s.assignment.subMeterId, s.measuresDays])).toEqual([
      [1, true],
      [2, true],
    ]);
  });

  it('a replacement on a one-day period is a chain', () => {
    const day: BillingPeriod = { start: '2026-10-05', end: '2026-10-05' };
    const plan = planMeterChain(
      [
        assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-05', finalReading: 900 }),
        assignment({ subMeterId: 2, effectiveFrom: '2026-10-05', effectiveTo: null, initialReading: 4 }),
      ],
      day,
    );
    expect(plan.kind).toBe('chain');
  });

  it('two replacements in one period make a chain of three; the middle meter is bounded on both sides', () => {
    const plan = planMeterChain(
      [
        assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-10', finalReading: 500 }),
        assignment({ subMeterId: 2, effectiveFrom: '2026-10-10', effectiveTo: '2026-10-20', initialReading: 2, finalReading: 60 }),
        assignment({ subMeterId: 3, effectiveFrom: '2026-10-20', effectiveTo: null, initialReading: 9 }),
      ],
      PERIOD,
    );
    const segments = (plan as { segments: ChainSegment[] }).segments;
    expect(segments.map((s) => [s.assignment.subMeterId, s.startsAtHandover, s.endsAtHandover])).toEqual([
      [1, false, true],
      [2, true, true],
      [3, true, false],
    ]);
  });

  it('a meter fitted and replaced on the same day leaves a segment with no day in it (it is carried, but measures nothing)', () => {
    const plan = planMeterChain(
      [
        assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-12', finalReading: 500 }),
        assignment({ subMeterId: 2, effectiveFrom: '2026-10-12', effectiveTo: '2026-10-12' }),
        assignment({ subMeterId: 3, effectiveFrom: '2026-10-12', effectiveTo: null, initialReading: 9 }),
      ],
      PERIOD,
    );
    const segments = (plan as { segments: ChainSegment[] }).segments;
    expect(segments.map((s) => [s.assignment.subMeterId, s.measuresDays])).toEqual([
      [1, true],
      [2, false],
      [3, true],
    ]);
  });

  it('assignments handed over in any order give the same plan', () => {
    const { assignments } = midPeriod();
    const forward = planMeterChain(assignments, PERIOD);
    const backward = planMeterChain([...assignments].reverse(), PERIOD);
    expect(backward).toEqual(forward);
  });

  it('BLOCKS when two meters measured the unit in the period with unmeasured days between them', () => {
    const plan = planMeterChain(
      [
        assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-10', finalReading: 500 }),
        assignment({ subMeterId: 2, effectiveFrom: '2026-10-14', effectiveTo: null, initialReading: 3 }),
      ],
      PERIOD,
    );
    expect(plan.kind).toBe('blocked');
    const reason = (plan as { reason: string }).reason;
    expect(reason).toContain('2026-10-10');
    expect(reason).toContain('2026-10-14');
    expect(reason).toMatch(/never measured/);
  });

  it('BLOCKS overlapping assignments instead of choosing one', () => {
    const plan = planMeterChain(
      [
        assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-20', finalReading: 500 }),
        assignment({ subMeterId: 2, effectiveFrom: '2026-10-15', effectiveTo: null, initialReading: 3 }),
      ],
      PERIOD,
    );
    expect(plan.kind).toBe('blocked');
    expect((plan as { reason: string }).reason).toMatch(/overlap/);
  });

  it('BLOCKS a meter that is still open while another one measures the unit', () => {
    const plan = planMeterChain(
      [
        assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: null }),
        assignment({ subMeterId: 2, effectiveFrom: '2026-10-15', effectiveTo: null, initialReading: 3 }),
      ],
      PERIOD,
    );
    expect(plan.kind).toBe('blocked');
    expect((plan as { reason: string }).reason).toMatch(/still open/);
  });
});

describe('computeChainConsumption — each meter measured on its own, then added up', () => {
  it('mid-period replacement: (final reading - period opening) + (period closing - opening reading of the new meter)', () => {
    const { assignments, readings } = midPeriod();
    const result = run(assignments, readings);
    expect(result).toMatchObject({ kind: 'ok', consumption: 230 });
    const ok = result as Extract<ReturnType<typeof computeChainConsumption>, { kind: 'ok' }>;
    expect(ok.segments).toEqual([
      expect.objectContaining({ subMeterId: 1, opening: 1000, openingFrom: 'reading', closing: 1150, closingFrom: 'final reading', consumption: 150 }),
      expect.objectContaining({ subMeterId: 2, opening: 5, openingFrom: 'initial reading', closing: 85, closingFrom: 'reading', consumption: 80 }),
    ]);
  });

  it('never subtracts a reading of one meter from a reading of another: the naive newest-minus-oldest would be -915', () => {
    const { assignments, readings } = midPeriod();
    const naive = 85 - 1000; // what the single-meter calculation gives on these rows
    expect(naive).toBe(-915);
    const result = run(assignments, readings);
    expect((result as { consumption: number }).consumption).toBe(230);
    expect((result as { consumption: number }).consumption).not.toBe(naive);
  });

  it('the new meter\'s register may start HIGHER than the old one\'s: still correct (the naive result would be silently wrong)', () => {
    const assignments = [
      assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-16', finalReading: 160 }),
      assignment({ subMeterId: 2, effectiveFrom: '2026-10-16', effectiveTo: null, initialReading: 5000 }),
    ];
    const readings = [reading(1, '2026-10-01', 100), reading(1, '2026-10-15', 150), reading(2, '2026-10-16', 5010), reading(2, '2026-10-31', 5040)];
    expect(run(assignments, readings)).toMatchObject({ kind: 'ok', consumption: 60 + 40 });
  });

  it('replacement on the FIRST day: only the new meter measures the period, from its recorded opening reading', () => {
    const assignments = [
      assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-01' }), // its final reading belongs to the previous period
      assignment({ subMeterId: 2, effectiveFrom: '2026-10-01', effectiveTo: null, initialReading: 5 }),
    ];
    const readings = [reading(2, '2026-10-01', 9), reading(2, '2026-10-31', 85)];
    const result = run(assignments, readings);
    expect(result).toMatchObject({ kind: 'ok', consumption: 80 });
    expect((result as { segments: unknown[] }).segments).toHaveLength(1); // the old meter contributes nothing and needs nothing
  });

  it('replacement on the LAST day: the old meter up to its final reading, the new meter for that one day', () => {
    const assignments = [
      assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-31', finalReading: 1150 }),
      assignment({ subMeterId: 2, effectiveFrom: '2026-10-31', effectiveTo: null, initialReading: 5 }),
    ];
    const readings = [reading(1, '2026-10-01', 1000), reading(1, '2026-10-30', 1140), reading(2, '2026-10-31', 8)];
    expect(run(assignments, readings)).toMatchObject({ kind: 'ok', consumption: 150 + 3 });
  });

  it('replacement on the last day with NO reading from the new meter that day is blocked (nothing to measure its day up to)', () => {
    const assignments = [
      assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-31', finalReading: 1150 }),
      assignment({ subMeterId: 2, effectiveFrom: '2026-10-31', effectiveTo: null, initialReading: 5 }),
    ];
    const reason = blockedReason(run(assignments, [reading(1, '2026-10-01', 1000), reading(1, '2026-10-30', 1140)]));
    expect(reason).toContain('SM-2');
    expect(reason).toContain('2026-10-31');
    expect(reason).toMatch(/no reading/);
  });

  it('a meter fitted and replaced on the same day contributes nothing; its neighbours use the recorded readings', () => {
    const assignments = [
      assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-12', finalReading: 1100 }),
      assignment({ subMeterId: 2, effectiveFrom: '2026-10-12', effectiveTo: '2026-10-12' }), // no readings recorded at all, and none needed
      assignment({ subMeterId: 3, effectiveFrom: '2026-10-12', effectiveTo: null, initialReading: 9 }),
    ];
    const readings = [reading(1, '2026-10-01', 1000), reading(1, '2026-10-11', 1090), reading(3, '2026-10-13', 12), reading(3, '2026-10-31', 59)];
    const result = run(assignments, readings);
    expect(result).toMatchObject({ kind: 'ok', consumption: 100 + 50 });
    expect((result as { segments: unknown[] }).segments).toHaveLength(2);
  });

  it('two replacements: each of the three meters is measured on its own', () => {
    const assignments = [
      assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-10', finalReading: 500 }),
      assignment({ subMeterId: 2, effectiveFrom: '2026-10-10', effectiveTo: '2026-10-20', initialReading: 2, finalReading: 60 }),
      assignment({ subMeterId: 3, effectiveFrom: '2026-10-20', effectiveTo: null, initialReading: 9 }),
    ];
    const readings = [
      reading(1, '2026-10-01', 400),
      reading(1, '2026-10-09', 490),
      reading(2, '2026-10-12', 20),
      reading(2, '2026-10-19', 55),
      reading(3, '2026-10-25', 30),
      reading(3, '2026-10-31', 49),
    ];
    // (500-400) + (60-2) + (49-9)
    expect(run(assignments, readings)).toMatchObject({ kind: 'ok', consumption: 100 + 58 + 40 });
  });

  it('the replaced meter needs only ONE reading inside the period (the recorded final reading is its other end)', () => {
    const { assignments } = midPeriod();
    const readings = [reading(1, '2026-10-14', 1130), reading(2, '2026-10-17', 20), reading(2, '2026-10-31', 85)];
    expect(run(assignments, readings)).toMatchObject({ kind: 'ok', consumption: 20 + 80 });
  });

  it('zero consumption is a valid result (a meter that did not move), not a block', () => {
    const assignments = [
      assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-16', finalReading: 1000 }),
      assignment({ subMeterId: 2, effectiveFrom: '2026-10-16', effectiveTo: null, initialReading: 5 }),
    ];
    const readings = [reading(1, '2026-10-01', 1000), reading(2, '2026-10-31', 5)];
    expect(run(assignments, readings)).toMatchObject({ kind: 'ok', consumption: 0 });
  });

  it('adds fractional readings without floating-point noise (stored to 4 decimals)', () => {
    const assignments = [
      assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-16', finalReading: 0.3 }),
      assignment({ subMeterId: 2, effectiveFrom: '2026-10-16', effectiveTo: null, initialReading: 0.1 }),
    ];
    const readings = [reading(1, '2026-10-01', 0.1), reading(2, '2026-10-31', 0.3)];
    // (0.3 - 0.1) + (0.3 - 0.1) in plain floating point is 0.39999999999999997
    expect((run(assignments, readings) as { consumption: number }).consumption).toBe(0.4);
  });

  describe('a missing, inconsistent or backwards boundary reading blocks the unit with the reason', () => {
    it('the replaced meter has no recorded final reading', () => {
      const { assignments, readings } = midPeriod();
      assignments[0].finalReading = null;
      const reason = blockedReason(run(assignments, readings));
      expect(reason).toContain('SM-1');
      expect(reason).toContain('2026-10-16');
      expect(reason).toMatch(/final reading was not recorded/);
      expect(reason).not.toMatch(/generate/i); // no bill-run wording in the rule's own sentence: each caller adds its own remedy
    });

    it('the new meter has no recorded opening reading', () => {
      const { assignments, readings } = midPeriod();
      assignments[1].initialReading = null;
      const reason = blockedReason(run(assignments, readings));
      expect(reason).toContain('SM-2');
      expect(reason).toMatch(/opening reading was not recorded/);
    });

    it('a replacement recorded with neither reading is blocked, never billed from the other meter\'s register', () => {
      const { assignments, readings } = midPeriod();
      assignments[0].finalReading = null;
      assignments[1].initialReading = null;
      expect(run(assignments, readings).kind).toBe('blocked');
    });

    it('the replaced meter has no reading at all in its part of the period', () => {
      const { assignments, readings } = midPeriod();
      const reason = blockedReason(run(assignments, readings.filter((r) => r.subMeterId !== 1)));
      expect(reason).toContain('SM-1');
      expect(reason).toContain('2026-10-01 to 2026-10-15');
      expect(reason).toMatch(/nothing to measure its consumption from/);
    });

    it('the new meter has no reading at all in its part of the period', () => {
      const { assignments, readings } = midPeriod();
      const reason = blockedReason(run(assignments, readings.filter((r) => r.subMeterId !== 2)));
      expect(reason).toContain('SM-2');
      expect(reason).toContain('2026-10-16 to 2026-10-31');
      expect(reason).toMatch(/nothing to measure its consumption up to/);
    });

    it('the final reading is LOWER than a reading the old meter already gave (the counter would have gone backwards)', () => {
      const { assignments, readings } = midPeriod();
      assignments[0].finalReading = 1100; // the meter had already read 1140
      const reason = blockedReason(run(assignments, readings));
      expect(reason).toContain('1140');
      expect(reason).toContain('1100');
      expect(reason).toMatch(/contradict/);
    });

    it('a reading of the new meter is LOWER than the opening reading recorded for it', () => {
      const { assignments, readings } = midPeriod();
      assignments[1].initialReading = 20; // the meter had already read 12
      const reason = blockedReason(run(assignments, readings));
      expect(reason).toContain('SM-2');
      expect(reason).toContain('12');
      expect(reason).toMatch(/lower than the opening reading 20/);
    });

    it('a middle meter whose final reading is below its opening reading is negative: blocked, not billed as zero', () => {
      const assignments = [
        assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: '2026-10-10', finalReading: 500 }),
        assignment({ subMeterId: 2, effectiveFrom: '2026-10-10', effectiveTo: '2026-10-20', initialReading: 90, finalReading: 60 }),
        assignment({ subMeterId: 3, effectiveFrom: '2026-10-20', effectiveTo: null, initialReading: 9 }),
      ];
      const readings = [reading(1, '2026-10-01', 400), reading(3, '2026-10-31', 49)];
      const reason = blockedReason(run(assignments, readings));
      expect(reason).toContain('SM-2');
      expect(reason).toMatch(/negative consumption/);
    });

    it('no assignment covers any day of the period', () => {
      const assignments = [
        assignment({ subMeterId: 1, effectiveFrom: '2026-10-12', effectiveTo: '2026-10-12' }),
        assignment({ subMeterId: 2, effectiveFrom: '2026-10-12', effectiveTo: '2026-10-12' }),
      ];
      expect(blockedReason(run(assignments, []))).toMatch(/no meter measured the unit on any day/);
    });
  });

  describe('late-arriving readings', () => {
    it('the result does not depend on the order the readings were stored in (a late file for earlier days is just another row)', () => {
      const { assignments, readings } = midPeriod();
      const inStoredOrder = run(assignments, readings);
      const arrivedLate = run(assignments, [...readings].reverse());
      const shuffled = run(assignments, [readings[3], readings[0], readings[5], readings[1], readings[4], readings[2]]);
      expect(arrivedLate).toEqual(inStoredOrder);
      expect(shuffled).toEqual(inStoredOrder);
    });

    it('a LATE reading of the old meter for a day before the replacement is used as its opening / counted in its window', () => {
      const { assignments, readings } = midPeriod();
      const withLate = [...readings, reading(1, '2026-09-30' /* before the period: not used */, 990), reading(1, '2026-10-02', 1010)];
      // opening stays the earliest reading INSIDE the period (10-01 = 1000), the late 10-02 row changes nothing but is accepted
      expect(run(assignments, withLate)).toMatchObject({ kind: 'ok', consumption: 230 });
    });

    it('a late reading that arrives for the FIRST day of the old meter\'s window becomes its new opening', () => {
      const { assignments, readings } = midPeriod();
      const withoutFirst = readings.filter((r) => r.readingDate !== '2026-10-01');
      expect(run(assignments, withoutFirst)).toMatchObject({ kind: 'ok', consumption: 1150 - 1060 + 80 }); // opening = 10-08 until the late row lands
      expect(run(assignments, readings)).toMatchObject({ kind: 'ok', consumption: 230 }); // ... and 1000 once it does
    });

    it('an old-meter reading dated ON or AFTER the replacement day is not used (the window ended): it is left out, never subtracted', () => {
      const { assignments, readings } = midPeriod();
      const stray = reading(1, '2026-10-16', 9999);
      const strayLater = reading(1, '2026-10-25', 12345);
      const result = run(assignments, [...readings, stray, strayLater]);
      expect(result).toMatchObject({ kind: 'ok', consumption: 230, ignoredReadings: 2 });
    });

    it('a new-meter reading dated BEFORE its start is not used either', () => {
      const { assignments, readings } = midPeriod();
      const result = run(assignments, [...readings, reading(2, '2026-10-14', 1)]);
      expect(result).toMatchObject({ kind: 'ok', consumption: 230, ignoredReadings: 1 });
    });
  });

  describe('duplicate and unusable readings', () => {
    it('two identical readings for the same day are one reading', () => {
      const { assignments, readings } = midPeriod();
      const result = run(assignments, [...readings, reading(1, '2026-10-01', 1000), reading(2, '2026-10-31', 85)]);
      expect(result).toMatchObject({ kind: 'ok', consumption: 230 });
    });

    it('two DIFFERENT readings for the day a meter\'s measurement starts from block the unit (no winner is picked)', () => {
      const { assignments, readings } = midPeriod();
      const reason = blockedReason(run(assignments, [...readings, reading(1, '2026-10-01', 1003)]));
      expect(reason).toContain('SM-1');
      expect(reason).toContain('2026-10-01');
      expect(reason).toMatch(/conflicting readings/);
    });

    it('two different readings for the day a meter\'s measurement ends at block the unit', () => {
      const { assignments, readings } = midPeriod();
      const reason = blockedReason(run(assignments, [...readings, reading(2, '2026-10-31', 90)]));
      expect(reason).toContain('SM-2');
      expect(reason).toMatch(/conflicting readings/);
    });

    it('a conflict on a day that is NOT a boundary is irrelevant to the result', () => {
      const { assignments, readings } = midPeriod();
      const result = run(assignments, [...readings, reading(2, '2026-10-20', 41)]); // 10-20 already holds 40 — an interior day
      expect(result).toMatchObject({ kind: 'ok', consumption: 230 });
    });

    it('a rejected reading is never used: the previous valid reading becomes the boundary', () => {
      const { assignments, readings } = midPeriod();
      readings[5].rejected = true; // the 10-31 reading (85) was rejected by a reviewer
      expect(run(assignments, readings)).toMatchObject({ kind: 'ok', consumption: 150 + (40 - 5) });
    });

    it('a reading with no usable value (blank / not numeric, kept as an anomaly) is never used, and never read as zero', () => {
      const { assignments, readings } = midPeriod();
      const result = run(assignments, [...readings, reading(1, '2026-10-02', null), reading(2, '2026-10-30', null)]);
      expect(result).toMatchObject({ kind: 'ok', consumption: 230 });
    });

    it('a blank reading on the only day a meter has is "no reading", not an opening of zero', () => {
      const { assignments } = midPeriod();
      const readings = [reading(1, '2026-10-01', null), reading(2, '2026-10-31', 85)];
      expect(blockedReason(run(assignments, readings))).toContain('SM-1');
    });

    it('readings with no meter link, or of a meter that is not part of the chain, are left out', () => {
      const { assignments, readings } = midPeriod();
      const result = run(assignments, [...readings, reading(null, '2026-10-05', 1), reading(99, '2026-10-05', 1)]);
      expect(result).toMatchObject({ kind: 'ok', consumption: 230, ignoredReadings: 2 });
    });

    it('readings outside the billing period are never used', () => {
      const { assignments, readings } = midPeriod();
      const result = run(assignments, [...readings, reading(1, '2026-09-20', 1), reading(2, '2026-11-02', 100000)]);
      expect(result).toMatchObject({ kind: 'ok', consumption: 230 });
    });
  });

  it('does not change the rows it is given (it only reads)', () => {
    const { assignments, readings } = midPeriod();
    const assignmentsBefore = JSON.stringify(assignments);
    const readingsBefore = JSON.stringify(readings);
    run(assignments, readings);
    run(assignments, [...readings].reverse());
    expect(JSON.stringify(assignments)).toBe(assignmentsBefore);
    expect(JSON.stringify(readings)).toBe(readingsBefore);
  });

  it('property check: for any consistent replacement the result is exactly (final - opening) + (closing - initial), 200 generated cases', () => {
    // small deterministic generator (LCG): same cases every run
    let state = 20261119;
    const rnd = (n: number): number => {
      state = (state * 1664525 + 1013904223) % 4294967296;
      return state % n;
    };
    for (let i = 0; i < 200; i++) {
      const day = (d: number): string => `2026-10-${String(d).padStart(2, '0')}`;
      const handover = 1 + rnd(31); // 1..31: includes the first and the last day of the period
      const oldStart = 100 + rnd(900);
      const oldSpend = rnd(400);
      const oldFinal = oldStart + oldSpend;
      const newInitial = rnd(50);
      const newSpend = rnd(300);
      const assignments = [
        assignment({ subMeterId: 1, effectiveFrom: '2026-01-01', effectiveTo: day(handover), finalReading: oldFinal }),
        assignment({ subMeterId: 2, effectiveFrom: day(handover), effectiveTo: null, initialReading: newInitial }),
      ];
      const readings: PeriodReadingFact[] = [];
      if (handover > 1) {
        readings.push(reading(1, day(1), oldStart));
        if (handover > 2) readings.push(reading(1, day(handover - 1), oldStart + Math.floor(oldSpend / 2)));
      }
      if (handover < 31) readings.push(reading(2, day(handover), newInitial + 1)); // on the last day the one reading below is both
      readings.push(reading(2, day(31), newInitial + newSpend + 1));
      const expected = (handover > 1 ? oldFinal - oldStart : 0) + (newSpend + 1);
      const result = run(assignments, readings);
      expect(result).toMatchObject({ kind: 'ok', consumption: expected });
    }
  });
});
