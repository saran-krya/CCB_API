import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import { TaskRunLogService } from '../../../task-run-log/task-run-log.service';

/** How long finished sync runs (and the per-record results under them) are kept. Environment `SYNC_HISTORY_RETENTION_DAYS`; never less than a week. */
export const DEFAULT_HISTORY_RETENTION_DAYS = 90;
/** How long webhook delivery rows are kept (they only exist for duplicate detection and diagnosis). Environment `WEBHOOK_EVENT_RETENTION_DAYS`; never less than a day. */
export const DEFAULT_WEBHOOK_RETENTION_DAYS = 30;
/** Whatever its age, a source's most recent runs are always kept, so a quiet source never loses all of its history. */
export const KEEP_LAST_RUNS_PER_SOURCE = 50;
/** One purge deletes at most this many runs, so a first purge over years of history works in slices, never in one long transaction. */
const MAX_RUNS_PER_PURGE = 5000;
const SLICE = 500;

function readDays(value: string | undefined, fallback: number, minimum: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= minimum ? parsed : fallback;
}

/**
 * Keeps the synchronization history from growing without end — safely.
 *
 * Deleted: finished runs older than the retention window, with their per-record results (results first: they point at their run), and webhook delivery rows older than theirs.
 * Never deleted: a run that is still running; a source's most recent runs (`KEEP_LAST_RUNS_PER_SOURCE`); a run that holds a field-ownership conflict nobody has resolved yet (its row is the evidence the
 * administrator is deciding on). Nothing that describes the CURRENT state is history: the retry queue (`sync_failed_records`), the mappings and the lifecycle flags on them are never touched here.
 */
@Injectable()
export class SyncRetentionService {
  private readonly logger = new Logger(SyncRetentionService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly taskRunLog: TaskRunLogService,
  ) {}

  /** Once a day, in the quiet hours. */
  @Cron('15 3 * * *')
  async tick(): Promise<void> {
    await this.taskRunLog.record('sync-retention:purge', () => this.purge());
  }

  async purge(now: Date = new Date(), env: NodeJS.ProcessEnv = process.env): Promise<string> {
    const historyDays = readDays(env.SYNC_HISTORY_RETENTION_DAYS, DEFAULT_HISTORY_RETENTION_DAYS, 7);
    const webhookDays = readDays(env.WEBHOOK_EVENT_RETENTION_DAYS, DEFAULT_WEBHOOK_RETENTION_DAYS, 1);
    const runCutoff = new Date(now.getTime() - historyDays * 86_400_000);
    const webhookCutoff = new Date(now.getTime() - webhookDays * 86_400_000);

    let runs = 0;
    let results = 0;
    while (runs < MAX_RUNS_PER_PURGE) {
      const rows: Array<{ id: number }> = await this.dataSource.query(
        `SELECT e.id
           FROM sync_executions e
          WHERE e.status <> 'running'
            AND e.finished_at IS NOT NULL
            AND e.finished_at < ?
            AND e.id NOT IN (
              SELECT ranked.id FROM (
                SELECT id, ROW_NUMBER() OVER (PARTITION BY source_id ORDER BY started_at DESC, id DESC) AS rn FROM sync_executions
              ) ranked WHERE ranked.rn <= ?
            )
            AND NOT EXISTS (SELECT 1 FROM sync_record_results r WHERE r.execution_id = e.id AND r.action = 'conflict' AND r.conflict_resolution = 'pending')
          ORDER BY e.id
          LIMIT ${SLICE}`,
        [runCutoff, KEEP_LAST_RUNS_PER_SOURCE],
      );
      if (rows.length === 0) break;
      const ids = rows.map((row) => row.id);
      const deletedResults = await this.dataSource.query('DELETE FROM sync_record_results WHERE execution_id IN (?)', [ids]);
      await this.dataSource.query('DELETE FROM sync_executions WHERE id IN (?)', [ids]);
      runs += ids.length;
      results += Number(deletedResults?.affectedRows ?? 0);
    }

    const webhooks = await this.dataSource.query('DELETE FROM webhook_events WHERE received_at < ?', [webhookCutoff]);
    const webhookCount = Number(webhooks?.affectedRows ?? 0);

    const summary = `removed ${runs} finished sync run(s) older than ${historyDays} days with ${results} record result(s), and ${webhookCount} webhook delivery row(s) older than ${webhookDays} days`;
    if (runs > 0 || webhookCount > 0) this.logger.log(`Sync history retention: ${summary}.`);
    return summary;
  }
}
