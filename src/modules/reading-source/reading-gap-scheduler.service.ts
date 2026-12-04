import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { TaskRunLogService } from '../../task-run-log/task-run-log.service';
import { ReadingGapService } from './reading-gap.service';

/**
 * Hourly (at :20) missing-reading scan of every source with an expected delivery. Quiet when there is nothing to judge (a tick that found nothing leaves no row in the Background Jobs
 * screen), recorded there like every other scheduled job when it found days to judge. Turned off with READING_SOURCES_SCHEDULER=false, like the source scheduler. Overlap is harmless:
 * the scan is idempotent (a unique key per source, meter and day).
 */
@Injectable()
export class ReadingGapSchedulerService {
  private readonly logger = new Logger(ReadingGapSchedulerService.name);

  constructor(
    private readonly gaps: ReadingGapService,
    private readonly taskRunLog: TaskRunLogService,
    private readonly config: ConfigService,
  ) {}

  @Cron('20 * * * *')
  async tick(): Promise<void> {
    if (this.config.get<string>('READING_SOURCES_SCHEDULER') === 'false') return;
    try {
      const results = await this.gaps.scanAll();
      const judged = results.filter((r) => r.days.length > 0);
      if (judged.length === 0) return;
      await this.taskRunLog.record('reading-gaps:scan', async () => results, {
        summarize: (r) => `${r.filter((x) => x.days.length > 0).length} source(s) judged, ${r.reduce((sum, x) => sum + x.newGaps, 0)} new missing reading(s)`,
      });
    } catch (err) {
      // the scheduler must never throw into the cron runner
      this.logger.error(`Missing-reading scan failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
