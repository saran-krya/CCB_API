import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Editable security policy (audit finding "Add editable security policies", Phase 5). Settings > System > Security
 * (CCB_WEB SystemSecurityOverview.tsx) showed the password / lockout / rate-limit / refresh-token-lifetime policy
 * read-only, sourced only from environment variables and hardcoded constants
 * (src/common/validators/strong-password.validator.ts, src/auth/login-attempts.service.ts,
 * src/common/security/throttle-settings.ts, REFRESH_TOKEN_EXPIRES_IN) — the only way to change any of it was an
 * env-var change and a redeploy.
 *
 *   security_policy_settings   a SINGLETON row (id is always 1 — enforced by the application, the same convention
 *                              this schema already relies on elsewhere rather than a CHECK constraint). Every
 *                              column is nullable; NULL means "no override — the existing env/code default still
 *                              applies", so a fresh install, or one that runs this migration but never opens the
 *                              new screen, behaves byte-for-byte as it did before this migration. Only a
 *                              SUPER_ADMIN may write it (SecurityPolicyController, @Roles(SUPER_ADMIN) — the same
 *                              simple gate Phase 2/4 used for every other sensitive admin action, not a delegable
 *                              permission code); every value is bounded to a sane floor/ceiling in
 *                              SecurityPolicyService before it is ever written (security-policy.constants.ts) —
 *                              this table can make the enforced policy STRICTER or relax it within that safe
 *                              range, never disable it. `updated_by`/`updated_at` record who last changed it; the
 *                              change itself is also written to the audit trail (AuditService, like every other
 *                              administrator action), not only to these two columns.
 *
 * Idempotent against re-running (checks the table first), like this project's other hand-authored migrations.
 * down() drops the table only while it holds no row an administrator has actually set, so rolling back can never
 * silently discard a deliberately-configured policy override.
 */
export class AddSecurityPolicySettings1797000000000 implements MigrationInterface {
    name = 'AddSecurityPolicySettings1797000000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        if (await queryRunner.hasTable('security_policy_settings')) return;

        await queryRunner.query(`
            CREATE TABLE \`security_policy_settings\` (
                \`id\` int NOT NULL,
                \`password_min_length\` int NULL,
                \`password_required_character_classes\` int NULL,
                \`lockout_max_failed_per_account\` int NULL,
                \`lockout_max_failed_per_ip\` int NULL,
                \`lockout_window_minutes\` int NULL,
                \`sign_in_rate_limit_max_attempts\` int NULL,
                \`sign_in_rate_limit_window_seconds\` int NULL,
                \`refresh_token_lifetime_seconds\` int NULL,
                \`updated_by\` int NULL,
                \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
                PRIMARY KEY (\`id\`)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        if (!(await queryRunner.hasTable('security_policy_settings'))) return;

        const [{ row_count }] = await queryRunner.query('SELECT COUNT(*) AS row_count FROM `security_policy_settings`');
        if (Number(row_count) > 0) {
            throw new Error(`Refusing to drop \`security_policy_settings\`: it holds ${row_count} row(s) — an administrator has set a policy override. Export or remove it deliberately first.`);
        }
        await queryRunner.query('DROP TABLE `security_policy_settings`');
    }
}
