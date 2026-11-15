import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThanOrEqual, Repository } from 'typeorm';
import { TaskRunLogService } from '../../../task-run-log/task-run-log.service';
import { IntegrationSource, IntegrationSourceType } from '../entities/integration-source.entity';
import { SyncTriggerType, SyncType } from '../entities/sync-execution.entity';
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
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async tick(): Promise<void> {
    await this.taskRunLog.record('sync-scheduler:tick', () => this.runTick());
  }

  private async runTick(): Promise<string> {
    const due = await this.sources.find({
      where: { enabled: true, nextScheduledSyncAt: LessThanOrEqual(new Date()) },
    });

    let started = 0;
    for (const source of due) {
      if (source.sourceType === IntegrationSourceType.INTERNAL_MANUAL) continue; // defensive -- should never have a schedule at all
      if (this.runningSourceIds.has(source.id)) continue;

      this.runningSourceIds.add(source.id);
      try {
        await this.orchestrator.runSync(source.id, { syncType: SyncType.INCREMENTAL, triggerType: SyncTriggerType.SCHEDULED });
        started++;
      } catch (error) {
        // One source's scheduled run failing to even START (e.g. "already running" from a slow previous
        // tick) must never stop the OTHER due sources in this same tick from being attempted. A failure
        // DURING the run itself is already captured honestly inside that source's own SyncExecution row.
        this.logger.warn(`Scheduled sync could not start for source ${source.id}: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        this.runningSourceIds.delete(source.id);
      }
    }

    return `${started}/${due.length} due source(s) started`;
  }
}
