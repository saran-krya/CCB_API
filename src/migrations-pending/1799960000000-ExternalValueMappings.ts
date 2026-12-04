import { MigrationInterface, QueryRunner } from 'typeorm';

const MAPPINGS = 'external_value_mappings';
const ISSUES = 'external_value_issues';

/**
 * External value mappings for a provider's meter synchronization: what ONE integration source's word for a meter's type, size, communication type or unit of measure means in CCB's managed lists
 * (`BTU` -> the Meter type `thermal-energy`), so a source may speak its own vocabulary without CCB ever guessing a meaning or adding a list value.
 *
 *   external_value_mappings   one row per (source, entity type, field, word): the CCB list (`lov_category`) and the list value's code (`lov_code`) it means, and whether the mapping is in use.
 *                             UNIQUE (source_id, entity_type, field_name, external_value) — compared the way every CCB lookup is (case-insensitive), so `BTU` and `btu` are one word.
 *   external_value_issues     one row per word the synchronization could not resolve (no mapping / mapping switched off / mapping to a list value that is no longer active), counted — the
 *                             administrator's to-do list. Information only; it leaves the list when the word becomes resolvable or is dismissed.
 *   entity_source_mappings.external_values   (json, NULL) a meter's list words EXACTLY as the source last sent them, beside the CCB codes the meter stores.
 *
 * SAFE and ADDITIVE: two new tables and one new nullable column; no existing row or column is changed, and no existing synchronization behaves differently until a word fails to resolve (a word that is
 * already an active list value — its code or its label — needs no mapping, exactly as before). Idempotent: a retried run, or a developer database where the schema sync already created the tables and the
 * column from the entities, is fine. `down()` refuses once any of it holds data.
 */
export class ExternalValueMappings1799960000000 implements MigrationInterface {
  name = 'ExternalValueMappings1799960000000';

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

  private hasConstraint(queryRunner: QueryRunner, table: string, name: string): Promise<boolean> {
    return this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = ?', [table, name]).then((n) => n > 0);
  }

  private async addSourceForeignKey(queryRunner: QueryRunner, table: string, name: string): Promise<void> {
    if (!(await this.hasTable(queryRunner, table)) || !(await this.hasTable(queryRunner, 'integration_sources'))) return;
    if (await this.hasConstraint(queryRunner, table, name)) return;
    await queryRunner.query(`ALTER TABLE \`${table}\` ADD CONSTRAINT \`${name}\` FOREIGN KEY (\`source_id\`) REFERENCES \`integration_sources\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION`);
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasTable(queryRunner, MAPPINGS))) {
      await queryRunner.query(`
        CREATE TABLE \`external_value_mappings\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`source_id\` int NOT NULL,
          \`entity_type\` enum('master_meters','sub_meters') NOT NULL,
          \`field_name\` varchar(50) NOT NULL,
          \`external_value\` varchar(255) NOT NULL,
          \`lov_category\` varchar(100) NOT NULL,
          \`lov_code\` varchar(100) NOT NULL,
          \`is_active\` tinyint NOT NULL DEFAULT 1,
          \`created_by\` int NULL,
          \`updated_by\` int NULL,
          \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          UNIQUE INDEX \`UQ_evm_source_value\` (\`source_id\`, \`entity_type\`, \`field_name\`, \`external_value\`),
          PRIMARY KEY (\`id\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }
    await this.addSourceForeignKey(queryRunner, MAPPINGS, 'FK_evm_source');

    if (!(await this.hasTable(queryRunner, ISSUES))) {
      await queryRunner.query(`
        CREATE TABLE \`external_value_issues\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`source_id\` int NOT NULL,
          \`entity_type\` enum('master_meters','sub_meters') NOT NULL,
          \`field_name\` varchar(50) NOT NULL,
          \`external_value\` varchar(255) NOT NULL,
          \`reason\` varchar(20) NOT NULL,
          \`message\` varchar(500) NOT NULL,
          \`occurrences\` int UNSIGNED NOT NULL DEFAULT 1,
          \`first_seen_at\` datetime(6) NOT NULL,
          \`last_seen_at\` datetime(6) NOT NULL,
          \`last_external_id\` varchar(150) NULL,
          \`last_execution_id\` int NULL,
          UNIQUE INDEX \`UQ_evi_source_value\` (\`source_id\`, \`entity_type\`, \`field_name\`, \`external_value\`),
          PRIMARY KEY (\`id\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }
    await this.addSourceForeignKey(queryRunner, ISSUES, 'FK_evi_source');

    if ((await this.hasTable(queryRunner, 'entity_source_mappings')) && !(await this.hasColumn(queryRunner, 'entity_source_mappings', 'external_values'))) {
      await queryRunner.query('ALTER TABLE `entity_source_mappings` ADD COLUMN `external_values` json NULL');
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of [MAPPINGS, ISSUES]) {
      if (!(await this.hasTable(queryRunner, table))) continue;
      const rows = await this.count(queryRunner, `SELECT COUNT(*) AS cnt FROM \`${table}\``);
      if (rows > 0) throw new Error(`Refusing to revert: ${rows} row(s) of ${table} would be lost.`);
    }
    if (await this.hasColumn(queryRunner, 'entity_source_mappings', 'external_values')) {
      const kept = await this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM `entity_source_mappings` WHERE `external_values` IS NOT NULL');
      if (kept > 0) throw new Error(`Refusing to revert: ${kept} source mapping(s) keep the external values a source sent, which would be lost.`);
    }
    if (await this.hasTable(queryRunner, ISSUES)) await queryRunner.query(`DROP TABLE \`${ISSUES}\``);
    if (await this.hasTable(queryRunner, MAPPINGS)) await queryRunner.query(`DROP TABLE \`${MAPPINGS}\``);
    if (await this.hasColumn(queryRunner, 'entity_source_mappings', 'external_values')) await queryRunner.query('ALTER TABLE `entity_source_mappings` DROP COLUMN `external_values`');
  }
}
