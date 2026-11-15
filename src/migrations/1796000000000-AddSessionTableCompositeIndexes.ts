import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Composite index `(principal_type, user_id)` on `refresh_tokens` and `user_login_history` (Phase 4 —
 * "add missing database indexes where required").
 *
 * Both tables carry the same invariant documented on RefreshToken.principalType / UserLoginHistory.principalType:
 * `user_id` alone is NOT globally unique — it's a `users.id` when principalType is 'staff' and a `customers.id`
 * when 'customer', two entirely independent id spaces that can and do collide. Every real query against either
 * table already filters on BOTH columns together (session-revocation.ts's findLiveFamilies/revokeUserSessions/
 * closeEndedSessions — run on every logout, logout-everywhere, password change and account deactivation), but
 * until now neither table had an index covering that filter: refresh_tokens only had a unique index on
 * `token_hash` and a plain one on `family`, and user_login_history only had a plain one on `user_id`. Both hot
 * paths were doing a full table scan (filtered further down to `user_id` via the lone single-column index on
 * user_login_history, then rechecking principal_type row-by-row) instead of a direct index lookup.
 *
 * Index names match what TypeORM's DefaultNamingStrategy generates for `@Index(['principalType', 'userId'])` on
 * each entity (sha1 of `${table}_principal_type_user_id`, columns sorted), so a developer machine running with
 * `synchronize: true` (dev-only — see runtime-config.ts) sees no drift between this migration and the entities'
 * own decorators and never tries to add/drop the same index again on next start.
 *
 * Idempotent against re-running (checks index existence first via information_schema, the same way
 * AddPrincipalTypeToAuthTables inspects user_devices' indexes), like this project's other hand-authored
 * migrations. down() drops only the two indexes it added; no column, row or other index is touched.
 */
export class AddSessionTableCompositeIndexes1796000000000 implements MigrationInterface {
    name = 'AddSessionTableCompositeIndexes1796000000000'

    private readonly refreshTokensIndex = 'IDX_dff2a99771dd157b365a0e60d2';
    private readonly userLoginHistoryIndex = 'IDX_24a997f08ecf3b5c9789e3f81a';

    /** QueryRunner has no `hasIndex`, so check information_schema directly — the same technique
     *  AddPrincipalTypeToAuthTables uses for user_devices' indexes. */
    private async hasIndex(queryRunner: QueryRunner, table: string, indexName: string): Promise<boolean> {
        const rows = await queryRunner.query(
            `SELECT 1 FROM information_schema.STATISTICS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
            [table, indexName],
        );
        return rows.length > 0;
    }

    public async up(queryRunner: QueryRunner): Promise<void> {
        // Fresh install: migrations run before `synchronize: true` does (see 1788342228029's own comment for the
        // confirmed cold-start evidence), so neither table exists yet. Safe to skip: `synchronize` creates both
        // immediately after migrations finish, already carrying this composite index from the entities' own
        // `@Index(['principalType', 'userId'])` decorator.
        if ((await queryRunner.hasTable('refresh_tokens')) && !(await this.hasIndex(queryRunner, 'refresh_tokens', this.refreshTokensIndex))) {
            await queryRunner.query(
                `ALTER TABLE \`refresh_tokens\` ADD INDEX \`${this.refreshTokensIndex}\` (\`principal_type\`, \`user_id\`)`,
            );
        }
        if (
            (await queryRunner.hasTable('user_login_history')) &&
            !(await this.hasIndex(queryRunner, 'user_login_history', this.userLoginHistoryIndex))
        ) {
            await queryRunner.query(
                `ALTER TABLE \`user_login_history\` ADD INDEX \`${this.userLoginHistoryIndex}\` (\`principal_type\`, \`user_id\`)`,
            );
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        if ((await queryRunner.hasTable('refresh_tokens')) && (await this.hasIndex(queryRunner, 'refresh_tokens', this.refreshTokensIndex))) {
            await queryRunner.query(`ALTER TABLE \`refresh_tokens\` DROP INDEX \`${this.refreshTokensIndex}\``);
        }
        if (
            (await queryRunner.hasTable('user_login_history')) &&
            (await this.hasIndex(queryRunner, 'user_login_history', this.userLoginHistoryIndex))
        ) {
            await queryRunner.query(`ALTER TABLE \`user_login_history\` DROP INDEX \`${this.userLoginHistoryIndex}\``);
        }
    }
}
