import { MigrationInterface, QueryRunner } from 'typeorm';

const METER_TABLES = ['master_meters', 'sub_meters'] as const;
const NEW_ENTITY_TYPES = ['master_meters', 'sub_meters'] as const;

/**
 * Hybrid Meter Inventory + external Meter master-data sync (approved 2026-11-27, Stages 1 and 2).
 *
 * ADDITIVE ONLY. Nothing is dropped, renamed or rewritten, and no existing row changes value:
 *
 *  1. `master_meters` / `sub_meters` get the origin of the record and the extra master-data fields:
 *       origin            ENUM('CCB','EXTERNAL') NOT NULL DEFAULT 'CCB'  -- every existing meter was created in CCB (manual register or file import)
 *       origin_source_id  the integration source that created an EXTERNAL record (NULL for CCB), FK -> integration_sources
 *       meter_type, meter_size, communication_type, unit_of_measure  (LOV codes; NULL until someone sets them)
 *       technical_details JSON
 *     Serial-number, business-code, M-Bus and unit uniqueness are NOT touched (decision D2).
 *  2. `entity_source_mappings` and `sync_record_results` accept the two meter entity types (ENUM members are only APPENDED, in the
 *     existing order, so rows written by earlier syncs stay valid). `entity_source_mappings.external_context` keeps what a source
 *     reported about where a meter is (unit / property reference, floor ...) for review: it is never applied as an installation (D4).
 *     `sync_record_results` also accepts the action `review` and carries `review_id`.
 *  3. `meter_sync_reviews`: one row per external meter that looks like a meter CCB already holds. The external record is kept
 *     (payload, candidates) until an administrator links it, creates it as a separate meter or rejects it. Nothing is claimed or
 *     overwritten before that decision.
 *
 * Idempotent against a retried run and against a developer database where schema sync already created some of it: every step checks first.
 * `down()` refuses to run once any of the new data exists (an EXTERNAL meter, a stored meter-type mapping, a review item ...), because
 * removing the columns would destroy it.
 */
export class HybridMeterInventoryAndSync1799700000000 implements MigrationInterface {
  name = 'HybridMeterInventoryAndSync1799700000000';

  private async scalar(queryRunner: QueryRunner, sql: string, params: unknown[] = []): Promise<number> {
    const rows = await queryRunner.query(sql, params);
    return Number(rows[0]?.cnt ?? 0);
  }

  private hasTable(queryRunner: QueryRunner, table: string): Promise<boolean> {
    return this.scalar(queryRunner, 'SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]).then((n) => n > 0);
  }

  private hasColumn(queryRunner: QueryRunner, table: string, column: string): Promise<boolean> {
    return this.scalar(
      queryRunner,
      'SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
      [table, column],
    ).then((n) => n > 0);
  }

  private hasIndex(queryRunner: QueryRunner, table: string, index: string): Promise<boolean> {
    return this.scalar(
      queryRunner,
      'SELECT COUNT(*) AS cnt FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?',
      [table, index],
    ).then((n) => n > 0);
  }

  private hasForeignKey(queryRunner: QueryRunner, table: string, constraint: string): Promise<boolean> {
    return this.scalar(
      queryRunner,
      "SELECT COUNT(*) AS cnt FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = ? AND CONSTRAINT_TYPE = 'FOREIGN KEY'",
      [table, constraint],
    ).then((n) => n > 0);
  }

  /** The members of an ENUM column in their stored order (empty when the column is not an ENUM). */
  private async enumMembers(queryRunner: QueryRunner, table: string, column: string): Promise<string[]> {
    const rows = await queryRunner.query(
      'SELECT COLUMN_TYPE AS columnType FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
      [table, column],
    );
    const type: string = rows[0]?.columnType ?? '';
    if (!/^enum\(/i.test(type)) return [];
    return [...type.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replace(/''/g, "'"));
  }

  /** Appends the missing members to the END of an ENUM column (a metadata-only change in MySQL 8: no row is rewritten). */
  private async appendEnumMembers(queryRunner: QueryRunner, table: string, column: string, wanted: readonly string[], nullable: boolean, defaultValue?: string): Promise<void> {
    const current = await this.enumMembers(queryRunner, table, column);
    if (current.length === 0) return;
    const missing = wanted.filter((m) => !current.includes(m));
    if (missing.length === 0) return;
    const list = [...current, ...missing].map((m) => `'${m.replace(/'/g, "''")}'`).join(',');
    await queryRunner.query(
      `ALTER TABLE \`${table}\` MODIFY COLUMN \`${column}\` ENUM(${list}) ${nullable ? 'NULL' : 'NOT NULL'}${defaultValue !== undefined ? ` DEFAULT '${defaultValue}'` : ''}`,
    );
  }

  private async addColumn(queryRunner: QueryRunner, table: string, column: string, definition: string): Promise<void> {
    if (await this.hasColumn(queryRunner, table, column)) return;
    await queryRunner.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`);
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    // ── 1. the two meter tables ────────────────────────────────────────────────────────────────
    for (const table of METER_TABLES) {
      if (!(await this.hasTable(queryRunner, table))) continue;
      await this.addColumn(queryRunner, table, 'origin', "ENUM('CCB','EXTERNAL') NOT NULL DEFAULT 'CCB'");
      await this.addColumn(queryRunner, table, 'origin_source_id', 'int NULL');
      await this.addColumn(queryRunner, table, 'meter_type', 'varchar(50) NULL');
      await this.addColumn(queryRunner, table, 'meter_size', 'varchar(50) NULL');
      await this.addColumn(queryRunner, table, 'communication_type', 'varchar(50) NULL');
      await this.addColumn(queryRunner, table, 'unit_of_measure', 'varchar(30) NULL');
      await this.addColumn(queryRunner, table, 'technical_details', 'json NULL');

      const indexName = `IDX_${table}_origin`;
      if (!(await this.hasIndex(queryRunner, table, indexName))) {
        await queryRunner.query(`ALTER TABLE \`${table}\` ADD INDEX \`${indexName}\` (\`origin\`)`);
      }
      const fkName = `FK_${table}_origin_source`;
      if ((await this.hasTable(queryRunner, 'integration_sources')) && !(await this.hasForeignKey(queryRunner, table, fkName))) {
        await queryRunner.query(
          `ALTER TABLE \`${table}\` ADD CONSTRAINT \`${fkName}\` FOREIGN KEY (\`origin_source_id\`) REFERENCES \`integration_sources\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION`,
        );
      }
    }

    // ── 2. the sync framework tables ───────────────────────────────────────────────────────────
    if (await this.hasTable(queryRunner, 'entity_source_mappings')) {
      await this.appendEnumMembers(queryRunner, 'entity_source_mappings', 'entity_type', NEW_ENTITY_TYPES, false);
      await this.addColumn(queryRunner, 'entity_source_mappings', 'external_context', 'json NULL');
    }
    if (await this.hasTable(queryRunner, 'sync_record_results')) {
      await this.appendEnumMembers(queryRunner, 'sync_record_results', 'entity_type', NEW_ENTITY_TYPES, false);
      await this.appendEnumMembers(queryRunner, 'sync_record_results', 'action', ['review'], false);
      await this.addColumn(queryRunner, 'sync_record_results', 'review_id', 'int NULL');
    }

    // ── 3. the review queue ────────────────────────────────────────────────────────────────────
    if (!(await this.hasTable(queryRunner, 'meter_sync_reviews'))) {
      await queryRunner.query(`
        CREATE TABLE \`meter_sync_reviews\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`source_id\` int NOT NULL,
          \`entity_type\` enum('master_meters','sub_meters') NOT NULL,
          \`external_id\` varchar(150) NOT NULL,
          \`external_updated_at\` datetime NULL,
          \`execution_id\` int NULL,
          \`payload\` json NULL,
          \`context\` json NULL,
          \`payload_hash\` varchar(64) NOT NULL,
          \`parent_entity_id\` int NULL,
          \`candidates\` json NULL,
          \`status\` enum('pending','linked','created','rejected') NOT NULL DEFAULT 'pending',
          \`resolved_entity_id\` int NULL,
          \`resolved_by\` int NULL,
          \`resolved_at\` datetime NULL,
          \`resolution_note\` varchar(500) NULL,
          \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          PRIMARY KEY (\`id\`),
          UNIQUE INDEX \`UQ_msr_source_external\` (\`source_id\`, \`entity_type\`, \`external_id\`),
          INDEX \`IDX_msr_status\` (\`status\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }
    if ((await this.hasTable(queryRunner, 'integration_sources')) && !(await this.hasForeignKey(queryRunner, 'meter_sync_reviews', 'FK_msr_source'))) {
      await queryRunner.query(
        'ALTER TABLE `meter_sync_reviews` ADD CONSTRAINT `FK_msr_source` FOREIGN KEY (`source_id`) REFERENCES `integration_sources`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION',
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Refuse while any of the new data exists: dropping the columns / table would destroy it.
    const blockers: string[] = [];
    for (const table of METER_TABLES) {
      if (!(await this.hasColumn(queryRunner, table, 'origin'))) continue;
      const used = await this.scalar(
        queryRunner,
        `SELECT COUNT(*) AS cnt FROM \`${table}\` WHERE origin <> 'CCB' OR origin_source_id IS NOT NULL OR meter_type IS NOT NULL OR meter_size IS NOT NULL OR communication_type IS NOT NULL OR unit_of_measure IS NOT NULL OR technical_details IS NOT NULL`,
      );
      if (used > 0) blockers.push(`${used} row(s) of ${table} carry an origin or the new master-data fields`);
    }
    if (await this.hasColumn(queryRunner, 'entity_source_mappings', 'external_context')) {
      const used = await this.scalar(
        queryRunner,
        "SELECT COUNT(*) AS cnt FROM `entity_source_mappings` WHERE entity_type IN ('master_meters','sub_meters') OR external_context IS NOT NULL",
      );
      if (used > 0) blockers.push(`${used} source mapping(s) refer to meters`);
    }
    if (await this.hasColumn(queryRunner, 'sync_record_results', 'review_id')) {
      const used = await this.scalar(
        queryRunner,
        "SELECT COUNT(*) AS cnt FROM `sync_record_results` WHERE entity_type IN ('master_meters','sub_meters') OR action = 'review' OR review_id IS NOT NULL",
      );
      if (used > 0) blockers.push(`${used} sync result(s) refer to meters`);
    }
    if (await this.hasTable(queryRunner, 'meter_sync_reviews')) {
      const used = await this.scalar(queryRunner, 'SELECT COUNT(*) AS cnt FROM `meter_sync_reviews`');
      if (used > 0) blockers.push(`${used} meter match review item(s)`);
    }
    if (blockers.length > 0) {
      throw new Error(`Refusing to revert HybridMeterInventoryAndSync: ${blockers.join('; ')}. They are the only record of what the external sources reported.`);
    }

    await queryRunner.query('DROP TABLE IF EXISTS `meter_sync_reviews`');

    if (await this.hasTable(queryRunner, 'sync_record_results')) {
      if (await this.hasColumn(queryRunner, 'sync_record_results', 'review_id')) await queryRunner.query('ALTER TABLE `sync_record_results` DROP COLUMN `review_id`');
      await this.shrinkEnum(queryRunner, 'sync_record_results', 'action', ['review']);
      await this.shrinkEnum(queryRunner, 'sync_record_results', 'entity_type', NEW_ENTITY_TYPES);
    }
    if (await this.hasTable(queryRunner, 'entity_source_mappings')) {
      if (await this.hasColumn(queryRunner, 'entity_source_mappings', 'external_context')) await queryRunner.query('ALTER TABLE `entity_source_mappings` DROP COLUMN `external_context`');
      await this.shrinkEnum(queryRunner, 'entity_source_mappings', 'entity_type', NEW_ENTITY_TYPES);
    }

    for (const table of METER_TABLES) {
      if (!(await this.hasTable(queryRunner, table))) continue;
      const fkName = `FK_${table}_origin_source`;
      if (await this.hasForeignKey(queryRunner, table, fkName)) await queryRunner.query(`ALTER TABLE \`${table}\` DROP FOREIGN KEY \`${fkName}\``);
      const indexName = `IDX_${table}_origin`;
      if (await this.hasIndex(queryRunner, table, indexName)) await queryRunner.query(`ALTER TABLE \`${table}\` DROP INDEX \`${indexName}\``);
      for (const column of ['technical_details', 'unit_of_measure', 'communication_type', 'meter_size', 'meter_type', 'origin_source_id', 'origin']) {
        if (await this.hasColumn(queryRunner, table, column)) await queryRunner.query(`ALTER TABLE \`${table}\` DROP COLUMN \`${column}\``);
      }
    }
  }

  /** Removes the given members from an ENUM column (only called after the guard above proved no row uses them). */
  private async shrinkEnum(queryRunner: QueryRunner, table: string, column: string, remove: readonly string[]): Promise<void> {
    const current = await this.enumMembers(queryRunner, table, column);
    if (!current.some((m) => remove.includes(m))) return;
    const list = current.filter((m) => !remove.includes(m)).map((m) => `'${m.replace(/'/g, "''")}'`).join(',');
    await queryRunner.query(`ALTER TABLE \`${table}\` MODIFY COLUMN \`${column}\` ENUM(${list}) NOT NULL`);
  }
}
