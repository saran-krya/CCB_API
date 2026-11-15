import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Phase 5 — "Add company branding, logo, and favicon configuration" for the APPLICATION itself (the sign-in page, the browser tab/title,
 * the admin console header) — NOT outgoing e-mail branding, which already has its own settings via SYSTEM attributes (see the
 * email-template module / email-branding.ts — a separate, already-working system, untouched by this migration).
 *
 *   app_branding_settings   always at most one row (id = 1, enforced by AppBrandingService, not the database — the same convention
 *                           already used elsewhere in this codebase for single-row settings). company_name, logo_url, favicon_url are
 *                           all nullable, with no database-level default: null means "untouched, use the built-in default"
 *                           (DEFAULT_APP_COMPANY_NAME etc., resolved in app-branding.ts), so an installation that never visits this
 *                           screen — including one where this migration has not even run yet — keeps exactly today's hardcoded
 *                           appearance. updated_by/created_at/updated_at mirror the audit columns already on email_templates.
 *
 * Idempotent against re-running (checks the table first), like this project's other hand-authored migrations. down() drops the table
 * only while it is empty, the same rule CreateAccountInvitationsAndEmailTemplates and AddPasswordRecoveryTokens apply to theirs.
 */
export class AddAppBrandingSettings1797200000000 implements MigrationInterface {
    name = 'AddAppBrandingSettings1797200000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        if (await queryRunner.hasTable('app_branding_settings')) return;

        await queryRunner.query(`
            CREATE TABLE \`app_branding_settings\` (
                \`id\` int NOT NULL,
                \`company_name\` varchar(120) NULL,
                \`logo_url\` varchar(500) NULL,
                \`favicon_url\` varchar(500) NULL,
                \`updated_by\` int NULL,
                \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
                \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
                PRIMARY KEY (\`id\`)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        if (!(await queryRunner.hasTable('app_branding_settings'))) return;

        const [{ row_count }] = await queryRunner.query('SELECT COUNT(*) AS row_count FROM `app_branding_settings`');
        if (Number(row_count) > 0) {
            throw new Error(`Refusing to drop \`app_branding_settings\`: it holds ${row_count} row(s). Export or remove them deliberately first.`);
        }
        await queryRunner.query('DROP TABLE `app_branding_settings`');
    }
}
