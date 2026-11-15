import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Adds `integration_sources.provider_key` — Phase 1's "Add Integration" provider catalog (see
 * docs/SOURCE_REGISTRY_FOUNDATION.md). Nullable, additive: every existing row (today only the seeded
 * INTERNAL_MANUAL source) gets NULL, its honest meaning ("not registered through the catalog"). `field_mapping`
 * already existed as a dormant placeholder column (1798000000000) — this migration does not touch it; only the
 * DTO/service gained the ability to write to it, which needs no schema change.
 *
 * Idempotent (checks hasColumn before ADD); down() only ever reverts a column that is entirely NULL across
 * every row, never one that holds data.
 */
export class AddIntegrationSourceProviderKeyAndFieldMapping1798200000000 implements MigrationInterface {
    name = 'AddIntegrationSourceProviderKeyAndFieldMapping1798200000000'

    private readonly providerKeyValues = "'salesforce_crm','sap_erp','oracle_erp','custom_pms','custom_epms','other_erp','other_crm','generic_rest_api'";

    public async up(queryRunner: QueryRunner): Promise<void> {
        if (!(await queryRunner.hasColumn('integration_sources', 'provider_key'))) {
            await queryRunner.query(
                `ALTER TABLE \`integration_sources\` ADD \`provider_key\` enum (${this.providerKeyValues}) NULL AFTER \`source_type\``,
            );
        } else {
            // Re-running after the enum's own value list changed: MODIFY to an identical target is a documented
            // MySQL no-op, safe to re-issue (same convention as 1798100000000's status-enum extension).
            await queryRunner.query(`ALTER TABLE \`integration_sources\` MODIFY COLUMN \`provider_key\` enum (${this.providerKeyValues}) NULL`);
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        if (!(await queryRunner.hasColumn('integration_sources', 'provider_key'))) return;
        const [{ non_null_count }] = await queryRunner.query(
            'SELECT COUNT(*) AS non_null_count FROM `integration_sources` WHERE `provider_key` IS NOT NULL',
        );
        if (Number(non_null_count) > 0) {
            throw new Error(`Refusing to drop \`integration_sources.provider_key\`: ${non_null_count} row(s) have a value set. Clear them deliberately first.`);
        }
        await queryRunner.query('ALTER TABLE `integration_sources` DROP COLUMN `provider_key`');
    }
}
