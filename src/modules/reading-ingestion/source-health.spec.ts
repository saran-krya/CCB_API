import { PausedReason, RunStatus, ScheduleType, SourceHealth } from './reading-source.constants';
import { applyRunOutcome, backoffDelayMs, computeNextRun, evaluateHealth, HealthFields, isValidSchedule, retryAfterFailureMs, staleAfterMs } from './source-health';

const base = (over: Partial<HealthFields> = {}): HealthFields => ({
  enabled: true,
  paused: false,
  pausedReason: null,
  scheduleType: ScheduleType.INTERVAL,
  scheduleValue: '60',
  timezone: 'Asia/Dubai',
  retryPolicy: null,
  breakerThreshold: 3,
  expectation: null,
  healthStatus: SourceHealth.IDLE,
  lastAttemptAt: null,
  lastSuccessAt: null,
  lastFailureAt: null,
  lastError: null,
  lastMessageAt: null,
  consecutiveFailures: 0,
  nextRunAt: null,
  ...over,
});
const at = (iso: string) => new Date(iso);

describe('schedules', () => {
  it('computes the next run for interval and cron schedules, in the source zone, and none for manual / push / stream', () => {
    expect(computeNextRun(ScheduleType.INTERVAL, '15', 'Asia/Dubai', at('2026-11-19T10:00:00Z'))?.toISOString()).toBe('2026-11-19T10:15:00.000Z');
    // 00:30 in Dubai (UTC+4) is 20:30 UTC the day before
    expect(computeNextRun(ScheduleType.CRON, '30 0 * * *', 'Asia/Dubai', at('2026-11-19T10:00:00Z'))?.toISOString()).toBe('2026-11-19T20:30:00.000Z');
    for (const type of [ScheduleType.MANUAL, ScheduleType.PUSH, ScheduleType.STREAM]) expect(computeNextRun(type, null, 'Asia/Dubai', new Date())).toBeNull();
    expect(computeNextRun(ScheduleType.CRON, 'garbage', 'Asia/Dubai', new Date())).toBeNull();
  });
  it('validates a schedule when a source is saved', () => {
    expect(isValidSchedule(ScheduleType.INTERVAL, '30', 'Asia/Dubai')).toBe(true);
    expect(isValidSchedule(ScheduleType.INTERVAL, '0', 'Asia/Dubai')).toBe(false);
    expect(isValidSchedule(ScheduleType.INTERVAL, 'abc', 'Asia/Dubai')).toBe(false);
    expect(isValidSchedule(ScheduleType.CRON, '30 0 * * *', 'Asia/Dubai')).toBe(true);
    expect(isValidSchedule(ScheduleType.CRON, '30 0 * *', 'Asia/Dubai')).toBe(false);
    expect(isValidSchedule(ScheduleType.CRON, '99 0 * * *', 'Asia/Dubai')).toBe(false);
    expect(isValidSchedule(ScheduleType.MANUAL, null, 'Asia/Dubai')).toBe(true);
  });
});

describe('backoff', () => {
  const policy = { maxAttempts: 5, baseDelayMs: 1000, maxDelayMs: 8000 };
  it('grows exponentially, is jittered within [half, full] of the ceiling, and is capped', () => {
    expect(backoffDelayMs(1, policy, () => 1)).toBe(1000);
    expect(backoffDelayMs(1, policy, () => 0)).toBe(500);
    expect(backoffDelayMs(3, policy, () => 1)).toBe(4000);
    expect(backoffDelayMs(10, policy, () => 1)).toBe(8000);
    expect(backoffDelayMs(10, policy, () => 0)).toBe(4000);
  });
  it('spaces scheduler retries 1, 2, 4 … minutes up to an hour', () => {
    expect([1, 2, 3, 4].map(retryAfterFailureMs)).toEqual([60_000, 120_000, 240_000, 480_000]);
    expect(retryAfterFailureMs(20)).toBe(3_600_000);
  });
});

describe('health', () => {
  const now = at('2026-11-19T12:00:00Z');
  it('is idle before the first run, healthy after a success, degraded after a failure', () => {
    expect(evaluateHealth(base(), now)).toBe(SourceHealth.IDLE);
    expect(evaluateHealth(base({ lastAttemptAt: now, lastSuccessAt: now }), now)).toBe(SourceHealth.HEALTHY);
    expect(evaluateHealth(base({ lastAttemptAt: now, lastSuccessAt: now, consecutiveFailures: 1 }), now)).toBe(SourceHealth.DEGRADED);
  });
  it('reflects a disabled / paused / broken-open source', () => {
    expect(evaluateHealth(base({ enabled: false }), now)).toBe(SourceHealth.DISABLED);
    expect(evaluateHealth(base({ paused: true, pausedReason: PausedReason.MANUAL }), now)).toBe(SourceHealth.PAUSED);
    expect(evaluateHealth(base({ paused: true, pausedReason: PausedReason.AUTH_FAILURE }), now)).toBe(SourceHealth.NEEDS_ATTENTION);
    expect(evaluateHealth(base({ paused: true, pausedReason: PausedReason.CIRCUIT_BREAKER }), now)).toBe(SourceHealth.DOWN);
  });
  it('calls a source stale when the delivery cadence says a success is overdue', () => {
    const hourly = base({ scheduleValue: '60', lastAttemptAt: now, lastSuccessAt: at('2026-11-19T07:00:00Z') });
    expect(staleAfterMs(hourly, now)).toBe(3 * 3_600_000);
    expect(evaluateHealth(hourly, now)).toBe(SourceHealth.STALE); // 5 h without a success, limit 3 h
    const daily = base({ scheduleType: ScheduleType.CRON, scheduleValue: '30 0 * * *', lastAttemptAt: now, lastSuccessAt: at('2026-11-18T20:30:00Z') });
    expect(evaluateHealth(daily, now)).toBe(SourceHealth.HEALTHY);
    expect(evaluateHealth({ ...daily, lastSuccessAt: at('2026-11-16T20:30:00Z') }, now)).toBe(SourceHealth.STALE);
    expect(staleAfterMs(base({ scheduleType: ScheduleType.PUSH }), now)).toBeNull();
    expect(staleAfterMs(base({ scheduleType: ScheduleType.PUSH, expectation: { staleAfterHours: 6 } }), now)).toBe(6 * 3_600_000);
  });
});

describe('run outcomes (retry, circuit breaker, authentication failures)', () => {
  const finished = at('2026-11-19T12:00:00Z');
  it('a success clears the failure streak and schedules the next run', () => {
    const s = applyRunOutcome(base({ consecutiveFailures: 2, lastError: 'x' }), { status: RunStatus.SUCCEEDED, finishedAt: finished });
    expect(s).toMatchObject({ consecutiveFailures: 0, lastError: null, healthStatus: SourceHealth.HEALTHY });
    expect(s.nextRunAt?.toISOString()).toBe('2026-11-19T13:00:00.000Z');
    expect(applyRunOutcome(base(), { status: RunStatus.PARTIALLY_FAILED, finishedAt: finished }).consecutiveFailures).toBe(0);
  });
  it('a failure retries soon (backing off), never later than the normal schedule', () => {
    const first = applyRunOutcome(base(), { status: RunStatus.UNREACHABLE, error: 'connect ECONNREFUSED', finishedAt: finished });
    expect(first).toMatchObject({ consecutiveFailures: 1, paused: false, healthStatus: SourceHealth.DEGRADED, lastError: 'connect ECONNREFUSED' });
    expect(first.nextRunAt?.toISOString()).toBe('2026-11-19T12:01:00.000Z');
    const second = applyRunOutcome(first, { status: RunStatus.FAILED, finishedAt: finished });
    expect(second.nextRunAt?.toISOString()).toBe('2026-11-19T12:02:00.000Z');
    const frequent = applyRunOutcome(base({ scheduleValue: '1' }), { status: RunStatus.FAILED, finishedAt: finished });
    expect(frequent.nextRunAt?.toISOString()).toBe('2026-11-19T12:01:00.000Z');
  });
  it('opens the circuit after the threshold and stops polling', () => {
    let s = base({ breakerThreshold: 3 });
    for (let i = 0; i < 3; i++) s = applyRunOutcome(s, { status: RunStatus.FAILED, finishedAt: finished });
    expect(s).toMatchObject({ paused: true, pausedReason: PausedReason.CIRCUIT_BREAKER, nextRunAt: null, healthStatus: SourceHealth.DOWN });
  });
  it('an authentication failure pauses the source IMMEDIATELY and is never retried automatically', () => {
    const s = applyRunOutcome(base(), { status: RunStatus.AUTH_FAILED, error: 'All configured authentication methods failed', finishedAt: finished });
    expect(s).toMatchObject({ paused: true, pausedReason: PausedReason.AUTH_FAILURE, nextRunAt: null, consecutiveFailures: 1, healthStatus: SourceHealth.NEEDS_ATTENTION });
  });
  it('a run that found the source busy changes nothing', () => {
    const s = base({ consecutiveFailures: 1 });
    expect(applyRunOutcome(s, { status: RunStatus.BUSY, finishedAt: finished })).toMatchObject({ consecutiveFailures: 1, lastAttemptAt: null });
  });
});
