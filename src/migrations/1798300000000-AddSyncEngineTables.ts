import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Phase 2 ("Integration Synchronization Engine" — see docs/SOURCE_REGISTRY_FOUNDATION.md). Adds:
 *  - `sync_executions` / `sync_record_results` — domain-specific sync run history and per-record detail.
 *  - `webhook_events` — inbound webhook de-duplication and processing history.
 *  - Three columns on `integration_sources`: `last_synced_at`, `next_scheduled_sync_at`,
 *    `webhook_secret_encrypted` — all nullable, so every existing row (today only the seeded
 *    INTERNAL_MANUAL source) is completely unaffected.
 *
 * Purely additive — no existing table, column, or row is altered or dropped. Idempotent against re-running
 * (hasTable/hasColumn/hasForeignKey checks before every CREATE/ALTER, same convention as
 * 1798000000000-AddIntegrationSourceRegistry). down() refuses to drop a table/column that holds data.
 */
export class AddSyncEngineTables1798300000000 implements MigrationInterface {
    name = 'AddSyncEngineTables1798300000000'

    private async hasForeignKey(queryRunner: QueryRunner, table: string, column: string, referencedTable: string): Promise<boolean> {
        const rows = await queryRunner.query(
            `SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? AND REFERENCED_TABLE_NAME = ?`,
            [table, column, referencedTable],
        );
        return rows.length > 0;
    }

    public async up(queryRunner: QueryRunner): Promise<void> {
        for (const column of [
            { name: 'last_synced_at', ddl: '`last_synced_at` datetime(6) NULL' },
            { name: 'next_scheduled_sync_at', ddl: '`next_scheduled_sync_at` datetime(6) NULL' },
            { name: 'webhook_secret_encrypted', ddl: '`webhook_secret_encrypted` text NULL' },
        ]) {
            if (!(await queryRunner.hasColumn('integration_sources', column.name))) {
                await queryRunner.query(`ALTER TABLE \`integration_sources\` ADD ${column.ddl}`);
            }
        }

        if (!(await queryRunner.hasTable('sync_executions'))) {
            await queryRunner.query(`
                CREATE TABLE \`sync_executions\` (
                    \`id\` int NOT NULL AUTO_INCREMENT,
                    \`source_id\` int NOT NULL,
                    \`trigger_type\` enum ('manual','scheduled','webhook') NOT NULL,
                    \`sync_type\` enum ('full','incremental') NOT NULL,
                    \`entity_types\` json NOT NULL,
                    \`status\` enum ('running','succeeded','failed','partially_failed') NOT NULL DEFAULT 'running',
                    \`started_at\` datetime(6) NOT NULL,
                    \`finished_at\` datetime(6) NULL,
                    \`records_fetched\` int unsigned NOT NULL DEFAULT 0,
                    \`records_created\` int unsigned NOT NULL DEFAULT 0,
                    \`records_updated\` int unsigned NOT NULL DEFAULT 0,
                    \`records_skipped\` int unsigned NOT NULL DEFAULT 0,
                    \`records_failed\` int unsigned NOT NULL DEFAULT 0,
                    \`error_summary\` varchar(500) NULL,
                    \`checkpoint\` json NULL,
                    \`triggered_by\` int NULL,
                    \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
                    \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
                    \`deleted_at\` datetime(6) NULL,
                    INDEX \`IDX_sync_executions_source_started_at\` (\`source_id\`, \`started_at\`),
                    INDEX \`IDX_sync_executions_status\` (\`status\`),
                    PRIMARY KEY (\`id\`)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            `);
        }
        if (!(await this.hasForeignKey(queryRunner, 'sync_executions', 'source_id', 'integration_sources'))) {
            await queryRunner.query(
                `ALTER TABLE \`sync_executions\` ADD FOREIGN KEY (\`source_id\`) REFERENCES \`integration_sources\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION`,
            );
        }

        if (!(await queryRunner.hasTable('sync_record_results'))) {
            await queryRunner.query(`
                CREATE TABLE \`sync_record_results\` (
                    \`id\` int NOT NULL AUTO_INCREMENT,
                    \`execution_id\` int NOT NULL,
                    \`entity_type\` enum ('communities','developments','phases','properties','units') NOT NULL,
                    \`external_id\` varchar(150) NOT NULL,
                    \`ccb_entity_id\` int NULL,
                    \`action\` enum ('created','updated','skipped','failed','conflict') NOT NULL,
                    \`error_message\` varchar(500) NULL,
                    \`retryable\` tinyint NOT NULL DEFAULT 0,
                    \`conflict_details\` json NULL,
                    \`conflict_resolution\` enum ('pending','kept_ccb','applied_external') NULL,
                    \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
                    \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
                    \`deleted_at\` datetime(6) NULL,
                    INDEX \`IDX_sync_record_results_execution\` (\`execution_id\`),
                    INDEX \`IDX_sync_record_results_action\` (\`action\`),
                    PRIMARY KEY (\`id\`)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            `);
        }
        if (!(await this.hasForeignKey(queryRunner, 'sync_record_results', 'execution_id', 'sync_executions'))) {
            await queryRunner.query(
                `ALTER TABLE \`sync_record_results\` ADD FOREIGN KEY (\`execution_id\`) REFERENCES \`sync_executions\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION`,
            );
        }

        if (!(await queryRunner.hasTable('webhook_events'))) {
            await queryRunner.query(`
                CREATE TABLE \`webhook_events\` (
                    \`id\` int NOT NULL AUTO_INCREMENT,
                    \`source_id\` int NOT NULL,
                    \`external_event_id\` varchar(190) NOT NULL,
                    \`payload_hash\` varchar(64) NOT NULL,
                    \`received_at\` datetime(6) NOT NULL,
                    \`processed_at\` datetime(6) NULL,
                    \`status\` enum ('received','processed','failed','duplicate') NOT NULL DEFAULT 'received',
                    \`error_message\` varchar(500) NULL,
                    \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
                    \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
                    \`deleted_at\` datetime(6) NULL,
                    UNIQUE INDEX \`UQ_webhook_events_source_external_event\` (\`source_id\`, \`external_event_id\`),
                    PRIMARY KEY (\`id\`)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            `);
        }
        if (!(await this.hasForeignKey(queryRunner, 'webhook_events', 'source_id', 'integration_sources'))) {
            await queryRunner.query(
                `ALTER TABLE \`webhook_events\` ADD FOREIGN KEY (\`source_id\`) REFERENCES \`integration_sources\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION`,
            );
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        for (const table of ['sync_record_results', 'webhook_events', 'sync_executions']) {
            if (!(await queryRunner.hasTable(table))) continue;
            const [{ row_count }] = await queryRunner.query(`SELECT COUNT(*) AS row_count FROM \`${table}\``);
            if (Number(row_count) > 0) {
                throw new Error(`Refusing to drop \`${table}\`: it holds ${row_count} row(s). Export or remove them deliberately first.`);
            }
        }
        await queryRunner.query('DROP TABLE IF EXISTS `sync_record_results`');
        await queryRunner.query('DROP TABLE IF EXISTS `webhook_events`');
        await queryRunner.query('DROP TABLE IF EXISTS `sync_executions`');

        for (const column of ['last_synced_at', 'next_scheduled_sync_at', 'webhook_secret_encrypted']) {
            if (!(await queryRunner.hasColumn('integration_sources', column))) continue;
            const [{ non_null_count }] = await queryRunner.query(
                `SELECT COUNT(*) AS non_null_count FROM \`integration_sources\` WHERE \`${column}\` IS NOT NULL`,
            );
            if (Number(non_null_count) > 0) {
                throw new Error(`Refusing to drop \`integration_sources\`.\`${column}\`: ${non_null_count} row(s) have a value set.`);
            }
            await queryRunner.query(`ALTER TABLE \`integration_sources\` DROP COLUMN \`${column}\``);
        }
    }
}
