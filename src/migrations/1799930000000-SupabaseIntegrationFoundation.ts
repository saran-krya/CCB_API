import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Supabase master-data integration (approved 2026-11-29) — the database side of the synchronization engine, ALL ADDITIVE: nothing is removed, renamed or rewritten, no existing row changes.
 *
 *  integration_sources      connector_settings (the tables / columns / limits a source says its system uses), consecutive_failures + last_failure_at + last_error + last_sync_status (what the
 *                           scheduler needs to back off from a broken source, and what the screens show as "last result");
 *  entity_source_mappings   external_parent_id (to notice a parent change at the source), last_seen_at / source_status / missing_since (to notice a record that vanished from the source), review_reason
 *                           (why a person must look at it), one index to find a source's missing records;
 *  sync_record_results      three more actions: adopted, archived, reactivated (appended to the ENUM — an instant, in-place change);
 *  sync_source_locks        heartbeat_at / execution_id / owner (a lock whose holder stopped heartbeating is abandoned after minutes, not an hour);
 *  webhook_events           event_timestamp (the sender's signed time, for replay protection);
 *  sync_failed_records      NEW: the retry queue — a record that failed stays here until it is processed, so an incremental run can never move past it for good.
 *
 * Idempotent: every step looks first (a retried run, or a developer database where schema sync already created a column from the entity, is safe). `down()` removes what this added, refusing to drop the
 * retry queue while it holds rows (they are the only record of which external records are missing from CCB).
 */
export class SupabaseIntegrationFoundation1799930000000 implements MigrationInterface {
  name = 'SupabaseIntegrationFoundation1799930000000';

  private async count(queryRunner: QueryRunner, sql: string, params: unknown[] = []): Promise<number> {
    const rows = await queryRunner.query(sql, params);
    return Number(rows[0].cnt);
  }

  private hasTable(queryRunner: QueryRunner, table: string): Promise<boolean> {
    return this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]).then((n) => n > 0);
  }

  private hasColumn(queryRunner: QueryRunner, table: string, column: string): Promise<boolean> {
    return this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]).then((n) => n > 0);
  }

  private hasIndex(queryRunner: QueryRunner, table: string, index: string): Promise<boolean> {
    return this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?', [table, index]).then((n) => n > 0);
  }

  private async columnType(queryRunner: QueryRunner, table: string, column: string): Promise<string | null> {
    const rows = await queryRunner.query('SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]);
    return rows.length ? String(rows[0].t) : null;
  }

  private async addColumn(queryRunner: QueryRunner, table: string, column: string, definition: string): Promise<void> {
    if (await this.hasColumn(queryRunner, table, column)) return;
    await queryRunner.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`);
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    // ── integration_sources ───────────────────────────────────────────────────────────────────────
    await this.addColumn(queryRunner, 'integration_sources', 'connector_settings', 'json NULL');
    await this.addColumn(queryRunner, 'integration_sources', 'consecutive_failures', 'int UNSIGNED NOT NULL DEFAULT 0');
    await this.addColumn(queryRunner, 'integration_sources', 'last_failure_at', 'datetime(6) NULL');
    await this.addColumn(queryRunner, 'integration_sources', 'last_error', 'varchar(500) NULL');
    await this.addColumn(queryRunner, 'integration_sources', 'last_sync_status', 'varchar(20) NULL');

    // ── entity_source_mappings ────────────────────────────────────────────────────────────────────
    await this.addColumn(queryRunner, 'entity_source_mappings', 'external_parent_id', 'varchar(150) NULL');
    await this.addColumn(queryRunner, 'entity_source_mappings', 'last_seen_at', 'datetime NULL');
    await this.addColumn(queryRunner, 'entity_source_mappings', 'source_status', "enum('present','missing','inactive','deleted') NOT NULL DEFAULT 'present'");
    await this.addColumn(queryRunner, 'entity_source_mappings', 'missing_since', 'datetime NULL');
    await this.addColumn(queryRunner, 'entity_source_mappings', 'review_reason', 'varchar(255) NULL');
    if (!(await this.hasIndex(queryRunner, 'entity_source_mappings', 'IDX_esm_source_entity_status'))) {
      await queryRunner.query('CREATE INDEX `IDX_esm_source_entity_status` ON `entity_source_mappings` (`source_id`, `entity_type`, `source_status`)');
    }

    // ── sync_record_results.action: three values appended (labels already stored are untouched) ─────
    const actionType = await this.columnType(queryRunner, 'sync_record_results', 'action');
    if (actionType !== null && !actionType.includes("'adopted'")) {
      await queryRunner.query("ALTER TABLE `sync_record_results` MODIFY COLUMN `action` enum('created','updated','skipped','failed','conflict','review','adopted','archived','reactivated') NOT NULL");
    }

    // ── sync_source_locks ─────────────────────────────────────────────────────────────────────────
    await this.addColumn(queryRunner, 'sync_source_locks', 'heartbeat_at', 'datetime(6) NULL');
    await this.addColumn(queryRunner, 'sync_source_locks', 'execution_id', 'int NULL');
    await this.addColumn(queryRunner, 'sync_source_locks', 'owner', 'varchar(80) NULL');

    // ── webhook_events ────────────────────────────────────────────────────────────────────────────
    await this.addColumn(queryRunner, 'webhook_events', 'event_timestamp', 'datetime(6) NULL');

    // ── sync_failed_records (the retry queue) ─────────────────────────────────────────────────────
    if (!(await this.hasTable(queryRunner, 'sync_failed_records'))) {
      await queryRunner.query(`
        CREATE TABLE \`sync_failed_records\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`source_id\` int NOT NULL,
          \`entity_type\` enum('communities','properties','units','master_meters','sub_meters') NOT NULL,
          \`external_id\` varchar(150) NOT NULL,
          \`external_updated_at\` datetime(6) NULL,
          \`error_message\` varchar(500) NOT NULL,
          \`retryable\` tinyint NOT NULL DEFAULT 1,
          \`attempts\` int UNSIGNED NOT NULL DEFAULT 1,
          \`first_failed_at\` datetime(6) NOT NULL,
          \`last_failed_at\` datetime(6) NOT NULL,
          \`last_execution_id\` int NULL,
          \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          UNIQUE INDEX \`UQ_sync_failed_record\` (\`source_id\`, \`entity_type\`, \`external_id\`),
          INDEX \`IDX_sync_failed_source_entity\` (\`source_id\`, \`entity_type\`),
          PRIMARY KEY (\`id\`),
          CONSTRAINT \`FK_sfr_source\` FOREIGN KEY (\`source_id\`) REFERENCES \`integration_sources\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (await this.hasTable(queryRunner, 'sync_failed_records')) {
      if ((await this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM `sync_failed_records`')) > 0) {
        throw new Error('Refusing to drop sync_failed_records: it holds the external records that failed and are not yet in CCB. Process or dismiss them first.');
      }
      await queryRunner.query('DROP TABLE `sync_failed_records`');
    }
    if (await this.hasColumn(queryRunner, 'webhook_events', 'event_timestamp')) await queryRunner.query('ALTER TABLE `webhook_events` DROP COLUMN `event_timestamp`');
    for (const column of ['owner', 'execution_id', 'heartbeat_at']) {
      if (await this.hasColumn(queryRunner, 'sync_source_locks', column)) await queryRunner.query(`ALTER TABLE \`sync_source_locks\` DROP COLUMN \`${column}\``);
    }
    if ((await this.count(queryRunner, "SELECT COUNT(*) AS cnt FROM `sync_record_results` WHERE `action` IN ('adopted','archived','reactivated')")) === 0) {
      const actionType = await this.columnType(queryRunner, 'sync_record_results', 'action');
      if (actionType !== null && actionType.includes("'adopted'")) {
        await queryRunner.query("ALTER TABLE `sync_record_results` MODIFY COLUMN `action` enum('created','updated','skipped','failed','conflict','review') NOT NULL");
      }
    }
    if (await this.hasIndex(queryRunner, 'entity_source_mappings', 'IDX_esm_source_entity_status')) await queryRunner.query('DROP INDEX `IDX_esm_source_entity_status` ON `entity_source_mappings`');
    for (const column of ['review_reason', 'missing_since', 'source_status', 'last_seen_at', 'external_parent_id']) {
      if (await this.hasColumn(queryRunner, 'entity_source_mappings', column)) await queryRunner.query(`ALTER TABLE \`entity_source_mappings\` DROP COLUMN \`${column}\``);
    }
    for (const column of ['last_sync_status', 'last_error', 'last_failure_at', 'consecutive_failures', 'connector_settings']) {
      if (await this.hasColumn(queryRunner, 'integration_sources', column)) await queryRunner.query(`ALTER TABLE \`integration_sources\` DROP COLUMN \`${column}\``);
    }
  }
}
