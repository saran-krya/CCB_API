import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Phase 1 ("Source/Status Foundation", see docs/SOURCE_REGISTRY_FOUNDATION.md) — three purely additive changes,
 * none of which alters an existing row's current value or any existing caller's behavior:
 *
 * 1. Adds 'archived' to the five hierarchy entities' status enums (communities, developments, phases,
 *    properties, units). Existing 'active'/'inactive' rows (and communities' existing 'pending' rows — this
 *    entity's status enum already had a third value before this migration) are completely unaffected; the
 *    value is simply added to what's selectable through each entity's EXISTING `PATCH /:id/status` endpoint.
 *    No new business meaning is wired in yet — nothing currently gates on status for Community/Development/
 *    Phase/Property, and Unit's own billing-eligibility filter already only ever checks for `= 'active'`
 *    (never `<> 'inactive'`), so adding a third value changes nothing there either.
 *
 * 2. Adds a nullable `status_source` ('manual' | 'external') column to the same five tables. NULL (every
 *    existing row) means "written before this distinction existed" — functionally identical to 'manual', since
 *    every one of these rows was in fact created through CCB's own manual-entry UI (verified: no client or
 *    external-sync write path exists for these five entities today). The application sets this explicitly to
 *    'manual' only going forward, from this migration on.
 *
 * 3. Adds a nullable `actor_type` ('user' | 'system') column to `audit_logs`, reusing the existing
 *    ACTOR_KIND vocabulary (src/common/constants/auth.constants.ts) already used elsewhere (boot-time seeding,
 *    role assignment) but never wired into this table. NULL (every existing row, and most new ones) keeps its
 *    current honest meaning — "no actor-kind info captured" — AuditService.record() only populates it when a
 *    caller explicitly passes the new `actor` parameter.
 *
 * Idempotent against re-running: MODIFY COLUMN to the same target enum is a no-op in MySQL (same convention as
 * 1793000000000-WidenActionDescriptionColumn); each ADD COLUMN is guarded by hasColumn().
 */
export class AddArchivedStatusAndSourceTracking1798100000000 implements MigrationInterface {
    name = 'AddArchivedStatusAndSourceTracking1798100000000'

    private readonly statusEnumTargets: Array<{ table: string; column: string; values: string }> = [
        { table: 'communities', column: 'community_status', values: "'active','inactive','pending','archived'" },
        { table: 'developments', column: 'development_status', values: "'active','inactive','archived'" },
        { table: 'phases', column: 'phase_status', values: "'active','inactive','archived'" },
        { table: 'properties', column: 'property_status', values: "'active','inactive','archived'" },
        { table: 'units', column: 'unit_status', values: "'active','inactive','archived'" },
    ];

    private readonly statusSourceTables = ['communities', 'developments', 'phases', 'properties', 'units'];

    public async up(queryRunner: QueryRunner): Promise<void> {
        for (const { table, column, values } of this.statusEnumTargets) {
            if (!(await queryRunner.hasTable(table))) continue;
            await queryRunner.query(`ALTER TABLE \`${table}\` MODIFY COLUMN \`${column}\` ENUM(${values}) NOT NULL`);
        }

        for (const table of this.statusSourceTables) {
            if (!(await queryRunner.hasTable(table))) continue;
            if (await queryRunner.hasColumn(table, 'status_source')) continue;
            await queryRunner.query(`ALTER TABLE \`${table}\` ADD COLUMN \`status_source\` ENUM('manual','external') NULL AFTER \`${this.statusEnumTargets.find((t) => t.table === table)!.column}\``);
        }

        if (await queryRunner.hasTable('audit_logs') && !(await queryRunner.hasColumn('audit_logs', 'actor_type'))) {
            await queryRunner.query(`ALTER TABLE \`audit_logs\` ADD COLUMN \`actor_type\` ENUM('user','system') NULL AFTER \`performed_by\``);
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        for (const { table, column } of [...this.statusEnumTargets]) {
            if (!(await queryRunner.hasTable(table))) continue;
            const [{ row_count }] = await queryRunner.query(
                `SELECT COUNT(*) AS row_count FROM \`${table}\` WHERE \`${column}\` = 'archived'`,
            );
            if (Number(row_count) > 0) {
                throw new Error(`Refusing to revert \`${table}\`.\`${column}\`: ${row_count} row(s) are set to 'archived'. Reassign them first.`);
            }
        }

        for (const table of this.statusSourceTables) {
            if (!(await queryRunner.hasTable(table))) continue;
            if (!(await queryRunner.hasColumn(table, 'status_source'))) continue;
            await queryRunner.query(`ALTER TABLE \`${table}\` DROP COLUMN \`status_source\``);
        }

        if (await queryRunner.hasTable('audit_logs') && (await queryRunner.hasColumn('audit_logs', 'actor_type'))) {
            await queryRunner.query('ALTER TABLE `audit_logs` DROP COLUMN `actor_type`');
        }

        const communityTarget = this.statusEnumTargets.find((t) => t.table === 'communities')!;
        if (await queryRunner.hasTable('communities')) {
            await queryRunner.query(`ALTER TABLE \`communities\` MODIFY COLUMN \`${communityTarget.column}\` ENUM('active','inactive','pending') NOT NULL`);
        }
        for (const { table, column } of this.statusEnumTargets.filter((t) => t.table !== 'communities')) {
            if (!(await queryRunner.hasTable(table))) continue;
            await queryRunner.query(`ALTER TABLE \`${table}\` MODIFY COLUMN \`${column}\` ENUM('active','inactive') NOT NULL`);
        }
    }
}
