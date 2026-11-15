import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * MFA/2FA (audit finding X1), staff accounts only (`users` — Customer accounts have no MFA; the finding is
 * "especially for SUPER_ADMIN", a staff-only role). Four additive columns on `users`:
 *
 *   mfa_enabled               false until the user PROVES possession of the secret by entering a real code
 *                             (MfaService.confirmEnrollment) — never flips true at the start of enrollment.
 *   mfa_secret_encrypted      the TOTP seed, AES-256-GCM encrypted at rest (common/utils/encryption.util.ts) —
 *                             never stored in the clear, unlike a password it genuinely needs to be DECRYPTED to
 *                             check a code, so it is encrypted rather than hashed. Set at the START of
 *                             enrollment (while mfa_enabled is still false) and left as the active secret once
 *                             confirmed; a user who abandons enrollment just leaves an inert value here that
 *                             nothing reads until mfa_enabled is true, and starting enrollment again overwrites it.
 *   mfa_recovery_codes        JSON array of {hash, usedAt}: single-use codes (same "store only the hash"
 *                             recipe as every other secret token in this codebase), shown to the user ONCE at
 *                             enrollment, for when their authenticator device is lost.
 *   mfa_enrolled_at           when mfa_enabled last flipped true — shown in Active Sessions-style "security
 *                             credentials" screens, same idea as password_updated_at.
 *
 * Also creates `mfa_login_challenges`: the second step of a sign-in once a password is verified for an MFA
 * account. One row per in-progress challenge — id, user_id (users.id; no FK, same convention as
 * refresh_tokens/account_invitations in this project), a SHA-256 token_hash (the raw token lives only in the
 * response to the first login call, same recipe as every other opaque token here), remember_me (the "Remember
 * me" choice from that first call, carried across to the token issued once the code is verified — the same
 * fact refresh_tokens.remember_me carries across a refresh), expires_at (short-lived — minutes, not the
 * session timeout) and attempts (capped inside MfaService, independent of and in addition to the account-wide
 * sign-in lock-out). Deleted outright on success OR once attempts are exhausted — never updated in place
 * (attempts is the one exception: incremented in place until the cap, see MfaService) — so there is nothing
 * here for a future retention job to need beyond an ordinary `DELETE WHERE expires_at < NOW()` sweep (Phase 4).
 *
 * Idempotent against re-running (checks each column/table first), like this project's other hand-authored
 * migrations. down() drops only what it added; no existing column or row is touched.
 */
export class AddMfaToUsers1795800000000 implements MigrationInterface {
    name = 'AddMfaToUsers1795800000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        if (!(await queryRunner.hasColumn('users', 'mfa_enabled'))) {
            await queryRunner.query('ALTER TABLE `users` ADD COLUMN `mfa_enabled` tinyint NOT NULL DEFAULT 0');
        }
        if (!(await queryRunner.hasColumn('users', 'mfa_secret_encrypted'))) {
            await queryRunner.query('ALTER TABLE `users` ADD COLUMN `mfa_secret_encrypted` text NULL');
        }
        if (!(await queryRunner.hasColumn('users', 'mfa_recovery_codes'))) {
            await queryRunner.query('ALTER TABLE `users` ADD COLUMN `mfa_recovery_codes` json NULL');
        }
        if (!(await queryRunner.hasColumn('users', 'mfa_enrolled_at'))) {
            await queryRunner.query('ALTER TABLE `users` ADD COLUMN `mfa_enrolled_at` datetime(6) NULL');
        }

        if (!(await queryRunner.hasTable('mfa_login_challenges'))) {
            await queryRunner.query(`
                CREATE TABLE \`mfa_login_challenges\` (
                    \`id\` int NOT NULL AUTO_INCREMENT,
                    \`user_id\` int NOT NULL,
                    \`token_hash\` char(64) NOT NULL,
                    \`attempts\` int NOT NULL DEFAULT 0,
                    \`remember_me\` tinyint NOT NULL DEFAULT 0,
                    \`expires_at\` datetime(6) NOT NULL,
                    \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
                    UNIQUE INDEX \`UQ_mfa_login_challenges_token_hash\` (\`token_hash\`),
                    INDEX \`IDX_mfa_login_challenges_user_id\` (\`user_id\`),
                    PRIMARY KEY (\`id\`)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            `);
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        if (await queryRunner.hasTable('mfa_login_challenges')) {
            await queryRunner.query('DROP TABLE `mfa_login_challenges`');
        }
        for (const column of ['mfa_enrolled_at', 'mfa_recovery_codes', 'mfa_secret_encrypted', 'mfa_enabled']) {
            if (await queryRunner.hasColumn('users', column)) {
                await queryRunner.query(`ALTER TABLE \`users\` DROP COLUMN \`${column}\``);
            }
        }
    }
}
