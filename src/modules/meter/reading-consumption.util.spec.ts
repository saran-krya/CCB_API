import { computeReadingConsumption, historyRowsFor, readingNumber, ReadingPoint } from './reading-consumption.util';

// History is newest first, exactly as the Readings List loads it.
const history: ReadingPoint[] = [
  { id: 5, readingDate: '2026-11-05', readingValue: '150.0000' },
  { id: 4, readingDate: '2026-11-04', readingValue: '130.0000' },
  { id: 3, readingDate: '2026-11-03', readingValue: '120.0000' },
  { id: 2, readingDate: '2026-11-02', readingValue: '110.0000' },
  { id: 1, readingDate: '2026-11-01', readingValue: '100.0000' },
];
const row = (id: number) => history.find((p) => p.id === id)!;

describe('readingNumber', () => {
  it.each([[null], [undefined], [''], ['abc'], [Number.NaN]])('treats %p as "no value", not 0', (value) => {
    expect(readingNumber(value as never)).toBeNull();
  });
  it('reads a stored DECIMAL string and a real zero', () => {
    expect(readingNumber('150.0000')).toBe(150);
    expect(readingNumber('0.0000')).toBe(0);
    expect(readingNumber(0)).toBe(0);
  });
});

describe('historyRowsFor', () => {
  it('a single day loads the trailing window (30 differences + the reading)', () => {
    expect(historyRowsFor()).toBe(31);
    expect(historyRowsFor('2026-11-01', null)).toBe(31);
  });
  it('a range loads its own span plus the trailing window behind its first day', () => {
    expect(historyRowsFor('2026-11-01', '2026-11-30')).toBe(29 + 31);
  });
  it('is capped for a very wide range, and ignores one it cannot parse', () => {
    expect(historyRowsFor('2020-01-01', '2026-11-01')).toBe(400);
    expect(historyRowsFor('soon', 'later')).toBe(31);
    expect(historyRowsFor('2026-11-30', '2026-11-01')).toBe(31);
  });
});

describe('computeReadingConsumption', () => {
  it('the newest reading: opening is the day before, average runs over every difference', () => {
    const r = computeReadingConsumption(row(5), history);
    expect(r).toMatchObject({ openingReading: 130, closingReading: 150, consumption: 20 });
    expect(r.thirtyDayAvg).toBeCloseTo((20 + 10 + 10 + 10) / 4);
    expect(r.deviationPercent).toBeCloseTo(((20 - 12.5) / 12.5) * 100);
  });

  it('an EARLIER row of the same history gets its own opening, not the newest row\'s (billing-cycle range view)', () => {
    const r = computeReadingConsumption(row(3), history);
    expect(r).toMatchObject({ openingReading: 110, closingReading: 120, consumption: 10 });
    expect(r.thirtyDayAvg).toBeCloseTo(10); // 120-110 and 110-100 only
    expect(r.deviationPercent).toBeCloseTo(0);
  });

  it('the first reading ever has no opening, no consumption and no average', () => {
    expect(computeReadingConsumption(row(1), history)).toEqual({
      openingReading: null, closingReading: 100, consumption: null, thirtyDayAvg: null, deviationPercent: null,
    });
  });

  it('a reading with no value shows no closing and no consumption (it used to read as 0)', () => {
    const blank: ReadingPoint = { id: 6, readingDate: '2026-11-06', readingValue: null };
    expect(computeReadingConsumption(blank, history)).toEqual({
      openingReading: null, closingReading: null, consumption: null, thirtyDayAvg: null, deviationPercent: null,
    });
  });

  it('a value-less reading inside the history never becomes anybody\'s opening or skews the average', () => {
    const withBlank: ReadingPoint[] = [
      { id: 5, readingDate: '2026-11-05', readingValue: '150.0000' },
      { id: 4, readingDate: '2026-11-04', readingValue: null },
      { id: 3, readingDate: '2026-11-03', readingValue: '120.0000' },
    ];
    const r = computeReadingConsumption(withBlank[0], withBlank);
    expect(r).toMatchObject({ openingReading: 120, closingReading: 150, consumption: 30 });
    expect(r.thirtyDayAvg).toBeCloseTo(30);
  });

  it('a row that is not in the history window has no opening rather than somebody else\'s', () => {
    const older: ReadingPoint = { id: 99, readingDate: '2026-09-01', readingValue: '10.0000' };
    expect(computeReadingConsumption(older, history)).toMatchObject({ openingReading: null, consumption: null, thirtyDayAvg: null });
  });

  it('a negative consumption (meter went backwards) is reported as it is, for the anomaly checks to judge', () => {
    const backwards: ReadingPoint[] = [
      { id: 2, readingDate: '2026-11-02', readingValue: '90.0000' },
      { id: 1, readingDate: '2026-11-01', readingValue: '100.0000' },
    ];
    expect(computeReadingConsumption(backwards[0], backwards).consumption).toBe(-10);
  });

  it('caps the trailing average at 30 day-to-day differences', () => {
    const long: ReadingPoint[] = Array.from({ length: 40 }, (_, i) => ({ id: 40 - i, readingDate: `d${40 - i}`, readingValue: String((40 - i) * 10) }));
    // newest first: values 400, 390 ... 10 — every difference is 10; one outlier far back must not matter
    long[35] = { ...long[35], readingValue: '5000' };
    expect(computeReadingConsumption(long[0], long).thirtyDayAvg).toBeCloseTo(10);
  });
});
