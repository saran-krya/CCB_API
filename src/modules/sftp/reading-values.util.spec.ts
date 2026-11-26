import { clampText, formatReadingValue, isValidIsoDate, MAX_READING_ABS, parseReadingNumber } from './reading-values.util';

// Why these exist: on 2026-11-16 an end-to-end run showed that ONE non-numeric cell ("abc") made MySQL reject the whole file
// under STRICT_TRANS_TABLES — no log row, the file retried every night. Each case below is a value that used to reach the
// database verbatim (or that Number() would have mis-read as a valid reading).
describe('parseReadingNumber', () => {
  it.each([
    ['1012.5', 1012.5],
    ['  0 ', 0],
    ['-5', -5],
    ['+7.25', 7.25],
    ['.5', 0.5],
    ['12.', 12],
    ['1e3', 1000],
    ['9999999999.9999', 9999999999.9999],
  ])('accepts %j as %d', (raw, expected) => {
    expect(parseReadingNumber(raw)).toEqual({ ok: true, value: expected });
  });

  it.each([
    ['abc'],
    ['N/A'],
    ['12,5'],
    ['1 000'],
    ['--5'],
    ['0x10'],
    ['Infinity'],
    ['NaN'],
    ['1.2.3'],
    ['5kWh'],
  ])('refuses %j as not numeric', (raw) => {
    expect(parseReadingNumber(raw)).toEqual({ ok: false, reason: 'not-numeric' });
  });

  it.each([[''], ['   '], [undefined], [null]])('reports %j as missing', (raw) => {
    expect(parseReadingNumber(raw as string | undefined)).toEqual({ ok: false, reason: 'missing' });
  });

  it('refuses a value that does not fit DECIMAL(14,4) instead of letting MySQL reject the file', () => {
    expect(parseReadingNumber(String(MAX_READING_ABS))).toEqual({ ok: false, reason: 'out-of-range' });
    expect(parseReadingNumber('-99999999999')).toEqual({ ok: false, reason: 'out-of-range' });
    expect(parseReadingNumber('1e30')).toEqual({ ok: false, reason: 'out-of-range' });
  });

  it('formats to the column scale', () => {
    expect(formatReadingValue(1012.5)).toBe('1012.5000');
    expect(formatReadingValue(-5)).toBe('-5.0000');
  });
});

describe('isValidIsoDate', () => {
  it.each(['2026-11-16', '2024-02-29', ' 2026-01-01 '])('accepts %j', (raw) => expect(isValidIsoDate(raw)).toBe(true));
  it.each(['', undefined, null, '2026-13-01', '2026-02-30', '2023-02-29', '9/28/2026', '2026-1-1', '26-01-01', 'Mon Sep 28 2026', '1800-01-01', '2026-11-16T00:00:00Z'])(
    'refuses %j',
    (raw) => expect(isValidIsoDate(raw as string | undefined)).toBe(false),
  );
});

describe('clampText', () => {
  it('cuts to the column length and tolerates null', () => {
    expect(clampText('abcdef', 3)).toBe('abc');
    expect(clampText('ab', 3)).toBe('ab');
    expect(clampText(null, 3)).toBe('');
    expect(clampText(undefined, 3)).toBe('');
  });
});
