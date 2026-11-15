import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { RequestContextService } from '../common/context/request-context';
import { TaskRunLog } from './entities/task-run-log.entity';
import { TaskRunKind, TaskRunStatus } from './entities/task-run.enums';

/** `resultSummary`'s column is `varchar(500)` — truncated here rather than at the database so the stored
 *  value is always a clean, readable prefix instead of whatever MySQL does when a string overruns a
 *  column (truncates silently, or throws, depending on sql_mode). */
const MAX_SUMMARY_LENGTH = 500;

export interface RecordOptions<T> {
  /** @default TaskRunKind.SCHEDULED_JOB */
  kind?: TaskRunKind;
  /** EMAIL rows only: the recipient's domain, never the full address (see TaskRunLog's own doc comment). */
  recipientDomain?: string;
  /** Derives the optional result summary from `fn`'s resolved value (e.g. "3 expired", or a mail send's
   *  own error text). Not called when `fn` THROWS — the caught error's own message is used instead there.
   *  Any error thrown by `summarize` itself is swallowed (logged, not rethrown): a broken summary must
   *  never turn a genuinely successful run into a reported failure, nor hide its real result from the
   *  caller. */
  summarize?: (result: T) => string | null | undefined;
  /**
   * For a wrapped function that reports failure through its RETURN VALUE instead of throwing (e.g.
   * MailService.send, which never throws by design — see its own doc comment) — returning true records
   * the run as `failed` (using `summarize`'s text, if any) without altering what `fn` itself returns or
   * whether `record()` throws. Omit it for a function that already throws on failure (every scheduler).
   */
  isFailure?: (result: T) => boolean;
}

function truncate(value: string): string {
  return value.length > MAX_SUMMARY_LENGTH ? `${value.slice(0, MAX_SUMMARY_LENGTH - 1)}…` : value;
}

/**
 * Writes `task_run_logs` (see that entity's own doc comment for the table's shape and why scheduled jobs
 * and emails share it). The only API every scheduler/mail call site needs is `record()`: it times `fn`,
 * writes the `running` row before calling it and the `succeeded`/`failed` row after, and always rethrows
 * whatever `fn` threw — this service only OBSERVES the wrapped work, it never changes whether a caller
 * sees a thrown error.
 *
 * A failure to WRITE the log itself (e.g. the database is briefly unreachable) is caught and logged here,
 * never allowed to turn a real scheduler/email success into a reported failure or to swallow a real
 * failure — observability must never become a new way for these jobs to break.
 */
@Injectable()
export class TaskRunLogService {
  private readonly logger = new Logger(TaskRunLogService.name);

  constructor(
    @InjectRepository(TaskRunLog) private readonly repo: Repository<TaskRunLog>,
    private readonly requestContext: RequestContextService,
  ) {}

  async record<T>(taskName: string, fn: () => Promise<T>, options?: RecordOptions<T>): Promise<T> {
    const kind = options?.kind ?? TaskRunKind.SCHEDULED_JOB;
    const startedAt = new Date();
    // Ambient, not an extra parameter on every call site — same pattern as AuditService.record() (see
    // RequestContextService's own doc comment). `get()` is undefined for every ordinary `@Cron` scheduler run
    // (none of them run inside a request); a request-triggered run (e.g. an admin's "resend invitation" action
    // sending mail synchronously) picks it up for free.
    const requestId = this.requestContext.get()?.requestId ?? null;
    const row = await this.safeWrite(() =>
      this.repo.save(
        this.repo.create({
          taskName,
          kind,
          status: TaskRunStatus.RUNNING,
          startedAt,
          recipientDomain: options?.recipientDomain ?? null,
          requestId,
        }),
      ),
    );

    try {
      const result = await fn();
      const summary = this.summarize(options, result);
      const failed = options?.isFailure?.(result) ?? false;
      await this.finish(row?.id, failed ? TaskRunStatus.FAILED : TaskRunStatus.SUCCEEDED, startedAt, summary);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.finish(row?.id, TaskRunStatus.FAILED, startedAt, truncate(message));
      throw error;
    }
  }

  private summarize<T>(options: RecordOptions<T> | undefined, result: T): string | null {
    if (!options?.summarize) return null;
    try {
      const summary = options.summarize(result);
      return summary ? truncate(summary) : null;
    } catch (error) {
      this.logger.warn(
        `A task run's own summarize() callback threw and was ignored (the run itself still succeeded): ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private async finish(id: number | undefined, status: TaskRunStatus, startedAt: Date, resultSummary: string | null): Promise<void> {
    if (id === undefined) return; // the starting insert itself already failed and was logged — nothing to update
    const finishedAt = new Date();
    await this.safeWrite(() =>
      this.repo.update(id, { status, finishedAt, durationMs: finishedAt.getTime() - startedAt.getTime(), resultSummary }),
    );
  }

  /** Runs a write against `task_run_logs` and swallows (logs) any failure — see this class's own doc
   *  comment on why a logging failure must never affect the wrapped work's own success/failure. */
  private async safeWrite<T>(write: () => Promise<T>): Promise<T | undefined> {
    try {
      return await write();
    } catch (error) {
      this.logger.error(`Failed to write to task_run_logs: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }
}
