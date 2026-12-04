import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { TaskRunLogService } from '../../task-run-log/task-run-log.service';
import { IntegrationMonitorSweepService, SweepResult } from './integration-monitor-sweep.service';

/**
 * Runs the monitoring check every 5 minutes. Quiet when nothing changed (a tick that opened, closed or e-mailed nothing leaves no row in the Background Jobs screen); recorded there like every other
 * scheduled job when it did. Turned off with READING_SOURCES_SCHEDULER=false, like the source scheduler and the missing-reading scan. A run overlapping another (here or on a second API instance) is
 * harmless: every alert and exception is keyed, so the same condition is never opened twice.
 */
@Injectable()
export class IntegrationMonitorSchedulerService {
  private readonly logger = new Logger(IntegrationMonitorSchedulerService.name);

  constructor(
    private readonly sweep: IntegrationMonitorSweepService,
    private readonly taskRunLog: TaskRunLogService,
    private readonly config: ConfigService,
  ) {}

  @Cron('*/5 * * * *')
  async tick(): Promise<void> {
    if (this.config.get<string>('READING_SOURCES_SCHEDULER') === 'false') return;
    try {
      const result = await this.sweep.sweep();
      if (!result) return;
      const changed = result.opened + result.escalated + result.autoResolved + result.emails.alerts > 0;
      if (!changed) return;
      await this.taskRunLog.record('integration-monitor:sweep', async () => result, {
        summarize: (r: SweepResult) =>
          `${r.opened} alert(s) opened, ${r.escalated} escalated, ${r.autoResolved} cleared, ${r.emails.sent} e-mail(s) sent${r.complete ? '' : ' (a check could not be read: nothing was cleared)'}`,
      });
    } catch (err) {
      // the scheduler must never throw into the cron runner
      this.logger.error(`Integration monitoring check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
