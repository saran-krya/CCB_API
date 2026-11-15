import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Community, Development, Phase, Property and Unit become five independent, peer business-
 * configuration modules instead of one flat Community page with nested drill-down (confirmed business
 * requirement — each needs its own directly-navigable sidebar entry). Today `modules.url` for
 * COMMUNITY_MANAGEMENT carries '/communities' directly, the same shape as a single-page module like
 * Dashboard or Provider Management; grouping modules that host several independent children instead
 * (System Admin, Meter Management, Billing Management, …) leave the parent module's own url NULL and
 * put a url on each child sub_module row instead. bootstrap/seed-data.ts now matches that second shape
 * for this module, but its own idempotent bootstrap only ever CREATES a missing module/sub-module row —
 * pmodules.service.ts's ensureCriticalDefaults() skips any module whose `code` or `moduleName` already
 * exists, and sub-modules.service.ts's equivalent does the same by `code`/`name` — so neither one ever
 * retroactively fixes an existing row's url, and neither had ever created a Community/Development/
 * Phase/Property/Unit sub_module row in the first place (confirmed by querying this database directly:
 * zero rows existed for any of the five, even Community's own). This migration applies both parts by
 * hand, in the exact final shape a fresh bootstrap would produce.
 *
 * DATA ONLY: no table, column or index changes, and no business/billing logic — only (1) nulling the
 * existing COMMUNITY_MANAGEMENT module row's url, and (2) inserting the five sub_module rows the
 * seed data already describes, each pointing at its own real, already-live route. Idempotent — reruns
 * find nothing left to do — and safe on a database that has not reached this module yet (it simply
 * finds no matching module row and skips).
 *
 * down() restores the module's url and removes exactly the five rows this migration inserted,
 * identified by code.
 */
const SUB_MODULES: { code: string; name: string; url: string; displayOrder: number }[] = [
    { code: 'COMMUNITY', name: 'Community', url: '/communities', displayOrder: 1 },
    { code: 'PROPERTY', name: 'Property', url: '/properties', displayOrder: 2 },
    { code: 'UNIT', name: 'Unit', url: '/units', displayOrder: 3 },
    { code: 'DEVELOPMENT', name: 'Development', url: '/developments', displayOrder: 4 },
    { code: 'PHASE', name: 'Phase', url: '/phases', displayOrder: 5 },
];
const MODULE_CODE = 'COMMUNITY_MANAGEMENT';
const MODULE_URL = '/communities';

export class RestructureCommunityManagementAsGroupingModule1797910000000 implements MigrationInterface {
    name = 'RestructureCommunityManagementAsGroupingModule1797910000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        const modules = await queryRunner.query(`SELECT id FROM \`modules\` WHERE code = ?`, [MODULE_CODE]);
        if (modules.length === 0) return;
        const pModuleId = modules[0].id;

        await queryRunner.query(
            `UPDATE \`modules\` SET url = NULL WHERE code = ? AND url = ?`,
            [MODULE_CODE, MODULE_URL],
        );

        for (const sm of SUB_MODULES) {
            const existing = await queryRunner.query(
                `SELECT id FROM \`sub_modules\` WHERE code = ? OR name = ?`,
                [sm.code, sm.name],
            );
            if (existing.length > 0) continue;
            await queryRunner.query(
                `INSERT INTO \`sub_modules\` (pModuleId, name, code, url, displayOrder, isActive) VALUES (?, ?, ?, ?, ?, 1)`,
                [pModuleId, sm.name, sm.code, sm.url, sm.displayOrder],
            );
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        const codes = SUB_MODULES.map((sm) => sm.code);
        await queryRunner.query(
            `DELETE FROM \`sub_modules\` WHERE code IN (${codes.map(() => '?').join(',')})`,
            codes,
        );
        await queryRunner.query(
            `UPDATE \`modules\` SET url = ? WHERE code = ? AND url IS NULL`,
            [MODULE_URL, MODULE_CODE],
        );
    }
}
