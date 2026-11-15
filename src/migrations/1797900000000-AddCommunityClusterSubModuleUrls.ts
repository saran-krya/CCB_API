import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Property, Unit, Development and Phase move from drill-down-only (reachable only by first opening a
 * Community) to independent, directly-navigable business-configuration modules — each gets its own
 * top-level sidebar entry, same as Community already has. bootstrap/seed-data.ts now seeds a `url` for
 * these four sub-modules; the seeder is find-or-create by `code`, so it never rewrites a row that
 * already exists — without this migration an established database keeps serving a NULL url for them
 * from GET /auth/me/nav-catalog and the sidebar has nothing to link to.
 *
 * DATA ONLY: no table, column or index is touched, and no business/billing logic changes — this only
 * sets the `url` column on four already-seeded `sub_modules` rows, matched by their stable `code`, and
 * only when that column is still unset (never overwrites a value someone set deliberately afterward).
 *
 * down() clears exactly the url it set, and only if it still holds that same value.
 */
const SUB_MODULE_URLS: Record<string, string> = {
    PROPERTY: '/properties',
    UNIT: '/units',
    DEVELOPMENT: '/developments',
    PHASE: '/phases',
};

async function hasSubModulesTable(queryRunner: QueryRunner): Promise<boolean> {
    const dbName = queryRunner.connection.options.database as string;
    const rows = await queryRunner.query(
        `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'sub_modules'`,
        [dbName],
    );
    return rows.length > 0;
}

export class AddCommunityClusterSubModuleUrls1797900000000 implements MigrationInterface {
    name = 'AddCommunityClusterSubModuleUrls1797900000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        if (!(await hasSubModulesTable(queryRunner))) return;
        for (const [code, url] of Object.entries(SUB_MODULE_URLS)) {
            await queryRunner.query(
                `UPDATE \`sub_modules\` SET url = ? WHERE code = ? AND (url IS NULL OR url = '')`,
                [url, code],
            );
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        if (!(await hasSubModulesTable(queryRunner))) return;
        for (const [code, url] of Object.entries(SUB_MODULE_URLS)) {
            await queryRunner.query(
                `UPDATE \`sub_modules\` SET url = NULL WHERE code = ? AND url = ?`,
                [code, url],
            );
        }
    }
}
