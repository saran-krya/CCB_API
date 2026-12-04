import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * METER ASSET MAPPING — the two tables behind a provider's installation / asset mapping file (docs/METER_ASSET_MAPPING.md).
 *
 *   meter_mapping_imports   one row per real import run: who, which provider pair, which file (SHA-256), the field mapping used, the apply mode and the processing summary. A preview writes nothing.
 *   meter_mapping_records   one row per provider mapping — the CURRENT state of (meter provider, record key): the provider's references as sent, the CCB records they resolved to, the outcome, the review
 *                           status, how the mapping came to hold, the findings (why a row is an exception), a person's choices for references, and the last decision (who, when, why). An open record IS an
 *                           exception, so there is no second queue.
 *
 * What it does NOT add: a second assignment table (the sub meter → unit mapping stays `meter_assignments`, written only by MeterAssignmentService) and a second audit trail (decisions go to `audit_logs`).
 *
 * The constraint names use their own prefixes (`FK_mapr_*`, `FK_mapi_*`): MySQL keeps foreign-key names unique per DATABASE, and the shorter `FK_mmr_*` / `FK_mmi_*` already belong to the external meter master
 * import (`meter_master_records`, `meter_master_imports`) — the first draft of this schema collided with them (`FK_mmr_import`, `FK_mmr_sub_meter`) and the developer schema sync silently skipped those two keys.
 *
 * SAFE and ADDITIVE: two new tables; no existing table, row, key or code path changes. Idempotent: the CREATE is IF NOT EXISTS, and every key and index is then ensured by name, so a developer database where
 * the schema sync already built the tables from the entities (with or without the colliding names) ends in the same state. `down()` refuses while any import or record exists — dropping them would lose
 * the mapping history and every decision a person took.
 */
export class MeterAssetMapping1800050000000 implements MigrationInterface {
  name = 'MeterAssetMapping1800050000000';

  private async count(queryRunner: QueryRunner, sql: string, params: unknown[] = []): Promise<number> {
    const rows = await queryRunner.query(sql, params);
    return Number(rows[0].cnt);
  }

  private async hasTable(queryRunner: QueryRunner, table: string): Promise<boolean> {
    return (await this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table])) > 0;
  }

  private async hasIndex(queryRunner: QueryRunner, table: string, name: string): Promise<boolean> {
    return (await this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?', [table, name])) > 0;
  }

  /** A foreign key by name — constraint names are unique per database, so the name alone says whether it exists (and on which table). */
  private async hasForeignKey(queryRunner: QueryRunner, name: string): Promise<boolean> {
    return (await this.count(queryRunner, "SELECT COUNT(*) AS cnt FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND CONSTRAINT_TYPE = 'FOREIGN KEY' AND CONSTRAINT_NAME = ?", [name])) > 0;
  }

  private async ensureForeignKey(queryRunner: QueryRunner, table: string, name: string, column: string, referencedTable: string): Promise<void> {
    if (await this.hasForeignKey(queryRunner, name)) return;
    await queryRunner.query(`ALTER TABLE \`${table}\` ADD CONSTRAINT \`${name}\` FOREIGN KEY (\`${column}\`) REFERENCES \`${referencedTable}\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION`);
  }

  private async ensureIndex(queryRunner: QueryRunner, table: string, name: string, columns: string, unique = false): Promise<void> {
    if (await this.hasIndex(queryRunner, table, name)) return;
    await queryRunner.query(`CREATE ${unique ? 'UNIQUE ' : ''}INDEX \`${name}\` ON \`${table}\` (${columns})`);
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS \`meter_mapping_imports\` (
        \`id\` int NOT NULL AUTO_INCREMENT,
        \`channel\` varchar(10) NOT NULL,
        \`file_name\` varchar(255) NULL,
        \`file_hash\` varchar(64) NOT NULL,
        \`repeat_of_import_id\` int NULL,
        \`field_mapping\` json NULL,
        \`apply_mode\` varchar(10) NOT NULL,
        \`summary\` json NULL,
        \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        \`completed_at\` datetime(6) NULL,
        \`meter_source_id\` int NOT NULL,
        \`master_data_source_id\` int NOT NULL,
        \`performed_by_id\` int NULL,
        PRIMARY KEY (\`id\`)
      ) ENGINE=InnoDB
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS \`meter_mapping_records\` (
        \`id\` int NOT NULL AUTO_INCREMENT,
        \`meter_source_id\` int NOT NULL,
        \`master_data_source_id\` int NOT NULL,
        \`import_id\` int NOT NULL,
        \`record_key\` varchar(64) NOT NULL,
        \`content_hash\` varchar(64) NOT NULL,
        \`row_ref\` varchar(40) NULL,
        \`mapping_reference\` varchar(150) NULL,
        \`master_meter_reference\` varchar(150) NULL,
        \`property_reference\` varchar(150) NULL,
        \`sub_meter_reference\` varchar(150) NULL,
        \`unit_reference\` varchar(150) NULL,
        \`master_meter_id\` int NULL,
        \`property_id\` int NULL,
        \`sub_meter_id\` int NULL,
        \`unit_id\` int NULL,
        \`outcome\` varchar(20) NOT NULL,
        \`status\` varchar(20) NOT NULL,
        \`method\` varchar(30) NULL,
        \`findings\` json NULL,
        \`overrides\` json NULL,
        \`verified\` json NULL,
        \`assignment_id\` int NULL,
        \`decided_by_id\` int NULL,
        \`decided_at\` datetime(6) NULL,
        \`decision_reason\` varchar(500) NULL,
        \`verified_at\` datetime(6) NULL,
        \`first_seen_at\` datetime(6) NOT NULL,
        \`last_seen_at\` datetime(6) NOT NULL,
        \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
        PRIMARY KEY (\`id\`)
      ) ENGINE=InnoDB
    `);

    await this.ensureIndex(queryRunner, 'meter_mapping_imports', 'IDX_mapi_meter_source', '`meter_source_id`, `created_at`');
    await this.ensureIndex(queryRunner, 'meter_mapping_records', 'UQ_mapr_source_key', '`meter_source_id`, `record_key`', true);
    await this.ensureIndex(queryRunner, 'meter_mapping_records', 'IDX_mapr_status_outcome', '`status`, `outcome`');
    await this.ensureIndex(queryRunner, 'meter_mapping_records', 'IDX_mapr_import', '`import_id`');
    await this.ensureIndex(queryRunner, 'meter_mapping_records', 'IDX_mapr_master_data_source', '`master_data_source_id`');

    await this.ensureForeignKey(queryRunner, 'meter_mapping_imports', 'FK_mapi_meter_source', 'meter_source_id', 'integration_sources');
    await this.ensureForeignKey(queryRunner, 'meter_mapping_imports', 'FK_mapi_master_data_source', 'master_data_source_id', 'integration_sources');
    await this.ensureForeignKey(queryRunner, 'meter_mapping_imports', 'FK_mapi_performed_by', 'performed_by_id', 'users');
    await this.ensureForeignKey(queryRunner, 'meter_mapping_records', 'FK_mapr_meter_source', 'meter_source_id', 'integration_sources');
    await this.ensureForeignKey(queryRunner, 'meter_mapping_records', 'FK_mapr_master_data_source', 'master_data_source_id', 'integration_sources');
    await this.ensureForeignKey(queryRunner, 'meter_mapping_records', 'FK_mapr_import', 'import_id', 'meter_mapping_imports');
    await this.ensureForeignKey(queryRunner, 'meter_mapping_records', 'FK_mapr_master_meter', 'master_meter_id', 'master_meters');
    await this.ensureForeignKey(queryRunner, 'meter_mapping_records', 'FK_mapr_property', 'property_id', 'properties');
    await this.ensureForeignKey(queryRunner, 'meter_mapping_records', 'FK_mapr_sub_meter', 'sub_meter_id', 'sub_meters');
    await this.ensureForeignKey(queryRunner, 'meter_mapping_records', 'FK_mapr_unit', 'unit_id', 'units');
    await this.ensureForeignKey(queryRunner, 'meter_mapping_records', 'FK_mapr_decided_by', 'decided_by_id', 'users');
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of ['meter_mapping_records', 'meter_mapping_imports']) {
      if (!(await this.hasTable(queryRunner, table))) continue;
      const stored = await this.count(queryRunner, `SELECT COUNT(*) AS cnt FROM \`${table}\``);
      if (stored > 0) throw new Error(`Refusing to revert: ${table} holds ${stored} row(s) — the mapping history and the decisions taken would be lost.`);
    }
    if (await this.hasTable(queryRunner, 'meter_mapping_records')) await queryRunner.query('DROP TABLE `meter_mapping_records`');
    if (await this.hasTable(queryRunner, 'meter_mapping_imports')) await queryRunner.query('DROP TABLE `meter_mapping_imports`');
  }
}
