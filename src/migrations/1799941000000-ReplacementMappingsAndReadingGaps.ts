import { MigrationInterface, QueryRunner } from 'typeorm';

const MAPPINGS = 'meter_replacement_mappings';
const GAPS = 'reading_gaps';
const SOURCES = 'reading_sources';

/**
 * Two things the meter integration was missing:
 *
 *  - `meter_replacement_mappings`  when a meter is replaced, the identifier a reading source used for the OLD meter is closed on the replacement date (in the same
 *      transaction as the replacement) and one row per source records that the NEW meter still needs its own identifier there: `pending` until somebody maps it (or says none
 *      is needed), `mapped` once it is. Nothing is ever deleted: the row keeps the closed mapping and the new one it led to;
 *  - `reading_gaps`  one row per (source, meter, day) for which a reading was expected and did not arrive — found by a scheduled scan that respects the source's schedule and
 *      time zone and the meter's assignment periods. `open` until the reading arrives (`resolved`) or a person waives the day with a reason (`waived`). Nothing is estimated.
 *  and `reading_sources.last_gap_scan_date`, the last day the scan has judged for that source.
 *
 * SAFE and ADDITIVE: two new tables and one new nullable column; nothing existing is changed. Idempotent (a retried run, or a developer database the schema sync already
 * extended from the entities, is fine). `down()` refuses once either table holds a row.
 */
export class ReplacementMappingsAndReadingGaps1799941000000 implements MigrationInterface {
  name = 'ReplacementMappingsAndReadingGaps1799941000000';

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

  private async addForeignKey(queryRunner: QueryRunner, table: string, name: string, column: string, referenced: string, onDelete = 'NO ACTION'): Promise<void> {
    if (!(await this.hasTable(queryRunner, table)) || !(await this.hasTable(queryRunner, referenced))) return;
    if (await this.hasConstraint(queryRunner, table, name)) return;
    await queryRunner.query(`ALTER TABLE \`${table}\` ADD CONSTRAINT \`${name}\` FOREIGN KEY (\`${column}\`) REFERENCES \`${referenced}\`(\`id\`) ON DELETE ${onDelete} ON UPDATE NO ACTION`);
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasTable(queryRunner, MAPPINGS))) {
      await queryRunner.query(`
        CREATE TABLE \`meter_replacement_mappings\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`source_id\` int NOT NULL,
          \`old_sub_meter_id\` int NOT NULL,
          \`new_sub_meter_id\` int NOT NULL,
          \`old_external_id\` varchar(100) NOT NULL,
          \`closed_mapping_id\` int NULL,
          \`replacement_date\` date NOT NULL,
          \`new_external_id\` varchar(100) NULL,
          \`new_mapping_id\` int NULL,
          \`status\` varchar(20) NOT NULL DEFAULT 'pending',
          \`note\` varchar(255) NULL,
          \`resolved_by_id\` int NULL,
          \`resolved_at\` datetime(6) NULL,
          \`created_by_id\` int NULL,
          \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          UNIQUE INDEX \`UQ_mrm_source_old_new_date\` (\`source_id\`, \`old_sub_meter_id\`, \`new_sub_meter_id\`, \`replacement_date\`),
          INDEX \`IDX_mrm_status\` (\`status\`),
          INDEX \`IDX_mrm_old_meter\` (\`old_sub_meter_id\`),
          INDEX \`IDX_mrm_new_meter\` (\`new_sub_meter_id\`),
          PRIMARY KEY (\`id\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }
    await this.addForeignKey(queryRunner, MAPPINGS, 'FK_mrm_source', 'source_id', SOURCES, 'CASCADE');
    await this.addForeignKey(queryRunner, MAPPINGS, 'FK_mrm_old_meter', 'old_sub_meter_id', 'sub_meters');
    await this.addForeignKey(queryRunner, MAPPINGS, 'FK_mrm_new_meter', 'new_sub_meter_id', 'sub_meters');

    if (!(await this.hasTable(queryRunner, GAPS))) {
      await queryRunner.query(`
        CREATE TABLE \`reading_gaps\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`source_id\` int NOT NULL,
          \`sub_meter_id\` int NOT NULL,
          \`unit_id\` int NULL,
          \`property_id\` int NULL,
          \`reading_date\` date NOT NULL,
          \`status\` varchar(20) NOT NULL DEFAULT 'open',
          \`detected_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`resolved_at\` datetime(6) NULL,
          \`resolved_reading_id\` int NULL,
          \`waived_by_id\` int NULL,
          \`waived_at\` datetime(6) NULL,
          \`waive_reason\` varchar(500) NULL,
          \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          UNIQUE INDEX \`UQ_rg_source_meter_date\` (\`source_id\`, \`sub_meter_id\`, \`reading_date\`),
          INDEX \`IDX_rg_status_date\` (\`status\`, \`reading_date\`),
          INDEX \`IDX_rg_meter_date\` (\`sub_meter_id\`, \`reading_date\`),
          INDEX \`IDX_rg_property_date\` (\`property_id\`, \`reading_date\`),
          PRIMARY KEY (\`id\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }
    await this.addForeignKey(queryRunner, GAPS, 'FK_rg_source', 'source_id', SOURCES, 'CASCADE');
    await this.addForeignKey(queryRunner, GAPS, 'FK_rg_sub_meter', 'sub_meter_id', 'sub_meters');

    if ((await this.hasTable(queryRunner, SOURCES)) && !(await this.hasColumn(queryRunner, SOURCES, 'last_gap_scan_date'))) {
      await queryRunner.query(`ALTER TABLE \`${SOURCES}\` ADD COLUMN \`last_gap_scan_date\` date NULL`);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const rows = async (table: string): Promise<number> => ((await this.hasTable(queryRunner, table)) ? this.count(queryRunner, `SELECT COUNT(*) AS cnt FROM \`${table}\``) : 0);
    const mappings = await rows(MAPPINGS);
    const gaps = await rows(GAPS);
    if (mappings + gaps > 0) {
      throw new Error(`Refusing to revert: ${mappings} replacement mapping record(s) and ${gaps} missing-reading record(s) would be lost.`);
    }
    if (await this.hasTable(queryRunner, GAPS)) await queryRunner.query(`DROP TABLE \`${GAPS}\``);
    if (await this.hasTable(queryRunner, MAPPINGS)) await queryRunner.query(`DROP TABLE \`${MAPPINGS}\``);
    if (await this.hasColumn(queryRunner, SOURCES, 'last_gap_scan_date')) await queryRunner.query(`ALTER TABLE \`${SOURCES}\` DROP COLUMN \`last_gap_scan_date\``);
  }
}
