import { ConflictException, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { hostname } from 'node:os';
import { Repository } from 'typeorm';
import { isDuplicateKeyError } from '../../../common/utils/db-error.util';
import { SyncExecution, SyncExecutionStatus } from '../entities/sync-execution.entity';
import { SyncSourceLock } from '../entities/sync-source-lock.entity';

/** A run that is alive says so every this-many milliseconds. */
export const HEARTBEAT_INTERVAL_MS = 30_000;
/** A lock whose holder has not said so for this long is abandoned (the process died, or hung beyond saving): it may be taken over, and the run it held is marked failed. */
export const STALE_HEARTBEAT_MS = 5 * 60 * 1000;
/** A lock written before heartbeats existed has only `lockedAt`; it is judged by that, generously. */
export const STALE_LOCK_MS = 60 * 60 * 1000;

/** What the error summary of a run that was cut off by its process stopping says — also how a plan run recognises a step that did NOT complete. */
export const INTERRUPTED = 'The run was interrupted: the process that was running it stopped before it finished.';

/**
 * The "one synchronization per source at a time" guard: an atomic INSERT claims it (see `SyncSourceLock`), a heartbeat keeps it, and a stopped heartbeat — not a one-hour clock — releases it for a takeover.
 * Whoever takes a stale lock over marks the execution it held as failed (it would otherwise read "running" for ever), and so does the start-up sweep for a run whose process no longer exists.
 */
@Injectable()
export class SyncLockService implements OnApplicationBootstrap {
  private readonly logger = new Logger(SyncLockService.name);
  private readonly owner = `${hostname()}:${process.pid}`.slice(0, 80);

  constructor(
    @InjectRepository(SyncSourceLock) private readonly locks: Repository<SyncSourceLock>,
    @InjectRepository(SyncExecution) private readonly executions: Repository<SyncExecution>,
  ) {}

  /** Atomically claims the source's lock; throws a ConflictException ("already running") when a live holder has it. */
  async claim(sourceId: number): Promise<void> {
    const now = new Date();
    try {
      await this.locks.insert({ sourceId, lockedAt: now, heartbeatAt: now, executionId: null, owner: this.owner });
      return;
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
    }

    const existing = await this.locks.findOne({ where: { sourceId } });
    if (existing) {
      const lastSign = (existing.heartbeatAt ?? existing.lockedAt).getTime();
      const limit = existing.heartbeatAt ? STALE_HEARTBEAT_MS : STALE_LOCK_MS;
      if (now.getTime() - lastSign > limit) {
        // The takeover is an UPDATE guarded by the exact lock it saw, so two contenders cannot both win it.
        const result = await this.locks
          .createQueryBuilder()
          .update(SyncSourceLock)
          .set({ lockedAt: now, heartbeatAt: now, executionId: null, owner: this.owner })
          .where('source_id = :sourceId AND locked_at = :lockedAt', { sourceId, lockedAt: existing.lockedAt })
          .execute();
        if ((result.affected ?? 0) > 0) {
          await this.failRunningExecutions(sourceId, INTERRUPTED);
          return;
        }
      }
    }
    throw new ConflictException('A sync is already running for this source.');
  }

  /** Records which execution holds the lock (diagnosis only). */
  async attachExecution(sourceId: number, executionId: number): Promise<void> {
    await this.locks.update({ sourceId }, { executionId });
  }

  /** Starts the heartbeat for a claimed lock; the returned function stops it. A failed beat is logged and never throws — the next one tries again, and a lock that really cannot be refreshed simply goes stale. */
  startHeartbeat(sourceId: number): () => void {
    const timer = setInterval(() => {
      this.locks.update({ sourceId }, { heartbeatAt: new Date() }).catch((error: unknown) => {
        this.logger.warn(`Heartbeat for source ${sourceId} failed: ${error instanceof Error ? error.message : 'unknown error'}`);
      });
    }, HEARTBEAT_INTERVAL_MS);
    timer.unref();
    return () => clearInterval(timer);
  }

  async release(sourceId: number): Promise<void> {
    await this.locks.delete({ sourceId });
  }

  private async failRunningExecutions(sourceId: number, message: string): Promise<void> {
    await this.executions
      .createQueryBuilder()
      .update(SyncExecution)
      .set({ status: SyncExecutionStatus.FAILED, finishedAt: new Date(), errorSummary: message })
      .where('source_id = :sourceId AND status = :running', { sourceId, running: SyncExecutionStatus.RUNNING })
      .execute();
  }

  /** At start-up: a lock nobody has kept alive is removed and a run that says "running" but has no lock was cut off by the process stopping — marked failed, not left running for ever. */
  async onApplicationBootstrap(): Promise<void> {
    try {
      const now = Date.now();
      for (const lock of await this.locks.find()) {
        const lastSign = (lock.heartbeatAt ?? lock.lockedAt).getTime();
        const limit = lock.heartbeatAt ? STALE_HEARTBEAT_MS : STALE_LOCK_MS;
        if (now - lastSign > limit) await this.locks.delete({ sourceId: lock.sourceId });
      }
      const result = await this.executions
        .createQueryBuilder()
        .update(SyncExecution)
        .set({ status: SyncExecutionStatus.FAILED, finishedAt: new Date(), errorSummary: INTERRUPTED })
        .where('status = :running AND NOT EXISTS (SELECT 1 FROM sync_source_locks l WHERE l.source_id = sync_executions.source_id)', { running: SyncExecutionStatus.RUNNING })
        .execute();
      if ((result.affected ?? 0) > 0) this.logger.warn(`Marked ${result.affected} interrupted sync run(s) as failed.`);
    } catch (error) {
      this.logger.warn(`The start-up sweep of interrupted sync runs did not complete: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  }
}
