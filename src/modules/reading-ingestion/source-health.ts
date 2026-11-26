import { CronTime } from 'cron';
import { DEFAULT_RETRY_POLICY, PausedReason, RetryPolicy, RunStatus, ScheduleType, SourceHealth } from './reading-source.constants';

/** The fields of a source the health / scheduling rules read and write — kept structural so the rules stay pure and testable. */
export interface HealthFields {
  enabled: boolean;
  paused: boolean;
  pausedReason: PausedReason | null;
  scheduleType: ScheduleType;
  scheduleValue: string | null;
  timezone: string;
  retryPolicy: RetryPolicy | null;
  breakerThreshold: number;
  expectation: { staleAfterHours?: number } | null;
  healthStatus: SourceHealth;
  lastAttemptAt: Date | null;
  lastSuccessAt: Date | null;
  lastFailureAt: Date | null;
  lastError: string | null;
  lastMessageAt: Date | null;
  consecutiveFailures: number;
  nextRunAt: Date | null;
}

export interface RunOutcome {
  status: RunStatus;
  error?: string | null;
  finishedAt: Date;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Between runs, a failed source is tried again after a growing pause: 1, 2, 4 … minutes, never more than an hour. */
const RETRY_BASE_MS = MINUTE;
const RETRY_CAP_MS = HOUR;

/** The next scheduled start after `from`, or null for a source that is never polled (manual / push / stream). */
export function computeNextRun(scheduleType: ScheduleType, scheduleValue: string | null, timezone: string, from: Date): Date | null {
  if (scheduleType === ScheduleType.INTERVAL) {
    const minutes = Number(scheduleValue);
    return Number.isFinite(minutes) && minutes >= 1 ? new Date(from.getTime() + minutes * MINUTE) : null;
  }
  if (scheduleType === ScheduleType.CRON && scheduleValue) {
    try {
      // the zone must be passed to getNextDateFrom as well: without it the cron package evaluates the expression in the MACHINE's zone
      return new CronTime(scheduleValue, timezone).getNextDateFrom(from, timezone).toJSDate();
    } catch {
      return null;
    }
  }
  return null;
}

/** True when the schedule is valid for its type (checked when a source is saved). */
export function isValidSchedule(scheduleType: ScheduleType, scheduleValue: string | null, timezone: string): boolean {
  if (scheduleType === ScheduleType.MANUAL || scheduleType === ScheduleType.PUSH || scheduleType === ScheduleType.STREAM) return true;
  if (scheduleType === ScheduleType.INTERVAL) {
    const minutes = Number(scheduleValue);
    return Number.isInteger(minutes) && minutes >= 1 && minutes <= 10_080;
  }
  if (!scheduleValue || scheduleValue.trim().split(/\s+/).length !== 5) return false;
  try {
    new CronTime(scheduleValue, timezone);
    return true;
  } catch {
    return false;
  }
}

/** Exponential backoff with full jitter for retries INSIDE one run (attempt 1 = the delay after the first failure). `random` is injectable for tests. */
export function backoffDelayMs(attempt: number, policy: RetryPolicy = DEFAULT_RETRY_POLICY, random: () => number = Math.random): number {
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(ceiling / 2 + (random() * ceiling) / 2);
}

/** The pause before a FAILED source is tried again by the scheduler (not later than its normal schedule would start it). */
export function retryAfterFailureMs(consecutiveFailures: number): number {
  return Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** Math.max(0, consecutiveFailures - 1));
}

/** How long without a success before the source is called stale; null = no such rule applies to it. */
export function staleAfterMs(source: Pick<HealthFields, 'scheduleType' | 'scheduleValue' | 'timezone' | 'expectation'>, now: Date): number | null {
  if (source.expectation?.staleAfterHours) return source.expectation.staleAfterHours * HOUR;
  if (source.scheduleType === ScheduleType.INTERVAL) {
    const minutes = Number(source.scheduleValue);
    return Number.isFinite(minutes) ? Math.max(HOUR, minutes * 3 * MINUTE) : null;
  }
  if (source.scheduleType === ScheduleType.CRON && source.scheduleValue) {
    const first = computeNextRun(ScheduleType.CRON, source.scheduleValue, source.timezone, now);
    const second = first ? computeNextRun(ScheduleType.CRON, source.scheduleValue, source.timezone, first) : null;
    return first && second ? Math.round((second.getTime() - first.getTime()) * 1.5) + HOUR : null;
  }
  return null;
}

/** The health a source shows right now, from what is recorded on it. */
export function evaluateHealth(source: HealthFields, now: Date): SourceHealth {
  if (!source.enabled) return SourceHealth.DISABLED;
  if (source.paused) {
    if (source.pausedReason === PausedReason.AUTH_FAILURE) return SourceHealth.NEEDS_ATTENTION;
    if (source.pausedReason === PausedReason.CIRCUIT_BREAKER) return SourceHealth.DOWN;
    return SourceHealth.PAUSED;
  }
  const lastActivity = [source.lastSuccessAt, source.lastMessageAt].filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
  if (!source.lastAttemptAt && !lastActivity) return SourceHealth.IDLE;
  if (source.consecutiveFailures > 0) return SourceHealth.DEGRADED;
  const limit = staleAfterMs(source, now);
  if (limit !== null && (!lastActivity || now.getTime() - lastActivity.getTime() > limit)) return SourceHealth.STALE;
  return SourceHealth.HEALTHY;
}

export interface MessageOutcome {
  ok: boolean;
  error?: string | null;
  at: Date;
}

/**
 * Records one delivery on a PUSH or STREAM source (a webhook request, an MQTT batch). A delivery is the source's heartbeat: it sets `lastMessageAt`, and a good one
 * clears the failure streak. Unlike a pulled run it NEVER pauses the source — the sender decides when to send, so refusing the next (probably good) delivery because
 * of earlier bad ones would only lose data; a streak of bad deliveries shows as "degraded" instead. Mutates `source`; returns it.
 */
export function applyMessageOutcome<T extends HealthFields>(source: T, outcome: MessageOutcome): T {
  source.lastAttemptAt = outcome.at;
  source.lastMessageAt = outcome.at;
  if (outcome.ok) {
    source.lastSuccessAt = outcome.at;
    source.consecutiveFailures = 0;
    source.lastError = null;
  } else {
    source.consecutiveFailures += 1;
    source.lastFailureAt = outcome.at;
    source.lastError = (outcome.error ?? 'A delivery could not be processed.').slice(0, 500);
  }
  source.healthStatus = evaluateHealth(source, outcome.at);
  return source;
}

/**
 * Records a failed CONNECTION of a stream (the broker could not be reached or dropped us) — not a delivery, so the heartbeat is untouched. It lengthens the failure
 * streak and shows the source as "degraded"; it never pauses it: the client reconnects by itself, and an outage of the broker is not a reason to stop listening.
 * A successful reconnect clears the streak (the stream worker does that). Mutates `source`; returns it.
 */
export function applyConnectionFailure<T extends HealthFields>(source: T, outcome: { error?: string | null; at: Date }): T {
  source.lastAttemptAt = outcome.at;
  source.consecutiveFailures += 1;
  source.lastFailureAt = outcome.at;
  source.lastError = (outcome.error ?? 'The connection failed.').slice(0, 500);
  source.healthStatus = evaluateHealth(source, outcome.at);
  return source;
}

/** Records the outcome of one run on the source: success clears the failure streak; failures lengthen it and may open the circuit; an authentication failure
 *  pauses the source at once and is never retried (it can lock the account). Mutates `source`; returns it. */
export function applyRunOutcome<T extends HealthFields>(source: T, outcome: RunOutcome): T {
  if (outcome.status === RunStatus.BUSY) return source;
  const finished = outcome.finishedAt;
  source.lastAttemptAt = finished;
  const scheduled = computeNextRun(source.scheduleType, source.scheduleValue, source.timezone, finished);

  if (outcome.status === RunStatus.SUCCEEDED || outcome.status === RunStatus.PARTIALLY_FAILED) {
    source.consecutiveFailures = 0;
    source.lastSuccessAt = finished;
    source.lastError = null;
    source.nextRunAt = source.paused ? null : scheduled;
  } else {
    source.consecutiveFailures += 1;
    source.lastFailureAt = finished;
    source.lastError = (outcome.error ?? 'The run failed.').slice(0, 500);
    if (outcome.status === RunStatus.AUTH_FAILED) {
      source.paused = true;
      source.pausedReason = PausedReason.AUTH_FAILURE;
      source.nextRunAt = null;
    } else if (source.consecutiveFailures >= source.breakerThreshold) {
      source.paused = true;
      source.pausedReason = PausedReason.CIRCUIT_BREAKER;
      source.nextRunAt = null;
    } else if (source.scheduleType === ScheduleType.INTERVAL || source.scheduleType === ScheduleType.CRON) {
      const retryAt = new Date(finished.getTime() + retryAfterFailureMs(source.consecutiveFailures));
      source.nextRunAt = scheduled && scheduled < retryAt ? scheduled : retryAt;
    } else {
      source.nextRunAt = null;
    }
  }
  source.healthStatus = evaluateHealth(source, finished);
  return source;
}
