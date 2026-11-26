import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * STAGED, NOT APPLIED. This file sits in `src/migrations-pending/` on purpose: the migration loader only reads `src/migrations/`
 * (typeorm.config.ts / data-source.ts: `migrations/*{.ts,.js}`), and a file there is run against the database the next time the API starts
 * (DB_MIGRATIONS_RUN defaults to true) — including the developer's `nest start --watch`. Nothing runs this file until it is moved:
 *
 *     move "CCB API/src/migrations-pending/1799100000000-AddEmailEventBindings.ts" "CCB API/src/migrations/"
 *
 * then start the API (or `npm run migration:run`). See docs/EMAIL_EVENT_ASSIGNMENTS.md §5 for the full steps and the review of this file. The API does
 * not depend on it: a missing assignment row means "the event's built-in template, switched on"; against a database without the three `task_run_logs`
 * columns, TaskRunLogService records every run through an explicit column list (and logs it once) and the Background Jobs list never selects them
 * (on a development machine, `synchronize` creates both anyway).
 *
 * Dynamic e-mail event assignment.
 *
 *   1. Creates `email_event_bindings` — one row per e-mail event saying which template KEY the event sends and whether it is switched on — and
 *      writes the initial rows: every event that sends today, assigned to the built-in template it has always used, switched on. So running
 *      this migration changes NOTHING about which e-mail any workflow sends. (Rows for events added to the catalogue later are written by the
 *      API on start; a missing row means "the built-in default, on" in any case.)
 *   2. Adds three nullable columns to `task_run_logs` — `event_code`, `template_key`, `outcome` — and an index on (`event_code`, `started_at`),
 *      so every e-mail attempt records WHICH event it was for, WHICH template was used and how it ended (sent / failed / skipped). The Event
 *      Assignments screen reads its "sent / failed in the last 24 hours" counts from them. Existing rows keep NULL in all three.
 *
 * The tables the e-mail templates already live in are untouched. The built-in templates of the four messages that used to be built in code
 * (customer activation, customer activation with a Security Deposit, approval overdue, approval escalated) are NOT written here: like every
 * other built-in template they are written by the API on its first start (EmailTemplateService.ensureDefaults), which never overwrites an edit.
 *
 * Idempotent against re-running, and safe on a fresh database: migrations run before `synchronize` (development only), so when `task_run_logs` does
 * not exist yet this migration skips it (`synchronize` creates it with the new columns from the entity) and only creates its own table.
 *
 * down() drops `email_event_bindings` only while no administrator has changed an assignment (`updated_by IS NULL` on every row — the rows the
 * migration and the first start wrote can always be rebuilt), and drops the `task_run_logs` columns only while none of them holds a value.
 */
export class AddEmailEventBindings1799100000000 implements MigrationInterface {
    name = 'AddEmailEventBindings1799100000000'

    /** The events that send today and the built-in template each has always used. A frozen copy: the catalogue may change, this history may not. */
    static readonly INITIAL_BINDINGS: ReadonlyArray<readonly [eventCode: string, templateKey: string]> = [
        ['STAFF_INVITED', 'STAFF_INVITATION'],
        ['CUSTOMER_INVITED', 'CUSTOMER_INVITATION'],
        ['CUSTOMER_DEPOSIT_INVITED', 'CUSTOMER_DEPOSIT_INVITATION'],
        ['INVITATION_RESENT', 'INVITATION_RESENT'],
        ['INVITATION_EXPIRED', 'INVITATION_EXPIRED'],
        ['ACCOUNT_ACTIVATED', 'ACCOUNT_ACTIVATED'],
        ['PASSWORD_RECOVERY_REQUESTED', 'PASSWORD_RECOVERY'],
        ['CUSTOMER_ACTIVATION_LINK', 'CUSTOMER_ACTIVATION'],
        ['CUSTOMER_DEPOSIT_PAYMENT_LINK', 'CUSTOMER_SECURITY_DEPOSIT'],
        ['WORKFLOW_SLA_BREACHED', 'WORKFLOW_SLA_BREACH'],
        ['WORKFLOW_ESCALATED', 'WORKFLOW_ESCALATION'],
    ]

    private async hasIndex(queryRunner: QueryRunner, table: string, index: string): Promise<boolean> {
        const rows = await queryRunner.query(
            `SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?`,
            [table, index],
        );
        return rows.length > 0;
    }

    public async up(queryRunner: QueryRunner): Promise<void> {
        if (!(await queryRunner.hasTable('email_event_bindings'))) {
            await queryRunner.query(`
                CREATE TABLE \`email_event_bindings\` (
                    \`id\` int NOT NULL AUTO_INCREMENT,
                    \`event_code\` varchar(80) NOT NULL,
                    \`template_key\` varchar(60) NOT NULL,
                    \`is_enabled\` tinyint NOT NULL DEFAULT 1,
                    \`updated_by\` int NULL,
                    \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
                    \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
                    UNIQUE INDEX \`UQ_email_event_bindings_event_code\` (\`event_code\`),
                    PRIMARY KEY (\`id\`)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            `);
        }

        // INSERT IGNORE on the unique event_code: a row an earlier run (or the API's own first start) already wrote is never touched.
        for (const [eventCode, templateKey] of AddEmailEventBindings1799100000000.INITIAL_BINDINGS) {
            await queryRunner.query(`INSERT IGNORE INTO \`email_event_bindings\` (\`event_code\`, \`template_key\`, \`is_enabled\`) VALUES (?, ?, 1)`, [eventCode, templateKey]);
        }

        if (await queryRunner.hasTable('task_run_logs')) {
            const additions: Array<[column: string, definition: string]> = [
                ['event_code', 'varchar(80) NULL'],
                ['template_key', 'varchar(60) NULL'],
                ['outcome', 'varchar(20) NULL'],
            ];
            for (const [column, definition] of additions) {
                if (!(await queryRunner.hasColumn('task_run_logs', column))) {
                    await queryRunner.query(`ALTER TABLE \`task_run_logs\` ADD \`${column}\` ${definition}`);
                }
            }
            if (!(await this.hasIndex(queryRunner, 'task_run_logs', 'IDX_task_run_logs_event_code_started_at'))) {
                await queryRunner.query(`CREATE INDEX \`IDX_task_run_logs_event_code_started_at\` ON \`task_run_logs\` (\`event_code\`, \`started_at\`)`);
            }
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        if (await queryRunner.hasTable('email_event_bindings')) {
            const [{ changed }] = await queryRunner.query(`SELECT COUNT(*) AS changed FROM \`email_event_bindings\` WHERE \`updated_by\` IS NOT NULL`);
            if (Number(changed) > 0) {
                throw new Error(`Refusing to drop \`email_event_bindings\`: an administrator has changed ${changed} assignment(s). Export or reset them deliberately first.`);
            }
        }

        if (await queryRunner.hasTable('task_run_logs')) {
            const present: string[] = [];
            for (const column of ['event_code', 'template_key', 'outcome']) {
                if (await queryRunner.hasColumn('task_run_logs', column)) present.push(column);
            }
            if (present.length > 0) {
                const condition = present.map((column) => `\`${column}\` IS NOT NULL`).join(' OR ');
                const [{ used }] = await queryRunner.query(`SELECT COUNT(*) AS used FROM \`task_run_logs\` WHERE ${condition}`);
                if (Number(used) > 0) {
                    throw new Error(`Refusing to drop the task_run_logs columns ${present.join(', ')}: ${used} row(s) hold a value. Export or clear them deliberately first.`);
                }
            }
            if (await this.hasIndex(queryRunner, 'task_run_logs', 'IDX_task_run_logs_event_code_started_at')) {
                await queryRunner.query(`DROP INDEX \`IDX_task_run_logs_event_code_started_at\` ON \`task_run_logs\``);
            }
            for (const column of present) {
                await queryRunner.query(`ALTER TABLE \`task_run_logs\` DROP COLUMN \`${column}\``);
            }
        }

        if (await queryRunner.hasTable('email_event_bindings')) {
            await queryRunner.query(`DROP TABLE \`email_event_bindings\``);
        }
    }
}
