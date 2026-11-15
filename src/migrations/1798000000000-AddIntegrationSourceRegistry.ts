import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Creates `integration_sources` and `entity_source_mappings` — Phase 1 ("Source/Status Foundation") of the
 * source-of-truth architecture (see docs/SOURCE_REGISTRY_FOUNDATION.md). Both tables are purely additive: no
 * existing table, column, or row is touched by this migration, and nothing in the application writes to either
 * table yet except `IntegrationSourceService.onModuleInit()` seeding the one INTERNAL_MANUAL row.
 *
 * `entity_source_mappings.source_id` carries a real foreign key to `integration_sources(id)` — same
 * idempotent-FK-check convention as 1797300000000-AddEmailTemplateVersionHistory (`hasForeignKey` below).
 *
 * Idempotent against re-running: checks each table's existence, and the FK's existence, before creating
 * either. down() refuses to drop a table that holds rows, the same safe-down() convention
 * AddEmailTemplateVersionHistory already uses.
 */
export class AddIntegrationSourceRegistry1798000000000 implements MigrationInterface {
    name = 'AddIntegrationSourceRegistry1798000000000'

    private async hasForeignKey(queryRunner: QueryRunner, table: string, column: string, referencedTable: string): Promise<boolean> {
        const rows = await queryRunner.query(
            `SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? AND REFERENCED_TABLE_NAME = ?`,
            [table, column, referencedTable],
        );
        return rows.length > 0;
    }

    public async up(queryRunner: QueryRunner): Promise<void> {
        if (!(await queryRunner.hasTable('integration_sources'))) {
            await queryRunner.query(`
                CREATE TABLE \`integration_sources\` (
                    \`id\` int NOT NULL AUTO_INCREMENT,
                    \`name\` varchar(120) NOT NULL,
                    \`code\` varchar(50) NOT NULL,
                    \`source_type\` enum ('internal_manual','client','epms','pms','erp','crm','other_external') NOT NULL,
                    \`enabled\` tinyint NOT NULL DEFAULT 1,
                    \`supported_entities\` json NULL,
                    \`sync_direction\` varchar(20) NULL,
                    \`sync_frequency\` varchar(100) NULL,
                    \`field_mapping\` json NULL,
                    \`ownership_rules\` json NULL,
                    \`conflict_policy\` varchar(50) NULL,
                    \`auth_config_encrypted\` text NULL,
                    \`is_system\` tinyint NOT NULL DEFAULT 0,
                    \`updated_by\` int NULL,
                    \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
                    \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
                    UNIQUE INDEX \`IDX_integration_sources_code\` (\`code\`),
                    PRIMARY KEY (\`id\`)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            `);
        }

        if (!(await queryRunner.hasTable('entity_source_mappings'))) {
            await queryRunner.query(`
                CREATE TABLE \`entity_source_mappings\` (
                    \`id\` int NOT NULL AUTO_INCREMENT,
                    \`entity_type\` enum ('communities','developments','phases','properties','units') NOT NULL,
                    \`entity_id\` int NOT NULL,
                    \`source_id\` int NOT NULL,
                    \`external_id\` varchar(150) NOT NULL,
                    \`external_updated_at\` datetime NULL,
                    \`last_synced_at\` datetime NULL,
                    \`sync_hash\` varchar(64) NULL,
                    \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
                    \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
                    UNIQUE INDEX \`UQ_esm_entity_source\` (\`entity_type\`, \`entity_id\`, \`source_id\`),
                    UNIQUE INDEX \`UQ_esm_source_external\` (\`source_id\`, \`external_id\`, \`entity_type\`),
                    PRIMARY KEY (\`id\`)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            `);
        }

        if (!(await this.hasForeignKey(queryRunner, 'entity_source_mappings', 'source_id', 'integration_sources'))) {
            await queryRunner.query(
                `ALTER TABLE \`entity_source_mappings\` ADD FOREIGN KEY (\`source_id\`) REFERENCES \`integration_sources\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION`,
            );
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        for (const table of ['entity_source_mappings', 'integration_sources']) {
            if (!(await queryRunner.hasTable(table))) continue;
            const [{ row_count }] = await queryRunner.query(`SELECT COUNT(*) AS row_count FROM \`${table}\``);
            if (Number(row_count) > 0) {
                throw new Error(`Refusing to drop \`${table}\`: it holds ${row_count} row(s). Export or remove them deliberately first.`);
            }
        }
        await queryRunner.query('DROP TABLE IF EXISTS `entity_source_mappings`');
        await queryRunner.query('DROP TABLE IF EXISTS `integration_sources`');
    }
}
