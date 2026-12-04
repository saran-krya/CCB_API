import { ReadingAnomalyCode } from './entities/meter-reading.entity';
import {
  applyMeterEvents,
  DEFAULT_READING_CHECK_SETTINGS,
  evaluateReadingChecks,
  FINDING_WEIGHTS,
  HistoricReading,
  ReadingCheckInput,
  unitsConsistent,
  VerifiedMeterEvent,
} from './reading-checks';

/** `n` days of a meter that gains `perDay` a day, newest first, the newest dated `last`. */
function steady(last: string, n: number, perDay: number, newestValue: number): HistoricReading[] {
  return Array.from({ length: n }, (_, i) => {
    const d = new Date(`${last}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - i);
    return { date: d.toISOString().slice(0, 10), value: newestValue - i * perDay };
  });
}

const base = (over: Partial<ReadingCheckInput> = {}): ReadingCheckInput => ({
  meterCode: 'SMT-9',
  readingDate: '2026-11-11',
  value: 410,
  known: true,
  mapped: true,
  history: steady('2026-11-10', 20, 10, 400),
  commissioning: null,
  today: '2026-11-29',
  settings: DEFAULT_READING_CHECK_SETTINGS,
  ...over,
});

const codes = (input: ReadingCheckInput) => evaluateReadingChecks(input).map((f) => f.code);

describe('evaluateReadingChecks — every finding of a reading, worst first', () => {
  it('a normal reading has none', () => {
    expect(evaluateReadingChecks(base())).toEqual([]);
  });

  it('reports ALL the findings, not just the first: a jump on a reading in the wrong unit is excessive, a spike and a unit mismatch — the heaviest first', () => {
    const findings = evaluateReadingChecks(base({ value: 480, meterUnitOfMeasure: 'm3', readingUnit: 'kWh' }));
    expect(findings.map((f) => f.code)).toEqual([ReadingAnomalyCode.EXCESSIVE_CONSUMPTION, ReadingAnomalyCode.CONSUMPTION_SPIKE, ReadingAnomalyCode.UNIT_MISMATCH]);
    expect(findings[0].points).toBeGreaterThan(findings[1].points);
    expect(findings[1].points).toBeGreaterThan(findings[2].points);
    expect(findings.every((f) => f.points === FINDING_WEIGHTS[f.code].points && f.blocking === FINDING_WEIGHTS[f.code].blocking)).toBe(true);
  });

  it('a counter that went backwards is the only value finding (nothing else about the value is worth judging)', () => {
    expect(codes(base({ value: 100 }))).toEqual([ReadingAnomalyCode.READING_DECREASED]);
  });

  it('flags an excessive day against the largest recent day, and a day above the configured hard limit even without history', () => {
    expect(codes(base({ value: 700 }))).toEqual(expect.arrayContaining([ReadingAnomalyCode.EXCESSIVE_CONSUMPTION, ReadingAnomalyCode.CONSUMPTION_SPIKE]));
    const noHistory = base({ history: [], commissioning: { date: '2026-11-10', value: 400 }, value: 470, settings: { ...DEFAULT_READING_CHECK_SETTINGS, hardMaxDailyKwh: 50 } });
    expect(codes(noHistory)).toEqual([ReadingAnomalyCode.EXCESSIVE_CONSUMPTION]);
    expect(codes({ ...noHistory, settings: { ...DEFAULT_READING_CHECK_SETTINGS, hardMaxDailyKwh: 0 } })).toEqual([]);
  });

  it('flags a stuck meter only when it used to consume', () => {
    const stuck = steady('2026-11-10', 5, 0, 400);
    expect(codes(base({ history: [...stuck, ...steady('2026-11-05', 5, 10, 350)], value: 400 }))).toContain(ReadingAnomalyCode.STUCK_METER);
    expect(codes(base({ history: steady('2026-11-10', 6, 0, 400), value: 400 }))).not.toContain(ReadingAnomalyCode.STUCK_METER); // never consumed: not stuck
  });

  describe('where the reading cannot be placed', () => {
    it('an unknown meter, a meter with no unit that day and a future date each stand alone', () => {
      expect(codes(base({ known: false, mapped: false }))).toEqual([ReadingAnomalyCode.UNMAPPED_METER]);
      expect(codes(base({ mapped: false }))).toEqual([ReadingAnomalyCode.UNMAPPED_METER]);
      expect(codes(base({ readingDate: '2026-12-15' }))).toEqual([ReadingAnomalyCode.FUTURE_DATE]);
    });

    it('a device that was replaced and keeps reporting is a REPLACED_DEVICE finding naming the replacement day — never the new meter\'s reading', () => {
      const [f] = evaluateReadingChecks(base({ mapped: false, replacedOn: '2026-11-05' }));
      expect(f.code).toBe(ReadingAnomalyCode.REPLACED_DEVICE);
      expect(f.blocking).toBe(true);
      expect(f.message).toContain('2026-11-05');
      expect(f.details).toEqual({ replacedOn: '2026-11-05' });
    });
  });

  describe('a reading inside an issued bill\'s period', () => {
    const billed = { billReference: 'INV-7', periodStart: '2026-10-01', periodEnd: '2026-10-31' };

    it('is held for a person (it can never change that bill), carries the bill, and outranks the other findings', () => {
      const findings = evaluateReadingChecks(base({ billed, meterUnitOfMeasure: 'm3', readingUnit: 'kWh' }));
      expect(findings[0]).toMatchObject({ code: ReadingAnomalyCode.BILLED_PERIOD, blocking: true, details: { billReference: 'INV-7' } });
      expect(findings.map((f) => f.code)).toContain(ReadingAnomalyCode.UNIT_MISMATCH);
    });
  });

  it('a source set up for other properties reports the meter as out of scope — blocking: it is held for a person and never auto-approved, whatever the risk limit', () => {
    const [f] = evaluateReadingChecks(base({ outOfScope: 'Meter SMT-9 is outside the properties this source is set up for' }));
    expect(f).toMatchObject({ code: ReadingAnomalyCode.OUT_OF_SCOPE_METER, blocking: true });
  });

  describe('verified register events (a reset / roll-over / baseline correction)', () => {
    const reset: VerifiedMeterEvent = { id: 4, eventType: 'reset', eventDate: '2026-11-10', readingBefore: 900, baselineAfter: 5 };
    const old = steady('2026-11-09', 12, 10, 900); // the old register, up to 900

    it('without the event a register that restarts is a counter that went backwards', () => {
      expect(codes(base({ history: old, readingDate: '2026-11-10', value: 7 }))).toEqual([ReadingAnomalyCode.READING_DECREASED]);
    });

    it('with it the first reading after is compared with where the register restarted, not with the old register', () => {
      expect(codes(base({ history: old, readingDate: '2026-11-10', value: 7, events: [reset] }))).toEqual([]);
    });

    it('but a reading BELOW the restart value is still wrong, and says the register restarted', () => {
      const [f] = evaluateReadingChecks(base({ history: old, readingDate: '2026-11-10', value: 2, events: [reset] }));
      expect(f.code).toBe(ReadingAnomalyCode.READING_DECREASED);
      expect(f.message).toContain('restarted at 5');
      expect(f.details).toMatchObject({ eventId: 4 });
    });
  });
});

describe('applyMeterEvents', () => {
  const history = steady('2026-11-12', 6, 10, 160);

  it('without events the history stands and the previous reading is the newest accepted one (else the commissioning reading)', () => {
    expect(applyMeterEvents(history, null, undefined)).toEqual({ history, previous: history[0], event: null });
    expect(applyMeterEvents([], { date: '2026-11-01', value: 3 }, [])).toEqual({ history: [], previous: { date: '2026-11-01', value: 3 }, event: null });
  });

  it('drops everything dated before the newest event and makes the restart value the previous reading when nothing came after it', () => {
    const early: VerifiedMeterEvent = { id: 1, eventType: 'reset', eventDate: '2026-11-08', readingBefore: 140, baselineAfter: 0 };
    const later: VerifiedMeterEvent = { id: 2, eventType: 'baseline_correction', eventDate: '2026-11-13', readingBefore: null, baselineAfter: 500 };
    const result = applyMeterEvents(history, null, [early, later]);
    expect(result.event?.id).toBe(2);
    expect(result.history).toEqual([]);
    expect(result.previous).toEqual({ date: '2026-11-13', value: 500 });
    expect(applyMeterEvents(history, null, [early]).history.every((h) => h.date >= '2026-11-08')).toBe(true);
  });
});

describe('unitsConsistent', () => {
  it.each([
    ['kWh', 'KWH', true],
    ['kw.h', 'kWh', true],
    ['m³', 'm3', true],
    ['MWh', 'kWh', true], // a register in MWh behind a source that converts to kWh
    ['m3', 'kWh', false],
    ['kWh', 'm3', false],
    [null, 'kWh', true],
    ['kWh', undefined, true],
    ['', '', true],
  ])('meter %s / reading %s → %s', (meter, reading, expected) => {
    expect(unitsConsistent(meter as string | null, reading as string | undefined)).toBe(expected);
  });
});
