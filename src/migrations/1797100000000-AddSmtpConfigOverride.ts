import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Phase 5 ("Add SMTP/mail server configuration in Platform Settings"): an OPTIONAL database-backed override
 * for the SMTP settings `MailService` otherwise reads only from the environment (`SMTP_HOST`/`SMTP_PORT`/
 * `SMTP_USER`/`SMTP_PASSWORD`/`SMTP_FROM`). See `../mail/entities/smtp-config.entity.ts` for the full column
 * doc and `../mail/smtp-config.service.ts` for the fallback behaviour.
 *
 *   smtp_config   at most one row, always id = 1 (application-enforced, like the "one fixed id" convention
 *                 already used elsewhere in this codebase for other singleton rows — no DB-level CHECK, the
 *                 service simply never reads or writes any other id). Every column besides id/timestamps is
 *                 nullable: null means "fall back to the environment variable for this field", independently
 *                 per field, so a partial override (e.g. host only) is fully supported. `password_encrypted`
 *                 holds the SMTP password AES-256-GCM-encrypted (the same at-rest recipe already used for
 *                 `users.mfa_secret_encrypted` — see `common/utils/encryption.util.ts`), never plaintext, and
 *                 is never returned to any client (`SmtpConfig.passwordEncrypted` is `select: false`; the API
 *                 only ever exposes a `passwordSet` boolean). The table starts EMPTY on a fresh migration —
 *                 no row is seeded — so an installation that upgrades and never opens the new Platform
 *                 Settings screen has no override at all, and `MailService` behaves exactly as it did before
 *                 this migration (zero behaviour change by default).
 *
 * Idempotent against re-running (checks the table first), like this project's other hand-authored migrations
 * (see e.g. 1795900000000-AddPasswordRecoveryTokens). down() drops the table only while it is empty, so
 * rolling back can never silently destroy a configured override.
 */
export class AddSmtpConfigOverride1797100000000 implements MigrationInterface {
    name = 'AddSmtpConfigOverride1797100000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        if (await queryRunner.hasTable('smtp_config')) return;

        await queryRunner.query(`
            CREATE TABLE \`smtp_config\` (
                \`id\` tinyint NOT NULL,
                \`host\` varchar(255) NULL,
                \`port\` int NULL,
                \`smtp_user\` varchar(255) NULL,
                \`password_encrypted\` text NULL,
                \`from_address\` varchar(255) NULL,
                \`updated_by\` int NULL,
                \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
                \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
                PRIMARY KEY (\`id\`)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        if (!(await queryRunner.hasTable('smtp_config'))) return;

        const [{ row_count }] = await queryRunner.query('SELECT COUNT(*) AS row_count FROM `smtp_config`');
        if (Number(row_count) > 0) {
            throw new Error(`Refusing to drop \`smtp_config\`: it holds ${row_count} row(s). Export or remove them deliberately first.`);
        }
        await queryRunner.query('DROP TABLE `smtp_config`');
    }
}
