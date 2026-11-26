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

/** How long "the e-mail event columns are missing" is believed before a write tries them again — long enough that a server without the migration
 *  does not pay a failed statement per run, short enough that applying the migration takes effect without a restart. */
export const EVENT_COLUMNS_RETRY_MS = 5 * 60_000;

/** The MySQL "unknown column" error (ER_BAD_FIELD_ERROR / 1054), however TypeORM wrapped it. */
function isUnknownColumnError(error: unknown): boolean {
  const failure = error as { code?: string; errno?: number; driverError?: { code?: string; errno?: number } } | null;
  const code = failure?.code ?? failure?.driverError?.code;
  const errno = failure?.errno ?? failure?.driverError?.errno;
  return code === 'ER_BAD_FIELD_ERROR' || errno === 1054;
}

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
  /** EMAIL rows: the code of the catalogued e-mail event the attempt is for (see EmailDispatchService). */
  eventCode?: string;
  /** EMAIL rows: the key of the template the message was rendered from. */
  templateKey?: string;
  /** EMAIL rows: how the attempt ended (`sent`, `failed` or `skipped`), derived from `fn`'s resolved value. A throwing `fn` is recorded as `failed`
   *  when this is given. A broken callback is swallowed, like `summarize`. */
  outcome?: (result: T) => string | null | undefined;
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
 *
 * It does not depend on the staged migration 1799100000000-AddEmailEventBindings (docs/EMAIL_EVENT_ASSIGNMENTS.md §5), which adds the three e-mail event columns
 * (`event_code`, `template_key`, `outcome`): against a database that does not have them yet, the first write that names one fails with "unknown column", the
 * run is recorded WITHOUT them (an explicit column list), the situation is logged once, and the columns are tried again after EVENT_COLUMNS_RETRY_MS — so the API
 * can be deployed before, or without, the migration and no run goes unrecorded.
 */
@Injectable()
export class TaskRunLogService {
  private readonly logger = new Logger(TaskRunLogService.name);
  /** When a write found the e-mail event columns missing (null = not known to be missing). */
  private eventColumnsMissingSince: number | null = null;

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
      this.insertRunning({
        taskName,
        kind,
        startedAt,
        recipientDomain: options?.recipientDomain ?? null,
        requestId,
        eventCode: options?.eventCode ?? null,
        templateKey: options?.templateKey ?? null,
      }),
    );

    try {
      const result = await fn();
      const summary = this.summarize(options, result);
      const failed = options?.isFailure?.(result) ?? false;
      await this.finish(row?.id, failed ? TaskRunStatus.FAILED : TaskRunStatus.SUCCEEDED, startedAt, summary, this.outcomeOf(options, result));
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.finish(row?.id, TaskRunStatus.FAILED, startedAt, truncate(message), options?.outcome ? 'failed' : null);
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

  private outcomeOf<T>(options: RecordOptions<T> | undefined, result: T): string | null {
    if (!options?.outcome) return null;
    try {
      return options.outcome(result) ?? null;
    } catch (error) {
      this.logger.warn(`A task run's own outcome() callback threw and was ignored: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** The `running` row. With the e-mail event columns it is the entity insert it always was; without them (a server the migration has not reached) it is the same row
   *  written through an explicit column list. */
  private async insertRunning(values: {
    taskName: string;
    kind: TaskRunKind;
    startedAt: Date;
    recipientDomain: string | null;
    requestId: string | null;
    eventCode: string | null;
    templateKey: string | null;
  }): Promise<{ id: number } | undefined> {
    if (!this.eventColumnsMissing()) {
      try {
        return await this.repo.save(this.repo.create({ ...values, status: TaskRunStatus.RUNNING }));
      } catch (error) {
        if (!isUnknownColumnError(error)) throw error;
        this.noteEventColumnsMissing();
      }
    }
    const { eventCode: _eventCode, templateKey: _templateKey, ...withoutEventColumns } = values;
    void _eventCode;
    void _templateKey;
    const result = await this.repo
      .createQueryBuilder()
      .insert()
      .into(TaskRunLog, ['kind', 'taskName', 'status', 'startedAt', 'recipientDomain', 'requestId'])
      .values({ ...withoutEventColumns, status: TaskRunStatus.RUNNING })
      .execute();
    const id = Number(result.identifiers[0]?.id);
    return Number.isFinite(id) ? { id } : undefined;
  }

  private async finish(id: number | undefined, status: TaskRunStatus, startedAt: Date, resultSummary: string | null, outcome: string | null = null): Promise<void> {
    if (id === undefined) return; // the starting insert itself already failed and was logged — nothing to update
    const finishedAt = new Date();
    const finished = { status, finishedAt, durationMs: finishedAt.getTime() - startedAt.getTime(), resultSummary };
    await this.safeWrite(async () => {
      if (outcome && !this.eventColumnsMissing()) {
        try {
          return await this.repo.update(id, { ...finished, outcome });
        } catch (error) {
          if (!isUnknownColumnError(error)) throw error;
          this.noteEventColumnsMissing();
        }
      }
      // Without the outcome column the run is still finished: only the e-mail outcome is left out.
      return this.repo.update(id, finished);
    });
  }

  /** Whether the e-mail event columns are believed missing right now; the belief expires after EVENT_COLUMNS_RETRY_MS so a migration applied meanwhile is noticed. */
  private eventColumnsMissing(): boolean {
    if (this.eventColumnsMissingSince === null) return false;
    if (Date.now() - this.eventColumnsMissingSince >= EVENT_COLUMNS_RETRY_MS) {
      this.eventColumnsMissingSince = null;
      return false;
    }
    return true;
  }

  private noteEventColumnsMissing(): void {
    if (this.eventColumnsMissingSince === null) {
      this.logger.warn(
        'task_run_logs has no event_code / template_key / outcome columns yet: runs are recorded without them, and the e-mail counts per event stay empty, until the staged ' +
          'migration 1799100000000-AddEmailEventBindings is applied (docs/EMAIL_EVENT_ASSIGNMENTS.md §5).',
      );
    }
    this.eventColumnsMissingSince = Date.now();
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
