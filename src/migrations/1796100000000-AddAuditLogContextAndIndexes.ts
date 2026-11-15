import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Phase 4 ("audit, database and performance") — closes three concrete gaps in `audit_logs`:
 *
 *   1. `ip_address` (varchar(45) NULL — long enough for an IPv6 literal, same width as
 *      `user_login_history.ip_address`/`user_devices.ip_address`) and `user_agent` (text NULL — same
 *      type as `user_devices.user_agent`, since a User-Agent string has no fixed sane maximum) — the
 *      request context `AuditService.record()` now captures ambiently via `RequestContextService`
 *      (src/common/context/request-context.ts) for every row, when a request is in flight.
 *   2. `IDX_audit_logs_created_at` on `(created_at)` — the unfiltered/"recent activity" read path
 *      (`AuditLogQueryService.recent()`, and `list()` with no `moduleName` filter) sorts purely by
 *      `created_at DESC` and had nothing to use: the existing `(module_name, entity_id, created_at)`
 *      composite index is useless for a sort whose query does not constrain `module_name`, its
 *      leading column. InnoDB appends the primary key to every secondary index automatically, so this
 *      one index also serves the code's `ORDER BY created_at DESC, id DESC` tie-break without needing
 *      `id` added to the key explicitly.
 *   3. `IDX_audit_logs_performed_by_created_at` on `(performed_by, created_at)` and
 *      `IDX_audit_logs_action_created_at` on `(action, created_at)` — `AuditLogQueryService.list()`
 *      filters on `performed_by` and `action` independently of `moduleName` (audit-log-query.service.ts,
 *      `applyFilters`), neither of which the existing composite index's leading `module_name` column
 *      can serve. Three new indexes in total (the ip/user-agent columns need none of their own) —
 *      deliberately not more, since every audited action in this codebase writes exactly one
 *      `audit_logs` row and each extra index is one more B-tree to maintain on every single insert.
 *
 * Trigger safety: `audit_logs` already carries the H3 append-only triggers
 * (`1795700000000-AddAuditLogsAppendOnlyTrigger`: `BEFORE UPDATE`/`BEFORE DELETE`, each unconditionally
 * `SIGNAL`-ing to refuse the statement). Confirmed by re-reading that migration before writing this one:
 * both triggers fire only for an UPDATE or DELETE statement actually modifying an existing row. `ALTER
 * TABLE ... ADD COLUMN` / `ADD INDEX` is DDL — it rewrites the table's schema, never executes as a
 * row-level UPDATE or DELETE against the existing data — so neither trigger fires and neither one needs
 * to be touched (dropped, disabled, or otherwise) for this migration to run. The columns added here are
 * backfilled implicitly as NULL for every pre-existing row, which is not an UPDATE statement either (it
 * is simply how MySQL materialises a new nullable column), so this stays true even on a table that
 * already holds history.
 *
 * Idempotent against re-running (checks each column/index first via `hasColumn`/`information_schema`,
 * the same technique `AddSessionTableCompositeIndexes` uses), like this project's other hand-authored
 * migrations. down() drops only what this migration added — the two columns (discarding any IP/user-agent
 * values captured in the meantime; this is forensic metadata, not state the application depends on to
 * function) and the three indexes — and never touches the append-only triggers, the existing composite
 * index, or any row.
 */
export class AddAuditLogContextAndIndexes1796100000000 implements MigrationInterface {
    name = 'AddAuditLogContextAndIndexes1796100000000'

    private readonly createdAtIndex = 'IDX_audit_logs_created_at';
    private readonly performedByCreatedAtIndex = 'IDX_audit_logs_performed_by_created_at';
    private readonly actionCreatedAtIndex = 'IDX_audit_logs_action_created_at';

    /** QueryRunner has no `hasIndex`, so check information_schema directly — the same technique
     *  AddSessionTableCompositeIndexes/AddPrincipalTypeToAuthTables use. */
    private async hasIndex(queryRunner: QueryRunner, table: string, indexName: string): Promise<boolean> {
        const rows = await queryRunner.query(
            `SELECT 1 FROM information_schema.STATISTICS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
            [table, indexName],
        );
        return rows.length > 0;
    }

    public async up(queryRunner: QueryRunner): Promise<void> {
        if (!(await queryRunner.hasTable('audit_logs'))) return; // fresh install: `synchronize` creates it already carrying these, see AddSessionTableCompositeIndexes's own note on this

        if (!(await queryRunner.hasColumn('audit_logs', 'ip_address'))) {
            await queryRunner.query('ALTER TABLE `audit_logs` ADD COLUMN `ip_address` varchar(45) NULL');
        }
        if (!(await queryRunner.hasColumn('audit_logs', 'user_agent'))) {
            await queryRunner.query('ALTER TABLE `audit_logs` ADD COLUMN `user_agent` text NULL');
        }

        if (!(await this.hasIndex(queryRunner, 'audit_logs', this.createdAtIndex))) {
            await queryRunner.query(`ALTER TABLE \`audit_logs\` ADD INDEX \`${this.createdAtIndex}\` (\`created_at\`)`);
        }
        if (!(await this.hasIndex(queryRunner, 'audit_logs', this.performedByCreatedAtIndex))) {
            await queryRunner.query(
                `ALTER TABLE \`audit_logs\` ADD INDEX \`${this.performedByCreatedAtIndex}\` (\`performed_by\`, \`created_at\`)`,
            );
        }
        if (!(await this.hasIndex(queryRunner, 'audit_logs', this.actionCreatedAtIndex))) {
            await queryRunner.query(
                `ALTER TABLE \`audit_logs\` ADD INDEX \`${this.actionCreatedAtIndex}\` (\`action\`, \`created_at\`)`,
            );
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        if (!(await queryRunner.hasTable('audit_logs'))) return;

        for (const indexName of [this.actionCreatedAtIndex, this.performedByCreatedAtIndex, this.createdAtIndex]) {
            if (await this.hasIndex(queryRunner, 'audit_logs', indexName)) {
                await queryRunner.query(`ALTER TABLE \`audit_logs\` DROP INDEX \`${indexName}\``);
            }
        }
        for (const column of ['user_agent', 'ip_address']) {
            if (await queryRunner.hasColumn('audit_logs', column)) {
                await queryRunner.query(`ALTER TABLE \`audit_logs\` DROP COLUMN \`${column}\``);
            }
        }
    }
}
