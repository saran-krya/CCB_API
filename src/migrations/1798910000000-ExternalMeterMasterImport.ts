import { MigrationInterface, QueryRunner } from 'typeorm';

const ALIASES = 'meter_external_ids';
const IMPORTS = 'meter_master_imports';
const RECORDS = 'meter_master_records';

/**
 * External meter master import and automatic mapping.
 *
 * REUSES `meter_external_ids` (the identifiers a reading source uses for its meters, mapped to CCB sub meters) instead of adding a second mapping table, and gives
 * it the lifecycle the feature needs — all NULLABLE or defaulted, so every existing row stays valid exactly as it is:
 *   status (default 'verified'), method, valid_from, valid_to, verified_at / verified_by, import_id / record_id (audit pointers), revoked_at / revoked_by / revoked_reason.
 * The old UNIQUE (source, identifier) is replaced by UNIQUE (source, identifier, valid_from) plus a plain (source, identifier) index: a mapping that was closed when
 * a meter was replaced stays as history next to the new one. (At most one OPEN verified mapping per identifier is enforced by the service, in a transaction.)
 *
 * Adds two tables:
 *   - `meter_master_imports`  one row per import of a provider's meter master data (who, what, when, the original payload's reference and hash, the field mapping used,
 *                             and the counts: rows, auto-mapped, already mapped, pending review, rejected);
 *   - `meter_master_records`  the current state of each provider meter, keyed (source, identifier): the row as received, the normalised fields, the outcome (mapped /
 *                             pending review / rejected), the exception and its candidates, the matched CCB meter, the evidence and how it was resolved.
 *
 * SAFE and ADDITIVE: nothing is dropped except the superseded unique key (its replacement is created first); nothing is back-filled; no assignment, meter, unit or
 * reading is touched. Idempotent: every step checks first, so a retried run — or a developer database where the schema sync already created these — is fine.
 *
 * `down()` refuses once the import tables hold anything (the audit trail of how identifiers were mapped), or when a (source, identifier) has more than one mapping row
 * (restoring the old unique key would fail and the history would be lost).
 */
export class ExternalMeterMasterImport1798910000000 implements MigrationInterface {
  name = 'ExternalMeterMasterImport1798910000000';

  private async count(queryRunner: QueryRunner, sql: string, params: unknown[] = []): Promise<number> {
    const rows = await queryRunner.query(sql, params);
    return Number(rows[0].cnt);
  }

  private hasTable(queryRunner: QueryRunner, table: string): Promise<boolean> {
    return this.count(queryRunner, 'SELECT COUNT(*) cnt FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?', [table]).then((n) => n > 0);
  }

  private hasColumn(queryRunner: QueryRunner, table: string, column: string): Promise<boolean> {
    return this.count(queryRunner, 'SELECT COUNT(*) cnt FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?', [table, column]).then((n) => n > 0);
  }

  private hasIndex(queryRunner: QueryRunner, table: string, index: string): Promise<boolean> {
    return this.count(queryRunner, 'SELECT COUNT(*) cnt FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?', [table, index]).then((n) => n > 0);
  }

  private async addColumn(queryRunner: QueryRunner, table: string, column: string, definition: string): Promise<void> {
    if (!(await this.hasColumn(queryRunner, table, column))) await queryRunner.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`);
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    // ── 1. the lifecycle of an external identifier mapping ────────────────────────────────────────
    if (await this.hasTable(queryRunner, ALIASES)) {
      await this.addColumn(queryRunner, ALIASES, 'status', "varchar(20) NOT NULL DEFAULT 'verified'");
      await this.addColumn(queryRunner, ALIASES, 'method', 'varchar(30) NULL');
      await this.addColumn(queryRunner, ALIASES, 'valid_from', 'date NULL');
      await this.addColumn(queryRunner, ALIASES, 'valid_to', 'date NULL');
      await this.addColumn(queryRunner, ALIASES, 'verified_at', 'datetime(6) NULL');
      await this.addColumn(queryRunner, ALIASES, 'verified_by', 'int NULL');
      await this.addColumn(queryRunner, ALIASES, 'import_id', 'int NULL');
      await this.addColumn(queryRunner, ALIASES, 'record_id', 'int NULL');
      await this.addColumn(queryRunner, ALIASES, 'revoked_at', 'datetime(6) NULL');
      await this.addColumn(queryRunner, ALIASES, 'revoked_by', 'int NULL');
      await this.addColumn(queryRunner, ALIASES, 'revoked_reason', 'varchar(255) NULL');
      // the replacement keys first: the foreign key on source_id needs an index that starts with it at every moment
      if (!(await this.hasIndex(queryRunner, ALIASES, 'IDX_mei_source_value'))) await queryRunner.query(`CREATE INDEX \`IDX_mei_source_value\` ON \`${ALIASES}\` (\`source_id\`, \`external_id\`)`);
      if (!(await this.hasIndex(queryRunner, ALIASES, 'UQ_mei_source_value_from'))) {
        await queryRunner.query(`CREATE UNIQUE INDEX \`UQ_mei_source_value_from\` ON \`${ALIASES}\` (\`source_id\`, \`external_id\`, \`valid_from\`)`);
      }
      if (await this.hasIndex(queryRunner, ALIASES, 'UQ_mei_source_value')) await queryRunner.query(`DROP INDEX \`UQ_mei_source_value\` ON \`${ALIASES}\``);
    }

    // ── 2. imports ────────────────────────────────────────────────────────────────────────────────
    if (!(await this.hasTable(queryRunner, IMPORTS))) {
      await queryRunner.query(`
        CREATE TABLE \`meter_master_imports\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`source_id\` int NOT NULL,
          \`channel\` varchar(10) NOT NULL,
          \`format\` varchar(10) NOT NULL,
          \`file_name\` varchar(255) NULL,
          \`content_hash\` varchar(64) NOT NULL,
          \`raw_ref\` varchar(500) NULL,
          \`mapping_json\` json NULL,
          \`status\` varchar(12) NOT NULL DEFAULT 'processing',
          \`rows_total\` int UNSIGNED NOT NULL DEFAULT '0',
          \`auto_mapped\` int UNSIGNED NOT NULL DEFAULT '0',
          \`already_mapped\` int UNSIGNED NOT NULL DEFAULT '0',
          \`pending_review\` int UNSIGNED NOT NULL DEFAULT '0',
          \`rejected\` int UNSIGNED NOT NULL DEFAULT '0',
          \`duplicate_rows\` int UNSIGNED NOT NULL DEFAULT '0',
          \`error_message\` varchar(500) NULL,
          \`imported_by\` int NULL,
          \`started_at\` datetime(6) NOT NULL,
          \`finished_at\` datetime(6) NULL,
          \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          INDEX \`IDX_mmi_source_created\` (\`source_id\`, \`created_at\`),
          PRIMARY KEY (\`id\`),
          CONSTRAINT \`FK_mmi_source\` FOREIGN KEY (\`source_id\`) REFERENCES \`reading_sources\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }

    // ── 3. records ────────────────────────────────────────────────────────────────────────────────
    if (!(await this.hasTable(queryRunner, RECORDS))) {
      await queryRunner.query(`
        CREATE TABLE \`meter_master_records\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`source_id\` int NOT NULL,
          \`last_import_id\` int NULL,
          \`record_key\` varchar(190) NOT NULL,
          \`external_meter_id\` varchar(100) NULL,
          \`serial_number\` varchar(100) NULL,
          \`manufacturer\` varchar(100) NULL,
          \`model\` varchar(100) NULL,
          \`property_ref\` varchar(160) NULL,
          \`unit_ref\` varchar(100) NULL,
          \`installed_at\` date NULL,
          \`additional_identifier\` varchar(100) NULL,
          \`row_ref\` varchar(60) NULL,
          \`raw_json\` json NULL,
          \`content_hash\` varchar(64) NOT NULL,
          \`status\` varchar(20) NOT NULL,
          \`exception_type\` varchar(30) NULL,
          \`exception_detail\` varchar(500) NULL,
          \`candidates_json\` json NULL,
          \`matched_sub_meter_id\` int NULL,
          \`evidence\` varchar(30) NULL,
          \`resolution\` varchar(10) NULL,
          \`resolved_by\` int NULL,
          \`resolved_at\` datetime(6) NULL,
          \`resolution_note\` varchar(500) NULL,
          \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          UNIQUE INDEX \`UQ_mmr_source_key\` (\`source_id\`, \`record_key\`),
          INDEX \`IDX_mmr_status\` (\`status\`, \`exception_type\`),
          INDEX \`IDX_mmr_import\` (\`last_import_id\`),
          PRIMARY KEY (\`id\`),
          CONSTRAINT \`FK_mmr_source\` FOREIGN KEY (\`source_id\`) REFERENCES \`reading_sources\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION,
          CONSTRAINT \`FK_mmr_import\` FOREIGN KEY (\`last_import_id\`) REFERENCES \`meter_master_imports\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION,
          CONSTRAINT \`FK_mmr_sub_meter\` FOREIGN KEY (\`matched_sub_meter_id\`) REFERENCES \`sub_meters\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const imports = (await this.hasTable(queryRunner, IMPORTS)) ? await this.count(queryRunner, `SELECT COUNT(*) cnt FROM \`${IMPORTS}\``) : 0;
    const records = (await this.hasTable(queryRunner, RECORDS)) ? await this.count(queryRunner, `SELECT COUNT(*) cnt FROM \`${RECORDS}\``) : 0;
    if (imports > 0 || records > 0) {
      throw new Error(`Refusing to roll back: ${imports} meter master import(s) and ${records} provider record(s) hold the audit trail of how identifiers were mapped. Archive them first.`);
    }
    if (await this.hasTable(queryRunner, ALIASES)) {
      const history = await this.count(
        queryRunner,
        `SELECT COUNT(*) cnt FROM (SELECT source_id, external_id FROM \`${ALIASES}\` GROUP BY source_id, external_id HAVING COUNT(*) > 1) d`,
      );
      if (history > 0) throw new Error(`Refusing to roll back: ${history} identifier(s) have more than one mapping row (closed history). The old unique key cannot be restored without losing it.`);
    }
    await queryRunner.query(`DROP TABLE IF EXISTS \`${RECORDS}\``);
    await queryRunner.query(`DROP TABLE IF EXISTS \`${IMPORTS}\``);
    if (await this.hasTable(queryRunner, ALIASES)) {
      if (!(await this.hasIndex(queryRunner, ALIASES, 'UQ_mei_source_value'))) await queryRunner.query(`CREATE UNIQUE INDEX \`UQ_mei_source_value\` ON \`${ALIASES}\` (\`source_id\`, \`external_id\`)`);
      if (await this.hasIndex(queryRunner, ALIASES, 'UQ_mei_source_value_from')) await queryRunner.query(`DROP INDEX \`UQ_mei_source_value_from\` ON \`${ALIASES}\``);
      if (await this.hasIndex(queryRunner, ALIASES, 'IDX_mei_source_value')) await queryRunner.query(`DROP INDEX \`IDX_mei_source_value\` ON \`${ALIASES}\``);
      for (const column of ['status', 'method', 'valid_from', 'valid_to', 'verified_at', 'verified_by', 'import_id', 'record_id', 'revoked_at', 'revoked_by', 'revoked_reason']) {
        if (await this.hasColumn(queryRunner, ALIASES, column)) await queryRunner.query(`ALTER TABLE \`${ALIASES}\` DROP COLUMN \`${column}\``);
      }
    }
  }
}
