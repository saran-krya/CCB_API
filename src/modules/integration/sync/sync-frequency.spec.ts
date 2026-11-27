import { computeNextScheduledSync } from './sync-orchestrator.service';
import { isValidSyncFrequency, SYNC_FREQUENCY_KEYWORDS } from './sync-frequency';

/** What a source may store as `syncFrequency`. The validator is the gate in front of the scheduler's own `computeNextScheduledSync`, so these specs pin the two together. */
describe('isValidSyncFrequency', () => {
  const NOW = new Date('2026-11-27T10:00:00Z');

  const ACCEPTED = [
    '', // no schedule (a source saved before the schedule existed)
    'manual',
    'webhook',
    'every_15_minutes',
    'hourly',
    'daily',
    '0 2 * * *', // daily at 02:00
    '*/15 * * * *',
    '0 6 * * 1-5', // weekdays 06:00
    '0 0 1 * *',
    '30 3 * * sun',
    '30 3 * * SUN',
    '0 9-17 * * mon-fri',
    '0 0 1 jan,jul *',
    '0 0 29 2 *', // 29 February: a leap year always comes within 8 years
    '0 0 * * 7', // 7 is Sunday
    '1/5 * * * *',
    '*/30 * * * * *', // 6 fields: leading seconds
    '@daily',
    '@hourly',
    '  0 2 * * *  ', // CronTime trims
    '0 0 31 2 1', // day-of-month AND day-of-week given: either may match, so a Monday works
  ];

  const REFUSED = [
    'Hourly', // a keyword is exact: the scheduler would read this as a cron expression and find none
    ' hourly',
    'hourly ',
    'DAILY',
    'every hour',
    'every 15 minutes',
    'cron',
    '* * * *', // 4 fields
    '* * * * * * *', // 7 fields
    '60 * * * *',
    '0 24 * * *',
    '0 0 0 * *', // day of month starts at 1
    '0 0 32 * *',
    '0 0 * 13 *',
    '0 0 * * 8',
    '*/0 * * * *',
    '5-1 * * * *',
    '1,,2 * * * *',
    'a * * * *',
    '-1 * * * *',
    '1-* * * * *',
    '0 0 31 2 *', // parses, but 31 February never comes
    '0 0 30 2 *',
    '0 0 31 4 *',
  ];

  it.each(ACCEPTED)('accepts %j', (value) => {
    expect(isValidSyncFrequency(value)).toBe(true);
  });

  it.each(REFUSED)('refuses %j', (value) => {
    expect(isValidSyncFrequency(value)).toBe(false);
  });

  it('refuses a value that is not text', () => {
    for (const value of [undefined, null, 5, true, {}, ['hourly']]) expect(isValidSyncFrequency(value)).toBe(false);
  });

  it('lists exactly the five words the scheduler recognises', () => {
    expect([...SYNC_FREQUENCY_KEYWORDS].sort()).toEqual(['daily', 'every_15_minutes', 'hourly', 'manual', 'webhook']);
  });

  it('agrees with the scheduler for every value: valid means "no schedule on purpose" or "a next run can be computed" — never "stored, then silently never runs"', () => {
    const noScheduleOnPurpose = (value: string) => value === '' || (SYNC_FREQUENCY_KEYWORDS as readonly string[]).includes(value);
    for (const value of [...ACCEPTED, ...REFUSED]) {
      const scheduled = computeNextScheduledSync(value, NOW) !== null;
      expect({ value, valid: isValidSyncFrequency(value) }).toEqual({ value, valid: noScheduleOnPurpose(value) || scheduled });
    }
  });

  it('a keyword other than manual / webhook always yields a schedule, and manual / webhook / empty never do (the scheduler is unchanged)', () => {
    for (const value of ['every_15_minutes', 'hourly', 'daily']) expect(computeNextScheduledSync(value, NOW)).toBeInstanceOf(Date);
    for (const value of ['manual', 'webhook', '']) expect(computeNextScheduledSync(value, NOW)).toBeNull();
  });
});
