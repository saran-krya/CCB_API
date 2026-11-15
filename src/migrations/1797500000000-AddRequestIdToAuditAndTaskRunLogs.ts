import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Phase 6 ("Add structured logging and request IDs") — completes what `src/common/context/request-context.ts`
 * was pre-wired for back in Phase 4: `RequestContextService`'s `middleware()` now generates a
 * `crypto.randomUUID()` per incoming request (echoed to the client as `X-Request-Id`), and
 * `StructuredLoggerService` (src/common/logging/structured-logger.service.ts) stamps it onto every JSON log
 * line written while that request is in flight. This migration adds the matching persistence half: a
 * nullable `request_id` column on BOTH `audit_logs` and `task_run_logs`, so a security investigation or a
 * background-job failure can be traced from one id to the exact request's log lines AND its audit/task-run
 * rows — not just the logs, which are not queryable once rotated/shipped elsewhere.
 *
 *   - `audit_logs.request_id` — `AuditService.record()` now reads `RequestContextService.get()?.requestId`
 *     the same way it already reads `ipAddress`/`userAgent` (added in `1796100000000-AddAuditLogContextAndIndexes`),
 *     and persists it alongside them; `null` outside a request (a cron job, a seed script, a unit test),
 *     exactly like those two columns.
 *   - `task_run_logs.request_id` — `TaskRunLogService.record()` reads it the same way onto the `running` row
 *     it writes before calling the wrapped job/email function. `null` for every ordinary `@Cron` scheduler run
 *     (billing-cycle, tariff, sftp, workflow-sla, account-invitation, session-retention — none of these run
 *     inside a request); populated only for a request-triggered run (e.g. an admin's "resend invitation"
 *     action sending mail synchronously within that request's own async chain).
 *
 * `varchar(36)` on both — exactly `crypto.randomUUID()`'s length, the same technique this column's own
 * sibling columns (`ip_address varchar(45)`, sized for an IPv6 literal) already use: wide enough for what is
 * actually ever written, no wider.
 *
 * One single-column index per table (`IDX_audit_logs_request_id`, `IDX_task_run_logs_request_id`) — the
 * directly-intended "every row this one request touched" lookup would otherwise be a full table scan on
 * both tables; this is the one new index this migration adds beyond the two columns themselves, deliberately
 * no more (same one-index-per-genuine-access-pattern discipline `1796100000000-AddAuditLogContextAndIndexes`
 * used). The names here match the explicit string `@Index('IDX_..._request_id', ['requestId'])` decorator
 * added to each entity exactly, so `synchronize: true` (this project's dev-only setting) never drifts against
 * what this migration creates — same technique that migration's own doc comment documents.
 *
 * Trigger safety on `audit_logs`: re-read `1795700000000-AddAuditLogsAppendOnlyTrigger` before writing this
 * migration, same as `1796100000000-AddAuditLogContextAndIndexes` already did for its own column/index
 * additions. Its two triggers (`audit_logs_no_update`, `audit_logs_no_delete`) are `BEFORE UPDATE`/`BEFORE
 * DELETE`, firing only for a row-level UPDATE or DELETE statement against existing data. `ALTER TABLE ... ADD
 * COLUMN` / `ADD INDEX` is DDL — a schema rewrite, never an UPDATE or DELETE statement — so neither trigger
 * fires and neither needs to be touched here either; the exact same reasoning applies unchanged, restated here
 * (per that migration's own instruction to state it again rather than re-derive it from scratch) rather than
 * re-proven. The new column backfills as NULL for every pre-existing row the same implicit way `ip_address`/
 * `user_agent` did, which is not an UPDATE statement either.
 *
 * Idempotent against re-running (`hasColumn`/information_schema `hasIndex` checks), like every other
 * hand-authored migration in this project. down() drops only what this migration added — the two columns
 * (discarding any request-id values captured in the meantime; forensic metadata, not state the application
 * depends on to function — same classification `ip_address`/`user_agent` already have) and the two indexes —
 * and never touches the append-only triggers, any other column/index, or any row.
 */
export class AddRequestIdToAuditAndTaskRunLogs1797500000000 implements MigrationInterface {
    name = 'AddRequestIdToAuditAndTaskRunLogs1797500000000'

    private readonly auditRequestIdIndex = 'IDX_audit_logs_request_id';
    private readonly taskRunRequestIdIndex = 'IDX_task_run_logs_request_id';

    /** QueryRunner has no `hasIndex`, so check information_schema directly — the same technique
     *  AddSessionTableCompositeIndexes/AddAuditLogContextAndIndexes use. */
    private async hasIndex(queryRunner: QueryRunner, table: string, indexName: string): Promise<boolean> {
        const rows = await queryRunner.query(
            `SELECT 1 FROM information_schema.STATISTICS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
            [table, indexName],
        );
        return rows.length > 0;
    }

    public async up(queryRunner: QueryRunner): Promise<void> {
        if (await queryRunner.hasTable('audit_logs')) {
            if (!(await queryRunner.hasColumn('audit_logs', 'request_id'))) {
                await queryRunner.query('ALTER TABLE `audit_logs` ADD COLUMN `request_id` varchar(36) NULL');
            }
            if (!(await this.hasIndex(queryRunner, 'audit_logs', this.auditRequestIdIndex))) {
                await queryRunner.query(`ALTER TABLE \`audit_logs\` ADD INDEX \`${this.auditRequestIdIndex}\` (\`request_id\`)`);
            }
        }

        if (await queryRunner.hasTable('task_run_logs')) {
            if (!(await queryRunner.hasColumn('task_run_logs', 'request_id'))) {
                await queryRunner.query('ALTER TABLE `task_run_logs` ADD COLUMN `request_id` varchar(36) NULL');
            }
            if (!(await this.hasIndex(queryRunner, 'task_run_logs', this.taskRunRequestIdIndex))) {
                await queryRunner.query(`ALTER TABLE \`task_run_logs\` ADD INDEX \`${this.taskRunRequestIdIndex}\` (\`request_id\`)`);
            }
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        if (await queryRunner.hasTable('audit_logs')) {
            if (await this.hasIndex(queryRunner, 'audit_logs', this.auditRequestIdIndex)) {
                await queryRunner.query(`ALTER TABLE \`audit_logs\` DROP INDEX \`${this.auditRequestIdIndex}\``);
            }
            if (await queryRunner.hasColumn('audit_logs', 'request_id')) {
                await queryRunner.query('ALTER TABLE `audit_logs` DROP COLUMN `request_id`');
            }
        }

        if (await queryRunner.hasTable('task_run_logs')) {
            if (await this.hasIndex(queryRunner, 'task_run_logs', this.taskRunRequestIdIndex)) {
                await queryRunner.query(`ALTER TABLE \`task_run_logs\` DROP INDEX \`${this.taskRunRequestIdIndex}\``);
            }
            if (await queryRunner.hasColumn('task_run_logs', 'request_id')) {
                await queryRunner.query('ALTER TABLE `task_run_logs` DROP COLUMN `request_id`');
            }
        }
    }
}
