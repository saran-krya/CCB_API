/** What kind of thing a `task_run_logs` row records — see TaskRunLog's own doc comment for why one table
 *  covers both instead of two separate tables. */
export enum TaskRunKind {
  /** One run of an existing `@Cron` scheduler method (e.g. `session-retention:sweep`). */
  SCHEDULED_JOB = 'scheduled_job',
  /** One outbound email attempt made through MailService.send (e.g. `email:invitation`). */
  EMAIL = 'email',
}

export enum TaskRunStatus {
  /** Written at start, before the wrapped work has finished — a row stuck here past its task's normal
   *  duration means the process crashed/was killed mid-run rather than genuinely still running. */
  RUNNING = 'running',
  SUCCEEDED = 'succeeded',
  FAILED = 'failed',
}
