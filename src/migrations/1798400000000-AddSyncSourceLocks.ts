import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Phase 2 follow-up fix (see docs/SOURCE_REGISTRY_FOUNDATION.md and SyncSourceLock's own doc comment): the
 * real, atomic "one sync running per source" guard. `source_id` is the PRIMARY KEY, not a separate
 * auto-increment id — at most one row can ever exist per source, by construction; claiming the lock is a
 * single INSERT whose success or duplicate-key failure IS the atomic decision.
 *
 * Purely additive — no existing table, column, or row is touched. Idempotent against re-running
 * (hasTable/hasForeignKey checks before CREATE/ALTER). down() refuses to drop a table that holds a row (a
 * held lock means a sync may currently be running; dropping it out from under that run would be unsafe).
 */
export class AddSyncSourceLocks1798400000000 implements MigrationInterface {
    name = 'AddSyncSourceLocks1798400000000'

    private async hasForeignKey(queryRunner: QueryRunner, table: string, column: string, referencedTable: string): Promise<boolean> {
        const rows = await queryRunner.query(
            `SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? AND REFERENCED_TABLE_NAME = ?`,
            [table, column, referencedTable],
        );
        return rows.length > 0;
    }

    public async up(queryRunner: QueryRunner): Promise<void> {
        if (!(await queryRunner.hasTable('sync_source_locks'))) {
            await queryRunner.query(`
                CREATE TABLE \`sync_source_locks\` (
                    \`source_id\` int NOT NULL,
                    \`locked_at\` datetime(6) NOT NULL,
                    PRIMARY KEY (\`source_id\`)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            `);
        }
        if (!(await this.hasForeignKey(queryRunner, 'sync_source_locks', 'source_id', 'integration_sources'))) {
            await queryRunner.query(
                `ALTER TABLE \`sync_source_locks\` ADD FOREIGN KEY (\`source_id\`) REFERENCES \`integration_sources\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION`,
            );
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        if (!(await queryRunner.hasTable('sync_source_locks'))) return;
        const [{ row_count }] = await queryRunner.query('SELECT COUNT(*) AS row_count FROM `sync_source_locks`');
        if (Number(row_count) > 0) {
            throw new Error(`Refusing to drop \`sync_source_locks\`: ${row_count} row(s) held -- a sync may be running. Wait for it to finish first.`);
        }
        await queryRunner.query('DROP TABLE IF EXISTS `sync_source_locks`');
    }
}
