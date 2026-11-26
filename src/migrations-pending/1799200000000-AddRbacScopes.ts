import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * STAGED, NOT APPLIED. This file sits in `src/migrations-pending/` on purpose (like 1799100000000-AddEmailEventBindings.ts): the migration loader only reads `src/migrations/`, and a file
 * there is run against the database the next time the API starts (DB_MIGRATIONS_RUN defaults to true) — including the developer's `nest start --watch`. Nothing runs this file until it is moved:
 *
 *     move "CCB API/src/migrations-pending/1799200000000-AddRbacScopes.ts" "CCB API/src/migrations/"
 *
 * then start the API (or `npm run migration:run`). See docs/PLATFORM_RBAC.md §8 for the full steps. The API does NOT depend on it: RbacScopeService treats a database without the table as
 * "SUPER_ADMIN, SYSTEM_ADMIN and their system policies are the only platform entities" — which is the whole three-level hierarchy; only the platform roles an administrator CREATES need the table —
 * and refuses (503, naming this migration) only the creation of a platform role or policy, which has nowhere to be recorded until the table exists. (On a development machine with `synchronize` on,
 * the entity creates the table by itself.)
 *
 * PROMOTION ORDER — the two staged migrations are independent (neither reads what the other creates), so they may be promoted together or one at a time. Promoting 1799100000000-AddEmailEventBindings
 * together with this one is simply the least surprising: both are pending at the same start and run in timestamp order. (An old TypeORM refused a pending migration whose timestamp is older than the last
 * one already executed ("this migration's timestamp is not valid"); the installed TypeORM (0.3.31, node_modules/typeorm/migration/MigrationExecutor.js) has that check commented out, so promoting
 * 1799100000000 AFTER this one is accepted — re-check this if TypeORM is upgraded.) Moved together, both are pending at the
 * same start and run in timestamp order.
 *
 * Platform RBAC scopes.
 *
 *   Creates `rbac_scopes` — one row per SYSTEM role or policy (`entity_kind` ROLE | POLICY, `entity_id`, `scope` SYSTEM — the scope was named PLATFORM until 2026-11-25; a table that already holds legacy
 *   'PLATFORM' rows, e.g. one TypeORM `synchronize` created on a development machine, has them rewritten to 'SYSTEM' by the first statement below). A role or policy WITHOUT a row is a BUSINESS one, which is what every
 *   role and policy that exists today is — BUSINESS_ADMIN and every business role included: this migration adds no column to `roles` or `policies`, rewrites no row of either, and changes no
 *   user-role assignment, no policy, no permission, and touches no business role, policy or assignment at all. It only records the predefined platform entities — the SUPER_ADMIN and SYSTEM_ADMIN roles
 *   and their system policies ("SUPER_ADMIN Policy", "SYSTEM_ADMIN Policy"), each matched on its EXACT name (BINARY: the column collation is case- and accent-insensitive, so a look-alike such as
 *   "super_admin" or "system_admin" must never be registered as a platform role). SYSTEM_ADMIN is represented here as a PLATFORM role, BUSINESS_ADMIN stays a BUSINESS one. (The API re-asserts exactly
 *   these rows on every start, so the table is correct even if this backfill finds nothing, e.g. on a fresh database before the first seed or before the SYSTEM_ADMIN role is provisioned.)
 *
 * Idempotent against re-running, and against a partial first run (MySQL DDL cannot be rolled back): the table is `CREATE TABLE IF NOT EXISTS` (one atomic statement — two API processes
 * starting together cannot both fail on it, as a "does the table exist?" check followed by a CREATE could) and the backfill is `ON DUPLICATE KEY UPDATE` on the primary key, which re-writes
 * nothing and — unlike INSERT IGNORE — does not swallow an unrelated error. The table definition is identical to the RbacScopeEntry entity (same columns, same primary key, same index), so
 * development `synchronize` never alters it, and carries the same `ENGINE=InnoDB DEFAULT CHARSET=utf8mb4` as every other table created by a migration.
 *
 * Rollback — down() drops `rbac_scopes` only while it holds nothing but the protected rows the migration and the first start wrote (SUPER_ADMIN, SYSTEM_ADMIN and their system policies; no other platform
 * role or policy has been created since), which returns the installation to exactly what it was: the application's tolerant mode treats the two predefined roles by name. Once another platform role or policy exists the rollback is REFUSED with an
 * error — never skipped silently: dropping the table would quietly turn every platform role and policy into a business one (visible to the business administrator, assignable by it), and a
 * rollback that "succeeds" without having done anything would leave TypeORM's record and the schema disagreeing. Remove or convert those roles and policies first (docs/PLATFORM_RBAC.md §8).
 */
export class AddRbacScopes1799200000000 implements MigrationInterface {
    name = 'AddRbacScopes1799200000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            CREATE TABLE IF NOT EXISTS \`rbac_scopes\` (
                \`entity_kind\` varchar(16) NOT NULL,
                \`entity_id\` int NOT NULL,
                \`scope\` varchar(16) NOT NULL,
                \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
                INDEX \`IDX_rbac_scopes_scope\` (\`scope\`, \`entity_kind\`),
                PRIMARY KEY (\`entity_kind\`, \`entity_id\`)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
        `);

        // The scope was named PLATFORM until 2026-11-25 (SYSTEM now). A table that ALREADY exists — created by `synchronize` on a development machine, or by an earlier build of this migration — may hold
        // legacy rows: rewrite them, once, to SYSTEM. Idempotent (a second run matches nothing); the primary key is (entity_kind, entity_id), so changing `scope` can never collide with another row.
        await queryRunner.query(`UPDATE \`rbac_scopes\` SET \`scope\` = 'SYSTEM' WHERE \`scope\` = 'PLATFORM'`);

        // The predefined system entities: the SUPER_ADMIN and SYSTEM_ADMIN roles (exact names — the column collation is case-insensitive) and their system policies. A database that has no
        // SYSTEM_ADMIN role yet (it is provisioned by the API on its first start after the three-level hierarchy) simply matches nothing for it here: the API records it itself once it exists.
        if (await queryRunner.hasTable('roles')) {
            await queryRunner.query(`
                INSERT INTO \`rbac_scopes\` (\`entity_kind\`, \`entity_id\`, \`scope\`)
                SELECT 'ROLE', r.\`id\`, 'SYSTEM' FROM \`roles\` r
                WHERE BINARY r.\`role_name\` IN ('SUPER_ADMIN', 'SYSTEM_ADMIN') AND r.\`deleted_at\` IS NULL
                ON DUPLICATE KEY UPDATE \`rbac_scopes\`.\`scope\` = \`rbac_scopes\`.\`scope\`
            `);
        }
        if (await queryRunner.hasTable('policies')) {
            await queryRunner.query(`
                INSERT INTO \`rbac_scopes\` (\`entity_kind\`, \`entity_id\`, \`scope\`)
                SELECT 'POLICY', p.\`id\`, 'SYSTEM' FROM \`policies\` p
                WHERE BINARY p.\`name\` IN ('SUPER_ADMIN Policy', 'SYSTEM_ADMIN Policy') AND p.\`is_system\` = 1 AND p.\`deleted_at\` IS NULL
                ON DUPLICATE KEY UPDATE \`rbac_scopes\`.\`scope\` = \`rbac_scopes\`.\`scope\`
            `);
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        if (!(await queryRunner.hasTable('rbac_scopes'))) return;
        // Everything that is not one of the protected rows (SUPER_ADMIN, SYSTEM_ADMIN and their system policies): a platform role / policy somebody created after the migration.
        const [{ extra }] = await queryRunner.query(`
            SELECT COUNT(*) AS extra FROM \`rbac_scopes\` s
            WHERE NOT (
                (s.\`entity_kind\` = 'ROLE' AND EXISTS (SELECT 1 FROM \`roles\` r WHERE r.\`id\` = s.\`entity_id\` AND BINARY r.\`role_name\` IN ('SUPER_ADMIN', 'SYSTEM_ADMIN')))
                OR (s.\`entity_kind\` = 'POLICY' AND EXISTS (SELECT 1 FROM \`policies\` p WHERE p.\`id\` = s.\`entity_id\` AND BINARY p.\`name\` IN ('SUPER_ADMIN Policy', 'SYSTEM_ADMIN Policy')))
            )
        `);
        if (Number(extra) > 0) {
            // Refuse loudly: returning here would let TypeORM record the rollback although nothing was rolled back, and dropping the table would turn platform roles and policies into business ones.
            throw new Error(
                `Cannot roll back AddRbacScopes1799200000000: rbac_scopes still records ${Number(extra)} platform role(s) / policie(s) besides SUPER_ADMIN, SYSTEM_ADMIN and their system policies. ` +
                    'Dropping the table would silently turn them into business roles and policies. Remove or convert them first (docs/PLATFORM_RBAC.md, section 8), then roll back again.',
            );
        }
        await queryRunner.query(`DROP TABLE \`rbac_scopes\``);
    }
}
