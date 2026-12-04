import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ENTITY-SPECIFIC CODES — `units.unit_code`, `master_meters.master_meter_code`, `sub_meters.sub_meter_code`.
 *
 * A third-party provider identifies each of its records by an entity-specific code beside its numeric id (`fields.unitCode`, `fields.masterMeterCode`, `fields.subMeterCode`; and `fields.communityCode` /
 * `fields.propertyCode`, which land in the columns CCB already has for them: `communities.code` and `properties.property_code`, both NOT NULL and unique — no duplicate column is added for those two). The Meter
 * Asset Register file names records by exactly these codes, so CCB has to HOLD them as columns of their own:
 *
 *   units.unit_code                    varchar(50) NULL, UNIQUE UQ_units_unit_code
 *   master_meters.master_meter_code    varchar(50) NULL, UNIQUE UQ_master_meters_master_meter_code
 *   sub_meters.sub_meter_code          varchar(50) NULL, UNIQUE UQ_sub_meters_sub_meter_code
 *
 * Nullable, because a record that predates the column has none until it is back-filled or its source next answers; unique, because a code names one record (MySQL allows many NULLs; deleted records keep their code,
 * like every other unique key here). The provider's id stays the external id in `entity_source_mappings`, and the primary keys, unit numbers, serial numbers and the generic `business_code` columns are NOT touched.
 *
 * BACK-FILL (copy only, never overwrite): a record's code starts as the code CCB already shows for it — its `business_code` (a code the source sent, stored as sent, or CCB's own generated one) — so the screens do
 * not go blank. A code another row already holds is skipped (never a unique violation); the next sync of a source replaces the value with the code the provider gives now.
 *
 * SAFE and ADDITIVE: no row, key or column is dropped or rewritten. Idempotent: a retried run, or a developer database where the schema sync already created the columns and indexes from the entities, is fine.
 * `down()` refuses while any record holds a code that is not simply its business code — dropping the column would throw away what a provider sent.
 */
export class EntitySpecificCodes1800080000000 implements MigrationInterface {
  name = 'EntitySpecificCodes1800080000000';

  private static readonly TARGETS = [
    { table: 'units', column: 'unit_code', index: 'UQ_units_unit_code' },
    { table: 'master_meters', column: 'master_meter_code', index: 'UQ_master_meters_master_meter_code' },
    { table: 'sub_meters', column: 'sub_meter_code', index: 'UQ_sub_meters_sub_meter_code' },
  ] as const;

  private async count(queryRunner: QueryRunner, sql: string, params: unknown[] = []): Promise<number> {
    const rows = await queryRunner.query(sql, params);
    return Number(rows[0].cnt);
  }

  private hasColumn(queryRunner: QueryRunner, table: string, column: string): Promise<boolean> {
    return this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]).then((n) => n > 0);
  }

  private hasIndex(queryRunner: QueryRunner, table: string, index: string): Promise<boolean> {
    return this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?', [table, index]).then((n) => n > 0);
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const { table, column, index } of EntitySpecificCodes1800080000000.TARGETS) {
      if (!(await this.hasColumn(queryRunner, table, column))) {
        await queryRunner.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` varchar(50) NULL`);
      }
      // a unique index the schema sync created under its own generated name on this column is fine too: only a column without ANY unique index gets ours
      if (!(await this.hasIndex(queryRunner, table, index))) {
        await queryRunner.query(`CREATE UNIQUE INDEX \`${index}\` ON \`${table}\` (\`${column}\`)`);
      }
      // copy, never overwrite; a code another row already holds is skipped so the unique index can never be violated
      await queryRunner.query(
        `UPDATE \`${table}\` t LEFT JOIN \`${table}\` held ON held.\`${column}\` = t.\`business_code\` SET t.\`${column}\` = t.\`business_code\` WHERE t.\`${column}\` IS NULL AND t.\`business_code\` IS NOT NULL AND held.\`id\` IS NULL`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const { table, column, index } of [...EntitySpecificCodes1800080000000.TARGETS].reverse()) {
      if (!(await this.hasColumn(queryRunner, table, column))) continue;
      const kept = await this.count(queryRunner, `SELECT COUNT(*) AS cnt FROM \`${table}\` WHERE \`${column}\` IS NOT NULL AND (\`business_code\` IS NULL OR \`${column}\` <> \`business_code\`)`);
      if (kept > 0) throw new Error(`Refusing to revert: ${kept} ${table} row(s) hold a ${column} that is not their business code — dropping the column would lose what a provider sent.`);
      if (await this.hasIndex(queryRunner, table, index)) await queryRunner.query(`DROP INDEX \`${index}\` ON \`${table}\``);
      await queryRunner.query(`ALTER TABLE \`${table}\` DROP COLUMN \`${column}\``);
    }
  }
}
