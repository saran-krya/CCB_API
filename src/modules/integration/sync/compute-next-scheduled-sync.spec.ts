import { computeNextScheduledSync } from './sync-orchestrator.service';

// An old, fixed anchor keeps every assertion in this file deterministic regardless of when the suite
// actually runs -- including the raw-cron branch, which (after the from-anchoring fix below) genuinely
// computes its result from `from`, not from the real wall clock.
const from = new Date('2020-01-01T00:00:00.000Z');

describe('computeNextScheduledSync', () => {
  it('returns null for syncFrequency "manual"', () => {
    expect(computeNextScheduledSync('manual', from)).toBeNull();
  });

  it('returns null for syncFrequency "webhook"', () => {
    expect(computeNextScheduledSync('webhook', from)).toBeNull();
  });

  it('returns null for a null syncFrequency', () => {
    expect(computeNextScheduledSync(null, from)).toBeNull();
  });

  it('returns null for an undefined syncFrequency', () => {
    expect(computeNextScheduledSync(undefined, from)).toBeNull();
  });

  it('"every_15_minutes" returns a Date exactly 15 minutes (900000 ms) after "from"', () => {
    const result = computeNextScheduledSync('every_15_minutes', from);

    expect(result).toBeInstanceOf(Date);
    expect(result!.getTime() - from.getTime()).toBe(15 * 60 * 1000);
  });

  it('"hourly" returns a Date exactly 1 hour after "from"', () => {
    const result = computeNextScheduledSync('hourly', from);

    expect(result).toBeInstanceOf(Date);
    expect(result!.getTime() - from.getTime()).toBe(60 * 60 * 1000);
  });

  it('"daily" returns a Date exactly 24 hours after "from"', () => {
    const result = computeNextScheduledSync('daily', from);

    expect(result).toBeInstanceOf(Date);
    expect(result!.getTime() - from.getTime()).toBe(24 * 60 * 60 * 1000);
  });

  it('a valid raw 5-field cron expression returns a real Date instance strictly after "from"', () => {
    const result = computeNextScheduledSync('0 */2 * * *', from);

    expect(result).toBeInstanceOf(Date);
    expect(result!.getTime()).toBeGreaterThan(from.getTime());
  });

  it('a raw cron expression anchors its result to the given "from", not to the real current time', () => {
    // The regression this guards: `CronJob(...).nextDate()` silently ignores its caller's `from` entirely,
    // always computing the next occurrence from the real wall clock. Two far-apart anchors must each win
    // their own, independent result -- if that bug were back, both calls below would collapse to the same
    // real-"now"-based answer regardless of which anchor was passed.
    const anchor1 = new Date('2020-01-01T00:00:00.000Z');
    const anchor2 = new Date('2030-06-15T00:00:00.000Z');

    const result1 = computeNextScheduledSync('0 */2 * * *', anchor1);
    const result2 = computeNextScheduledSync('0 */2 * * *', anchor2);

    expect(result1).toBeInstanceOf(Date);
    expect(result2).toBeInstanceOf(Date);
    expect(result1!.getTime()).not.toBe(result2!.getTime());
    // Each result is its OWN anchor's next 2-hourly occurrence: strictly after it, and no more than one
    // full period (2 hours) later.
    expect(result1!.getTime()).toBeGreaterThan(anchor1.getTime());
    expect(result1!.getTime() - anchor1.getTime()).toBeLessThanOrEqual(2 * 60 * 60 * 1000);
    expect(result2!.getTime()).toBeGreaterThan(anchor2.getTime());
    expect(result2!.getTime() - anchor2.getTime()).toBeLessThanOrEqual(2 * 60 * 60 * 1000);
  });

  it('returns null rather than throwing for a value that is not a valid cron expression', () => {
    expect(() => computeNextScheduledSync('this is not a cron expression', from)).not.toThrow();
    expect(computeNextScheduledSync('this is not a cron expression', from)).toBeNull();
  });
});
