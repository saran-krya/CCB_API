import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * STAGED, NOT APPLIED. This file sits in `src/migrations-pending/` on purpose (like the other staged migrations): the migration loader reads `src/migrations/`, and a file there is run against the
 * database the next time the API starts (DB_MIGRATIONS_RUN defaults to true) — including a developer's `nest start --watch`. Nothing in the application requires it; to promote it:
 *
 *     move "CCB API/src/migrations-pending/1799400000000-AddEmailTemplateScope.ts" "CCB API/src/migrations/"
 *
 * then start the API (or `npm run migration:run`).
 *
 * Adds `email_templates.scope` — the administration area a template belongs to: 'SYSTEM' or 'BUSINESS' (docs/EMAIL_ARCHITECTURE.md). It is what lets a NEW custom template be stamped with the area of the
 * administrator who creates it, so that neither area can list, open or edit the other's.
 *
 * What it does — and does not do:
 *   - ADDS one nullable VARCHAR(10) column and an index. Nothing is deleted, no row is updated, no id, content, version or event binding is touched.
 *   - It does NOT classify any row. The built-in templates are classified by the API itself at its next start, from the events that send them (the only reliable evidence: EmailTemplateScopeService
 *     .backfillBuiltIns, idempotent); a custom template that no event uses stays NULL — its area cannot be proved, so it is never guessed. A NULL template is kept but listed in neither area; the
 *     read-only query below shows them, and docs/EMAIL_ARCHITECTURE.md says how to classify one on purpose.
 *
 *     SELECT id, template_key, locale, name, is_system, updated_by FROM email_templates WHERE scope IS NULL AND is_system = 0;
 *
 * Reversible: `down` drops the index and the column (the scope is then derived again from the events, exactly as before).
 */
export class AddEmailTemplateScope1799400000000 implements MigrationInterface {
  name = "AddEmailTemplateScope1799400000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasColumn(queryRunner))) {
      await queryRunner.query("ALTER TABLE `email_templates` ADD COLUMN `scope` varchar(10) NULL");
    }
    if (!(await this.hasIndex(queryRunner))) {
      await queryRunner.query("CREATE INDEX `IDX_email_templates_scope` ON `email_templates` (`scope`)");
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (await this.hasIndex(queryRunner)) await queryRunner.query("DROP INDEX `IDX_email_templates_scope` ON `email_templates`");
    if (await this.hasColumn(queryRunner)) await queryRunner.query("ALTER TABLE `email_templates` DROP COLUMN `scope`");
  }

  private async hasColumn(queryRunner: QueryRunner): Promise<boolean> {
    const rows: unknown[] = await queryRunner.query("SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'email_templates' AND column_name = 'scope' LIMIT 1");
    return rows.length > 0;
  }

  private async hasIndex(queryRunner: QueryRunner): Promise<boolean> {
    const rows: unknown[] = await queryRunner.query("SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'email_templates' AND index_name = 'IDX_email_templates_scope' LIMIT 1");
    return rows.length > 0;
  }
}
