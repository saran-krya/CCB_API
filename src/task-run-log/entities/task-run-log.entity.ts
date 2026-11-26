import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/entities/base.entity';
import { TaskRunKind, TaskRunStatus } from './task-run.enums';

/**
 * Phase 5 ("Improve job, email, and background task visibility"). Before this, every `@Cron` scheduler
 * (billing-cycle, tariff, sftp, workflow-sla, account-invitation, session-retention) and MailService's
 * outbound send path only wrote to the application logger — nothing an administrator could query without
 * reading raw log files. One row here = one run of a scheduled job OR one outbound email attempt.
 *
 * Single table with a `kind` discriminator (SCHEDULED_JOB | EMAIL) rather than two separate tables: both
 * things are the exact same shape — a named operation that started, eventually finished, succeeded or
 * failed, and optionally carries a short summary/error — and the whole point of this table is a single
 * "Background Jobs" admin screen that lists job runs and email sends together, newest-first, with one
 * filter bar (kind/status/task name/date range). Two tables would mean either two screens or a UNION
 * query reinventing this one's filtering/pagination; `taskName` already holds the distinguishing label
 * in both cases (`'session-retention:sweep'`, `'email:invitation'`), so `kind` only needs to separate the
 * two for anyone who wants just one of them.
 *
 * Written exclusively by TaskRunLogService.record() (start inserts `running`, finish updates the same row
 * to `succeeded`/`failed`) — nothing else creates or mutates a row here. Read-only from the API's point of
 * view otherwise (TaskRunLogController, SUPER_ADMIN only, same gate as AuditLogController).
 */
@Entity('task_run_logs')
@Index('IDX_task_run_logs_started_at', ['startedAt'])
@Index('IDX_task_run_logs_task_name_started_at', ['taskName', 'startedAt'])
@Index('IDX_task_run_logs_status_started_at', ['status', 'startedAt'])
@Index('IDX_task_run_logs_kind_started_at', ['kind', 'startedAt'])
// Phase 6 ("structured logging and request IDs") — lets an investigation jump straight from one request id
// to every task run it caused (a request-triggered email send, most commonly), same reasoning as AuditLog's
// own IDX_audit_logs_request_id.
@Index('IDX_task_run_logs_request_id', ['requestId'])
// The Event Assignments screen counts the e-mails of one event in the last 24 hours (event_code + a time window).
@Index('IDX_task_run_logs_event_code_started_at', ['eventCode', 'startedAt'])
export class TaskRunLog extends BaseEntity {
  @Column({ type: 'enum', enum: TaskRunKind })
  kind!: TaskRunKind;

  /** Stable identifier of what ran — a scheduler's own label (`'session-retention:sweep'`,
   *  `'billing-cycle:run'`, …) or `'email:<purpose>'` for an outbound mail attempt. Free text, not an
   *  enum: new tasks/purposes must never require a migration to start being logged. */
  @Column({ name: 'task_name', type: 'varchar', length: 150 })
  taskName!: string;

  @Column({ type: 'enum', enum: TaskRunStatus, default: TaskRunStatus.RUNNING })
  status!: TaskRunStatus;

  @Column({ name: 'started_at', type: 'datetime', precision: 6 })
  startedAt!: Date;

  /** `null` while the run is still in flight, or if the process was killed before `record()` could write
   *  the finishing update (a `running` row with no `finishedAt` well past its task's normal duration is
   *  itself the signal that it never finished cleanly). */
  @Column({ name: 'finished_at', type: 'datetime', precision: 6, nullable: true })
  finishedAt?: Date | null;

  /** `finishedAt - startedAt` in milliseconds, stored at finish time so the list/API never has to compute
   *  it from two timestamps per row. `null` alongside a `null` finishedAt. */
  @Column({ name: 'duration_ms', type: 'bigint', unsigned: true, nullable: true })
  durationMs?: number | null;

  /** A short, human-readable outcome note: the caught error's message on a failed run, or an optional
   *  caller-supplied summary on a succeeded one (e.g. "3 expired"). Never the full stack trace — this is
   *  for an admin screen, not a debugger; the application logger still has the full detail. */
  @Column({ name: 'result_summary', type: 'varchar', length: 500, nullable: true })
  resultSummary?: string | null;

  /** EMAIL rows only: the recipient address's domain (e.g. `example.com`), never the local part or the
   *  full address — this table is reachable through a read API, so it deliberately carries less than
   *  MailService's own masked-address log line (`a**n@example.com`). `null` for SCHEDULED_JOB rows. */
  @Column({ name: 'recipient_domain', type: 'varchar', length: 255, nullable: true })
  recipientDomain?: string | null;

  /** The request id (`X-Request-Id`; see `RequestContextService`, src/common/context/request-context.ts) of
   *  the request that triggered this run, captured ambiently by `TaskRunLogService.record()` the same way
   *  `AuditLog.requestId` is — e.g. an admin-triggered "resend invitation" email. `null` for every ordinary
   *  `@Cron` scheduler run (billing-cycle, tariff, sftp, workflow-sla, account-invitation, session-retention),
   *  which never runs inside a request. 36 chars: exactly `crypto.randomUUID()`'s length. */
  @Column({ name: 'request_id', type: 'varchar', length: 36, nullable: true })
  requestId?: string | null;

  /** EMAIL rows sent for a catalogued event: the event's code (e.g. `STAFF_INVITED`), so the screen can count sends per event. `null` for scheduled
   *  jobs and for mail that is not an event (the SMTP test, the template editor's test). Added by migration 1799100000000. */
  @Column({ name: 'event_code', type: 'varchar', length: 80, nullable: true })
  eventCode?: string | null;

  /** EMAIL rows: the key of the template the message was rendered from — the assigned one or the fallback that was really used. */
  @Column({ name: 'template_key', type: 'varchar', length: 60, nullable: true })
  templateKey?: string | null;

  /** EMAIL rows: how the attempt ended — `sent`, `failed` or `skipped` (switched off on purpose; the reason is in `resultSummary`). `null` before the
   *  column existed and for scheduled jobs. */
  @Column({ name: 'outcome', type: 'varchar', length: 20, nullable: true })
  outcome?: string | null;
}
