import { ReadingAnomalyCode } from './entities/meter-reading.entity';
import { DEFAULT_READING_CHECK_SETTINGS, evaluateReading, HistoricReading, readSetting, ReadingCheckInput } from './reading-checks';
import { AnomalySeverity } from './validation.service';

// Ten days of a healthy meter: +10 a day, newest first (so 2026-11-10 = 200, 2026-11-09 = 190 ... 2026-11-01 = 110).
const healthy: HistoricReading[] = Array.from({ length: 10 }, (_, i) => ({ date: `2026-11-${String(10 - i).padStart(2, '0')}`, value: 200 - i * 10 }));

const base = (over: Partial<ReadingCheckInput> = {}): ReadingCheckInput => ({
  meterCode: 'SMT-1',
  readingDate: '2026-11-11',
  value: 210,
  known: true,
  mapped: true,
  history: healthy,
  commissioning: null,
  today: '2026-11-18',
  settings: DEFAULT_READING_CHECK_SETTINGS,
  ...over,
});

describe('evaluateReading', () => {
  it('lets a normal reading through (the default case: nothing is flagged)', () => {
    expect(evaluateReading(base())).toBeNull();
    expect(evaluateReading(base({ value: 215 }))).toBeNull(); // a little more than usual is not a spike
  });

  describe('meter not registered / not mapped on the date', () => {
    it('flags a meter id CCB does not know', () => {
      const f = evaluateReading(base({ known: false, mapped: false, history: [] }));
      expect(f).toMatchObject({ code: ReadingAnomalyCode.UNMAPPED_METER, severity: AnomalySeverity.HIGH });
      expect(f?.message).toBe('Meter SMT-1 is not registered in CCB, so this reading cannot be linked to a unit');
    });

    it('flags a registered meter that measured no unit on the reading date, naming the date', () => {
      const f = evaluateReading(base({ mapped: false }));
      expect(f?.code).toBe(ReadingAnomalyCode.UNMAPPED_METER);
      expect(f?.message).toBe('Meter SMT-1 was not mapped to a unit on 2026-11-11, so this reading cannot be linked to a unit');
    });
  });

  describe('future date', () => {
    it('flags a date after today and accepts today itself', () => {
      const f = evaluateReading(base({ readingDate: '2026-11-19' }));
      expect(f).toMatchObject({ code: ReadingAnomalyCode.FUTURE_DATE, severity: AnomalySeverity.MEDIUM });
      expect(evaluateReading(base({ readingDate: '2026-11-18', history: [], value: 5 }))).toBeNull();
    });
  });

  describe('reading lower than the previous accepted one', () => {
    it('flags a decrease, naming both values and the date of the previous one', () => {
      const f = evaluateReading(base({ value: 150 }));
      expect(f).toMatchObject({ code: ReadingAnomalyCode.READING_DECREASED, severity: AnomalySeverity.HIGH });
      expect(f?.message).toBe('Reading 150 is lower than the previous reading 200 (2026-11-10) — the meter counter went backwards');
    });

    it('an equal reading is not a decrease (zero consumption is allowed)', () => {
      expect(evaluateReading(base({ value: 200, history: healthy.slice(0, 2) }))).toBeNull();
    });

    it('without history the commissioning reading is the floor; without either there is nothing to compare', () => {
      expect(evaluateReading(base({ history: [], commissioning: { date: '2026-11-01', value: 100 }, value: 90 }))?.code).toBe(ReadingAnomalyCode.READING_DECREASED);
      expect(evaluateReading(base({ history: [], commissioning: { date: '2026-11-01', value: 100 }, value: 100 }))).toBeNull();
      expect(evaluateReading(base({ history: [], commissioning: null, value: 5 }))).toBeNull();
    });

    it('a brand-new replacement meter has no history, so a low first reading is fine', () => {
      expect(evaluateReading(base({ history: [], commissioning: null, value: 3 }))).toBeNull();
    });
  });

  describe('abnormal spike', () => {
    it('flags a day above 3x the recent average, with the numbers in the message', () => {
      const f = evaluateReading(base({ value: 260 })); // +60 on a +10/day meter
      expect(f).toMatchObject({ code: ReadingAnomalyCode.CONSUMPTION_SPIKE, severity: AnomalySeverity.MEDIUM });
      expect(f?.message).toBe("Consumption of 60 over 1 day(s) is 6× the meter's recent average of 10 per day");
    });

    it('compares per day: three days of normal use in one reading is not a spike', () => {
      expect(evaluateReading(base({ readingDate: '2026-11-13', value: 230 }))).toBeNull(); // +30 over 3 days
      expect(evaluateReading(base({ readingDate: '2026-11-13', value: 300 }))?.code).toBe(ReadingAnomalyCode.CONSUMPTION_SPIKE); // +100 over 3 days
    });

    it('the multiplier is a setting', () => {
      expect(evaluateReading(base({ value: 225 }))).toBeNull(); // +25 on a +10/day meter: 2.5x, under the default 3x
      expect(evaluateReading(base({ value: 225, settings: { ...DEFAULT_READING_CHECK_SETTINGS, spikeMultiplier: 2 } }))?.code).toBe(ReadingAnomalyCode.CONSUMPTION_SPIKE);
    });

    it('needs enough history: a young meter has no "normal" yet', () => {
      const young = healthy.slice(0, 5); // spans 4 days < 7
      expect(evaluateReading(base({ history: young, value: 600 }))).toBeNull();
      expect(evaluateReading(base({ history: healthy.slice(0, 1), value: 600 }))).toBeNull(); // one reading
    });

    it('a meter that never consumed has no average to exceed', () => {
      const flat = healthy.map((h) => ({ ...h, value: 100 }));
      expect(evaluateReading(base({ history: flat, value: 150 }))).toBeNull();
    });
  });

  describe('stuck meter', () => {
    it('flags the third identical reading in a row from a meter that used to consume', () => {
      const f = evaluateReading(base({ value: 200, history: [{ date: '2026-11-10', value: 200 }, { date: '2026-11-09', value: 200 }, ...healthy.slice(2)] }));
      expect(f).toMatchObject({ code: ReadingAnomalyCode.STUCK_METER, severity: AnomalySeverity.MEDIUM });
      expect(f?.message).toBe('Reading 200 is unchanged for 3 readings in a row (since 2026-11-09) from a meter that was consuming');
    });

    it('two identical readings are not yet stuck', () => {
      expect(evaluateReading(base({ value: 200, history: [{ date: '2026-11-10', value: 200 }, ...healthy.slice(2)] }))).toBeNull();
    });

    it('a meter that has NEVER consumed (a vacant unit) is not stuck', () => {
      const flat = healthy.map((h) => ({ ...h, value: 100 }));
      expect(evaluateReading(base({ value: 100, history: flat }))).toBeNull();
    });

    it('the number of readings is a setting', () => {
      const history: HistoricReading[] = [{ date: '2026-11-10', value: 200 }, ...healthy.slice(2)];
      expect(evaluateReading(base({ value: 200, history, settings: { ...DEFAULT_READING_CHECK_SETTINGS, stuckReadings: 2 } }))?.code).toBe(ReadingAnomalyCode.STUCK_METER);
    });
  });

  it('a reading with no usable value is left to the row-level validation (nothing to compare)', () => {
    expect(evaluateReading(base({ value: null }))).toBeNull();
  });

  it('the first check that fires wins: not mapped beats a decrease', () => {
    expect(evaluateReading(base({ mapped: false, value: 1 }))?.code).toBe(ReadingAnomalyCode.UNMAPPED_METER);
    expect(evaluateReading(base({ readingDate: '2026-11-19', value: 1 }))?.code).toBe(ReadingAnomalyCode.FUTURE_DATE);
  });
});

describe('readSetting', () => {
  it('uses the administrator\'s value inside the bounds and the default for anything else', () => {
    expect(readSetting('4', 3, 2, 30)).toBe(4);
    expect(readSetting('2.5', 3, 1.5, 20)).toBe(2.5);
    expect(readSetting(null, 3, 2, 30)).toBe(3);
    expect(readSetting('', 3, 2, 30)).toBe(3);
    expect(readSetting('abc', 3, 2, 30)).toBe(3);
    expect(readSetting('1', 3, 2, 30)).toBe(3); // below the minimum
    expect(readSetting('99', 3, 2, 30)).toBe(3); // above the maximum
  });
});
