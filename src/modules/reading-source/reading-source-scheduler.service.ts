import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThanOrEqual, Repository } from 'typeorm';
import { TaskRunLogService } from '../../task-run-log/task-run-log.service';
import { ReadingSource } from '../reading-ingestion/entities/reading-source.entity';
import { RawPayloadService } from '../reading-ingestion/raw-payload.service';
import { RunTrigger, ScheduleType } from '../reading-ingestion/reading-source.constants';
import { ReadingSourceAdapterRegistry } from './adapters/reading-source-adapter.registry';
import { ReadingSourceRunnerService } from './reading-source-runner.service';

export interface TickResult {
  due: number;
  started: number;
  busy: number;
  failedToStart: number;
}

/**
 * The scheduler of the source registry: once a minute it asks "which enabled, un-paused pull sources are due" and runs each one, one after the other. The legacy
 * SFTP source is NOT run from here (the nightly SFTP job owns it); push and stream sources are not polled at all. Overlap is impossible: every run takes the
 * source's own database lock. A failed source is retried by its own backoff schedule (see `applyRunOutcome`) and stops being scheduled when its circuit opens
 * or its credentials are refused.
 *
 * A tick with nothing due leaves no trace (a row in the Background Jobs screen every minute would bury the real ones); a tick that ran something is recorded
 * there like every other scheduled job, and every run has its own history row on the source.
 */
@Injectable()
export class ReadingSourceSchedulerService {
  private readonly logger = new Logger(ReadingSourceSchedulerService.name);
  private readonly running = new Set<number>();

  constructor(
    @InjectRepository(ReadingSource) private readonly sources: Repository<ReadingSource>,
    private readonly runner: ReadingSourceRunnerService,
    private readonly registry: ReadingSourceAdapterRegistry,
    private readonly rawPayloads: RawPayloadService,
    private readonly taskRunLog: TaskRunLogService,
    private readonly config: ConfigService,
  ) {}

  /** `READING_SOURCES_SCHEDULER=false` turns the scheduler off on a node (e.g. a node that must only serve the API). */
  private get enabled(): boolean {
    return this.config.get<string>('READING_SOURCES_SCHEDULER') !== 'false';
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async tick(): Promise<void> {
    if (!this.enabled) return;
    try {
      const due = await this.findDue(new Date());
      if (due.length === 0) return;
      await this.taskRunLog.record('reading-sources:scheduled-runs', () => this.runDue(due), {
        summarize: (r) => `${r.started}/${r.due} due source(s) run${r.busy ? `, ${r.busy} busy` : ''}${r.failedToStart ? `, ${r.failedToStart} could not start` : ''}`,
      });
    } catch (err) {
      // the scheduler must never throw into the cron runner
      this.logger.error(`Scheduler tick failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Raw payloads are deleted only for sources that have a retention policy (their payloads carry a retention date); nothing is ever deleted otherwise. */
  @Cron('15 3 * * *', { timeZone: 'Asia/Dubai' })
  async purgeRawPayloads(): Promise<void> {
    if (!this.enabled) return;
    try {
      await this.taskRunLog.record('reading-sources:raw-retention', () => this.rawPayloads.purgeExpired(), {
        summarize: (r) => `${r.purged} purged, ${r.failed} failed`,
      });
    } catch (err) {
      this.logger.error(`Raw payload retention failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Every ten minutes: a batch left RECEIVED for far longer than any attempt takes (the process died, or the database failed, mid-batch) is marked FAILED, so it
   *  is visible in the batch list and the next delivery of the same bytes processes it again; a pulled run left RUNNING by a process that died is closed as failed.
   *  Silent when there is nothing to do. */
  @Cron('*/10 * * * *')
  async failAbandonedBatches(): Promise<void> {
    if (!this.enabled) return;
    try {
      await this.rawPayloads.failAbandoned();
    } catch (err) {
      this.logger.error(`Could not mark abandoned batches: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      const closed = await this.runner.failAbandonedRuns();
      if (closed > 0) this.logger.warn(`${closed} source run(s) that never finished were closed as failed.`);
    } catch (err) {
      this.logger.error(`Could not close abandoned runs: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** The pull sources whose time has come (also the unit the tests drive). */
  async findDue(now: Date): Promise<ReadingSource[]> {
    const candidates = await this.sources.find({ where: { enabled: true, paused: false, isLegacy: false, nextRunAt: LessThanOrEqual(now) }, order: { nextRunAt: 'ASC' } });
    return candidates.filter((s) => [ScheduleType.INTERVAL, ScheduleType.CRON].includes(s.scheduleType) && this.registry.has(s.adapterKey) && this.registry.get(s.adapterKey).mode === 'pull');
  }

  async runDue(due: ReadingSource[]): Promise<TickResult> {
    const result: TickResult = { due: due.length, started: 0, busy: 0, failedToStart: 0 };
    for (const source of due) {
      if (this.running.has(source.id)) {
        result.busy += 1;
        continue;
      }
      this.running.add(source.id);
      try {
        const report = await this.runner.run(source.id, { trigger: RunTrigger.SCHEDULED });
        if (report.busy) result.busy += 1;
        else result.started += 1;
      } catch (err) {
        // one source failing to even start must never stop the others in the same tick
        result.failedToStart += 1;
        this.logger.warn(`Scheduled run of ${source.code} could not start: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        this.running.delete(source.id);
      }
    }
    return result;
  }

  /** One full tick at a given time (used by tests). */
  async runTick(now = new Date()): Promise<TickResult> {
    return this.runDue(await this.findDue(now));
  }
}
