import { IsNull, Repository } from 'typeorm';
import { ReadingSource } from '../reading-ingestion/entities/reading-source.entity';
import { ScheduleType } from '../reading-ingestion/reading-source.constants';
import { applyRunOutcome, RunOutcome } from '../reading-ingestion/source-health';

/**
 * Records the outcome of a run (or of a failed stream start) on the source row WITHOUT overwriting what an administrator did while it was in flight — a run can
 * last minutes, and the copy of the source the run started from is that old.
 *
 *  - The rules (`applyRunOutcome`) are applied to the CURRENT row, so the decisions use the current pause / enabled / failure-streak state.
 *  - The health fields are written on their own: `paused`, `pausedReason`, `enabled`, the schedule and `nextRunAt` are never part of that write.
 *  - A pause is written only when THIS outcome opened it (an authentication failure, the circuit breaker) and only `WHERE paused = 0`: a source an administrator
 *    paused meanwhile keeps its reason, and one that was resumed is not re-paused by an older run's verdict.
 *  - The next start is set only while the source is still enabled, un-paused and on the schedule it has now — so a source disabled, paused or rescheduled
 *    during the run is not put back into the scheduler's queue by it.
 *  - The checkpoint (an incremental pull's resume point) is written together with the health fields, and only when the caller says the run earned it.
 *
 * Returns the row as it now stands (for the log line). Never throws for a vanished source: it returns the snapshot it was given.
 */
export async function recordRunOutcome(
  sources: Repository<ReadingSource>,
  snapshot: ReadingSource,
  outcome: RunOutcome,
  options: { checkpoint?: Record<string, unknown> | null } = {},
): Promise<ReadingSource> {
  const current = (await sources.findOne({ where: { id: snapshot.id } })) ?? snapshot;
  const wasPaused = current.paused;
  applyRunOutcome(current, outcome);

  await sources.update(current.id, {
    healthStatus: current.healthStatus,
    lastAttemptAt: current.lastAttemptAt,
    lastSuccessAt: current.lastSuccessAt,
    lastFailureAt: current.lastFailureAt,
    lastError: current.lastError,
    consecutiveFailures: current.consecutiveFailures,
    ...(options.checkpoint ? { checkpoint: options.checkpoint } : {}),
  } as never);

  if (!wasPaused && current.paused) {
    await sources.update({ id: current.id, paused: false } as never, { paused: true, pausedReason: current.pausedReason, nextRunAt: null } as never);
  } else if (!current.paused && current.enabled && (current.scheduleType === ScheduleType.INTERVAL || current.scheduleType === ScheduleType.CRON)) {
    await sources.update(
      {
        id: current.id,
        enabled: true,
        paused: false,
        scheduleType: current.scheduleType,
        scheduleValue: current.scheduleValue === null ? IsNull() : current.scheduleValue,
        timezone: current.timezone,
      } as never,
      { nextRunAt: current.nextRunAt } as never,
    );
  }
  return current;
}
