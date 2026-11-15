import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Phase 5 ("Improve job, email, and background task visibility"). `task_run_logs` — one row per run of a
 * `@Cron` scheduler method (billing-cycle, tariff, sftp, workflow-sla, account-invitation,
 * session-retention) or per outbound email attempt (MailService.send), written by the new
 * TaskRunLogService.record() wrapper. Before this, both only ever reached the application logger —
 * nothing an administrator could query without reading raw log files.
 *
 * One table, not two, with a `kind` discriminator (`scheduled_job` | `email`) — see TaskRunLog's own doc
 * comment (src/task-run-log/entities/task-run-log.entity.ts) for the full reasoning: both are the same
 * "started, eventually finished, succeeded or failed, optional short summary" shape, and the whole point
 * is one admin screen listing both together.
 *
 * Idempotent against re-running (checks the table first), like this project's other hand-authored
 * migrations. down() drops the table only while it is empty, so rolling back can never destroy real run
 * history silently (the same rule AddPasswordRecoveryTokens/CreateAccountInvitationsAndEmailTemplates
 * apply to their own tables).
 */
export class AddTaskRunLog1797400000000 implements MigrationInterface {
    name = 'AddTaskRunLog1797400000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        if (await queryRunner.hasTable('task_run_logs')) return;

        await queryRunner.query(`
            CREATE TABLE \`task_run_logs\` (
                \`id\` int NOT NULL AUTO_INCREMENT,
                \`kind\` enum('scheduled_job', 'email') NOT NULL,
                \`task_name\` varchar(150) NOT NULL,
                \`status\` enum('running', 'succeeded', 'failed') NOT NULL DEFAULT 'running',
                \`started_at\` datetime(6) NOT NULL,
                \`finished_at\` datetime(6) NULL,
                \`duration_ms\` bigint unsigned NULL,
                \`result_summary\` varchar(500) NULL,
                \`recipient_domain\` varchar(255) NULL,
                \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
                \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
                \`deleted_at\` datetime(6) NULL,
                INDEX \`IDX_task_run_logs_started_at\` (\`started_at\`),
                INDEX \`IDX_task_run_logs_task_name_started_at\` (\`task_name\`, \`started_at\`),
                INDEX \`IDX_task_run_logs_status_started_at\` (\`status\`, \`started_at\`),
                INDEX \`IDX_task_run_logs_kind_started_at\` (\`kind\`, \`started_at\`),
                PRIMARY KEY (\`id\`)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        if (!(await queryRunner.hasTable('task_run_logs'))) return;

        const [{ row_count }] = await queryRunner.query('SELECT COUNT(*) AS row_count FROM `task_run_logs`');
        if (Number(row_count) > 0) {
            throw new Error(`Refusing to drop \`task_run_logs\`: it holds ${row_count} row(s). Export or remove them deliberately first.`);
        }
        await queryRunner.query('DROP TABLE `task_run_logs`');
    }
}
