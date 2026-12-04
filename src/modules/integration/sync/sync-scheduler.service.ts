import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThanOrEqual, Repository } from 'typeorm';
import { TaskRunLogService } from '../../../task-run-log/task-run-log.service';
import { INGESTION_METHOD, IntegrationSource, IntegrationSourceType } from '../entities/integration-source.entity';
import { SyncTriggerType, SyncType } from '../entities/sync-execution.entity';
import { ProviderProfileRegistry } from '../provider-profile/provider-profile.registry';
import { SyncOrchestratorService } from './sync-orchestrator.service';

/**
 * Phase 2's cron tick — "Allow authorized administrators to configure: Manual only / Every 15 minutes /
 * Hourly / Daily / Custom supported schedule" is `IntegrationSource.syncFrequency` (interpreted by
 * `computeNextScheduledSync` in sync-orchestrator.service.ts); this service only asks, once a minute, "which
 * enabled sources are due" and starts each one.
 *
 * Overlap prevention is TWO layers deep, same defense-in-depth style as every other safety-critical check in
 * this codebase: `SyncOrchestratorService.runSync` itself refuses a second run for a source that already has
 * a RUNNING `SyncExecution` row (the real, durable guard — survives a process restart); `runningSourceIds`
 * here additionally skips a source this SAME process already started earlier in the same tick (or a slow
 * previous tick still in flight), avoiding a redundant `runSync` call (and its DB round-trip) that would
 * just immediately hit that same guard anyway.
 *
 * Same `TaskRunLogService.record()` wrapping as every other `@Cron` job in this codebase (billing-cycle,
 * tariff, sftp, workflow-sla, account-invitation, session-retention) — the tick ITSELF shows up in the
 * existing "Background Jobs" admin screen; `SyncExecution`'s own, richer per-source/per-record detail is a
 * separate, domain-specific table (see that entity's own doc comment for why).
 */
@Injectable()
export class SyncSchedulerService {
  private readonly logger = new Logger(SyncSchedulerService.name);
  private readonly runningSourceIds = new Set<number>();

  constructor(
    @InjectRepository(IntegrationSource) private readonly sources: Repository<IntegrationSource>,
    private readonly orchestrator: SyncOrchestratorService,
    private readonly taskRunLog: TaskRunLogService,
    private readonly profiles: ProviderProfileRegistry,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async tick(): Promise<void> {
    await this.taskRunLog.record('sync-scheduler:tick', () => this.runTick());
  }

  private async runTick(): Promise<string> {
    const due = await this.sources.find({
      where: { enabled: true, nextScheduledSyncAt: LessThanOrEqual(new Date()) },
    });
    // Sources are independent: each one is started on its own schedule, in the order they were found (no source waits for another).
    let started = 0;
    let blocked = 0;
    for (const source of due) {
      if (source.sourceType === IntegrationSourceType.INTERNAL_MANUAL) continue; // defensive -- should never have a schedule at all
      // A source that is fed by uploaded files has nothing to poll: it is never started by the clock (defensive — such a source is never given a schedule).
      if (source.ingestionMethod === INGESTION_METHOD.FILE) continue;
      // A source whose provider profile cannot run (a planned or unknown provider) is never started. `runSync` would refuse it too; skipping it here keeps the tick from trying, and logging, every minute.
      if (!this.profiles.resolve(source).executable) {
        blocked++;
        continue;
      }
      if (this.runningSourceIds.has(source.id)) continue;

      this.runningSourceIds.add(source.id);
      try {
        await this.orchestrator.runSync(source.id, { syncType: SyncType.INCREMENTAL, triggerType: SyncTriggerType.SCHEDULED });
        started++;
      } catch (error) {
        // One source's scheduled run failing to even START must never stop the OTHER due sources in this same tick from being attempted. A failure DURING the run itself — and a broken
        // configuration found before it — is already captured honestly inside that source's own SyncExecution row.
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof ConflictException && /already running/i.test(message)) {
          // A slow previous run still holds the source: not a failure of the source, and nothing to count against it.
          this.logger.debug(`Scheduled sync of source ${source.id} skipped: ${message}`);
        } else {
          this.logger.warn(`Scheduled sync could not start for source ${source.id}: ${message}`);
          // Counted against the source and pushed out by the back-off — otherwise it is still "due" and is tried again every minute, for ever.
          await this.orchestrator.noteScheduledStartFailure(source.id, message).catch((noteError: unknown) => {
            this.logger.warn(`Could not record the failed start of source ${source.id}: ${noteError instanceof Error ? noteError.message : String(noteError)}`);
          });
        }
      } finally {
        this.runningSourceIds.delete(source.id);
      }
    }

    return `${started}/${due.length} due source(s) started${blocked > 0 ? `, ${blocked} skipped (their provider profile cannot run)` : ''}`;
  }
}
