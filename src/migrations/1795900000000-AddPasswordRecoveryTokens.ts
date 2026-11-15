import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Self-service "forgot password" (audit finding X2), for both principal kinds (staff and customer — the two
 * independent id spaces already used by refresh_tokens/account_invitations, told apart the same way:
 * principal_type + principal_id, never one bare id).
 *
 *   password_recovery_tokens   one row per in-flight recovery request. id, principal_type, principal_id
 *                              (users.id or customers.id — no FK, same convention as every other table here),
 *                              a SHA-256 token_hash (the raw token exists only in the e-mailed link, never
 *                              logged or audited — the same recipe as account_invitations/mfa_login_challenges),
 *                              expires_at (1 hour — shorter than an invitation's 24h: this is a self-triggered
 *                              action the requester is expected to act on immediately), created_at. At most one
 *                              active token per account: requesting again replaces the earlier one (deleted by
 *                              the service, the same way an invitation re-send invalidates the previous link).
 *                              Deleted outright on use — never updated in place — so there is nothing here for
 *                              a future retention job to need beyond an ordinary `DELETE WHERE expires_at < NOW()`
 *                              sweep (Phase 4), the same as mfa_login_challenges.
 *
 * Idempotent against re-running (checks the table first), like this project's other hand-authored migrations.
 * down() drops the table only while it is empty, so rolling back can never destroy an in-flight recovery
 * request silently (the same rule CreateAccountInvitationsAndEmailTemplates applies to its own two tables).
 */
export class AddPasswordRecoveryTokens1795900000000 implements MigrationInterface {
    name = 'AddPasswordRecoveryTokens1795900000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        if (await queryRunner.hasTable('password_recovery_tokens')) return;

        await queryRunner.query(`
            CREATE TABLE \`password_recovery_tokens\` (
                \`id\` int NOT NULL AUTO_INCREMENT,
                \`principal_type\` varchar(10) NOT NULL,
                \`principal_id\` int NOT NULL,
                \`token_hash\` char(64) NOT NULL,
                \`expires_at\` datetime(6) NOT NULL,
                \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
                UNIQUE INDEX \`UQ_password_recovery_tokens_token_hash\` (\`token_hash\`),
                INDEX \`IDX_password_recovery_tokens_principal\` (\`principal_type\`, \`principal_id\`),
                PRIMARY KEY (\`id\`)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        if (!(await queryRunner.hasTable('password_recovery_tokens'))) return;

        const [{ row_count }] = await queryRunner.query('SELECT COUNT(*) AS row_count FROM `password_recovery_tokens`');
        if (Number(row_count) > 0) {
            throw new Error(`Refusing to drop \`password_recovery_tokens\`: it holds ${row_count} row(s). Export or remove them deliberately first.`);
        }
        await queryRunner.query('DROP TABLE `password_recovery_tokens`');
    }
}
