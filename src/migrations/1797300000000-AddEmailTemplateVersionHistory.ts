import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Creates `email_template_versions` (Phase 5 — "Add email template version history and management").
 *
 * `EmailTemplateService.update()` (and `.resetToDefault()`/`.restoreVersion()`) used to overwrite a template's
 * subject/body with `this.templates.save(template)` directly: the previous content was gone the instant it was
 * saved, with no way back. The ordinary `audit_logs` row this module already writes on every change does not
 * help here — it records WHICH fields changed (`changedFields: string[]`), never the old subject/body text
 * itself, so it was never a real content history, only a forensic "something changed" trail.
 *
 * This table holds a full subject/body/name/isActive snapshot of a template as it stood immediately BEFORE each
 * overwrite — one row per edit, `version_number` sequential per template starting at 1 — written inside the SAME
 * transaction as the overwrite it precedes (see EmailTemplateService.snapshotVersion), so a failure partway
 * through an update can never commit an overwrite without its snapshot, or a snapshot without its overwrite.
 * Restoring a past version does not delete or rewrite anything here: it snapshots the about-to-be-replaced
 * current content as yet another new version first, so "restore" is always a forward-moving action, never a
 * destructive one — the same append-only, never-updated-or-deleted convention `audit_logs` already uses
 * (see H3 in docs/AUDIT_REMEDIATION_TRACKER.md).
 *
 * `template_id` carries a real foreign key to `email_templates(id)` ON DELETE CASCADE — unlike
 * `account_invitations` (1795600000000), there is only one kind of parent here, so the principal_type/
 * principal_id workaround that table uses does not apply. The FK is added without an explicit constraint name
 * (same convention as AddWorkflowOrchestrationTables' `addFkIfMissing`): MySQL names it itself, which avoids a
 * collision with whatever name TypeORM's `synchronize: true` (dev-only) would generate for the entity's own
 * `@ManyToOne` on a fresh database.
 *
 * Idempotent against re-running (checks the table, then the FK, before creating either), like this project's
 * other hand-authored migrations. down() drops the table only while it is empty — exactly like
 * `email_templates` itself (1795600000000) — so rolling back can never destroy real version history.
 */
export class AddEmailTemplateVersionHistory1797300000000 implements MigrationInterface {
    name = 'AddEmailTemplateVersionHistory1797300000000'

    private async hasForeignKey(queryRunner: QueryRunner, table: string, column: string, referencedTable: string): Promise<boolean> {
        const rows = await queryRunner.query(
            `SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? AND REFERENCED_TABLE_NAME = ?`,
            [table, column, referencedTable],
        );
        return rows.length > 0;
    }

    public async up(queryRunner: QueryRunner): Promise<void> {
        // Fresh install: migrations run before `synchronize: true` does (see 1788342228029's own comment for
        // the confirmed cold-start evidence), so neither `email_templates` nor `email_template_versions` exists
        // yet. Safe to skip: `synchronize` creates both immediately after migrations finish, already carrying
        // this table's FK and unique index from the entities' own decorators.
        if (!(await queryRunner.hasTable('email_templates'))) return;

        if (!(await queryRunner.hasTable('email_template_versions'))) {
            await queryRunner.query(`
                CREATE TABLE \`email_template_versions\` (
                    \`id\` int NOT NULL AUTO_INCREMENT,
                    \`template_id\` int NOT NULL,
                    \`version_number\` int NOT NULL,
                    \`name\` varchar(120) NOT NULL,
                    \`subject\` varchar(300) NOT NULL,
                    \`body_html\` mediumtext NOT NULL,
                    \`body_text\` mediumtext NULL,
                    \`is_active\` tinyint NOT NULL,
                    \`performed_by\` int NULL,
                    \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
                    UNIQUE INDEX \`UQ_email_template_versions_template_version\` (\`template_id\`, \`version_number\`),
                    PRIMARY KEY (\`id\`)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            `);
        }

        if (!(await this.hasForeignKey(queryRunner, 'email_template_versions', 'template_id', 'email_templates'))) {
            await queryRunner.query(
                `ALTER TABLE \`email_template_versions\` ADD FOREIGN KEY (\`template_id\`) REFERENCES \`email_templates\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION`,
            );
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        if (!(await queryRunner.hasTable('email_template_versions'))) return;

        const [{ row_count }] = await queryRunner.query(`SELECT COUNT(*) AS row_count FROM \`email_template_versions\``);
        if (Number(row_count) > 0) {
            throw new Error(`Refusing to drop \`email_template_versions\`: it holds ${row_count} row(s). Export or remove them deliberately first.`);
        }
        await queryRunner.query(`DROP TABLE \`email_template_versions\``);
    }
}
