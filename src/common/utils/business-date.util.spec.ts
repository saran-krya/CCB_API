import { addDaysIso, daysBetweenIso, isValidIsoDate, todayInBusinessZone } from './business-date.util';

describe('business date helpers', () => {
  it('"today" is the Dubai date: 21:00 UTC is already tomorrow there, 19:59 UTC is not', () => {
    expect(todayInBusinessZone(new Date('2026-11-17T19:59:00Z'))).toBe('2026-11-17');
    expect(todayInBusinessZone(new Date('2026-11-17T20:00:00Z'))).toBe('2026-11-18');
    expect(todayInBusinessZone(new Date('2026-12-31T21:30:00Z'))).toBe('2027-01-01');
  });

  it('accepts only real calendar dates written YYYY-MM-DD', () => {
    expect(isValidIsoDate('2026-02-28')).toBe(true);
    expect(isValidIsoDate('2028-02-29')).toBe(true);
    expect(isValidIsoDate('2026-02-29')).toBe(false);
    expect(isValidIsoDate('2026-13-01')).toBe(false);
    expect(isValidIsoDate('9/28/2026')).toBe(false);
    expect(isValidIsoDate('1899-12-31')).toBe(false);
    expect(isValidIsoDate(null)).toBe(false);
    expect(isValidIsoDate('')).toBe(false);
  });

  it('adds and counts days by calendar, across month and year ends', () => {
    expect(addDaysIso('2026-11-30', 1)).toBe('2026-12-01');
    expect(addDaysIso('2026-01-01', -1)).toBe('2025-12-31');
    expect(addDaysIso('2028-02-28', 1)).toBe('2028-02-29');
    expect(daysBetweenIso('2026-11-01', '2026-11-30')).toBe(29);
    expect(daysBetweenIso('2026-11-30', '2026-11-01')).toBe(-29);
    expect(daysBetweenIso('2026-11-01', '2026-11-01')).toBe(0);
  });
});
