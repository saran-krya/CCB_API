import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Password-history / reuse-prevention for staff accounts (audit finding USR-1). `password_history` — one row
 * per password a `users` account used to have, written the moment a change replaces it (never the new hash) by
 * every staff password-set path (AuthService.changePassword / adminResetPassword, PasswordRecoveryService.
 * resetPassword — see PasswordHistoryService, src/auth/password-history.service.ts, the one place these writes
 * and their pruning happen). AuthService.assertPasswordIsNew then rejects a new password matching any of an
 * account's last 5 rows here, on top of its existing check against the CURRENT hash.
 *
 * Purely additive: one new table, no change to any existing one, no data loss possible. A real FK to
 * `users(id)` ON DELETE CASCADE (same convention as AddUserRolesTable1790840061000's own FKs to `users`) means a
 * hard-deleted user's history disappears with it automatically. Customer accounts have no equivalent row here —
 * this feature is staff-only (see the entity's own doc comment).
 *
 * Idempotent against re-running (checks the table first), like this project's other hand-authored migrations.
 * down() drops the table only while it is empty, so rolling back can never destroy real history silently (the
 * same rule AddPasswordRecoveryTokens1795900000000 / AddTaskRunLog1797400000000 apply to their own tables).
 */
export class AddPasswordHistory1797600000000 implements MigrationInterface {
    name = 'AddPasswordHistory1797600000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        // Fresh install: `users` doesn't exist yet before `synchronize: true` creates it (see
        // AddUserRolesTable1790840061000's own comment for the confirmed cold-start evidence) — nothing to
        // reference yet, and synchronize creates this table itself from the PasswordHistory entity right after.
        if (!(await queryRunner.hasTable('users'))) return;
        if (await queryRunner.hasTable('password_history')) return;

        await queryRunner.query(`
            CREATE TABLE \`password_history\` (
                \`id\` int NOT NULL AUTO_INCREMENT,
                \`user_id\` int NOT NULL,
                \`password_hash\` varchar(255) NOT NULL,
                \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
                INDEX \`IDX_password_history_user_id\` (\`user_id\`),
                PRIMARY KEY (\`id\`),
                FOREIGN KEY (\`user_id\`) REFERENCES \`users\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        if (!(await queryRunner.hasTable('password_history'))) return;

        const [{ row_count }] = await queryRunner.query('SELECT COUNT(*) AS row_count FROM `password_history`');
        if (Number(row_count) > 0) {
            throw new Error(`Refusing to drop \`password_history\`: it holds ${row_count} row(s). Export or remove them deliberately first.`);
        }
        await queryRunner.query('DROP TABLE `password_history`');
    }
}
