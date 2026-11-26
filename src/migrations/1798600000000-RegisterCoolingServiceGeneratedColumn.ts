import { MigrationInterface, QueryRunner } from 'typeorm';

const TABLE = 'cooling_service_agreements';
const COLUMN = 'active_unit_key';
const METADATA_TABLE = 'typeorm_metadata';
const METADATA_TYPE = 'GENERATED_COLUMN';

/**
 * Registers the generated column `cooling_service_agreements.active_unit_key` (created raw by
 * `1798500000000-CreateCoolingServiceAgreements.ts`) with TypeORM.
 *
 * Why it exists: TypeORM cannot read the expression of a MySQL generated column back from the database -- it keeps
 * it in its own `typeorm_metadata` table -- and its schema sync (the default on a developer machine) looks that
 * table up for every generated column it finds. The first migration created the column but not the table, so the
 * API failed on its next start with "Table 'typeorm_metadata' doesn't exist". `CoolingServiceAgreement` now maps the
 * column (so sync keeps it and its unique index instead of dropping them); this migration creates the metadata
 * table where it is missing -- the exact shape TypeORM itself creates -- and adds the one row for the column, so
 * sync finds the expression it expects and has nothing to change (without the row it would re-issue an ALTER on
 * the indexed column at every start). It also gives `migration:generate` / `schema:log` a table to read on
 * environments that never run sync.
 *
 * Touches no business data, and is idempotent: every step checks first, so it is safe on a database where TypeORM
 * has already created the table or the row itself, and a no-op where the column does not exist.
 */
export class RegisterCoolingServiceGeneratedColumn1798600000000 implements MigrationInterface {
  name = 'RegisterCoolingServiceGeneratedColumn1798600000000';

  /** The expression the column was created with. MUST equal `ACTIVE_UNIT_KEY_EXPRESSION` on the entity (a spec checks), because
   *  that is what TypeORM compares the registered text with. */
  static readonly ACTIVE_UNIT_KEY_EXPRESSION = "CASE WHEN `status` <> 'terminated' THEN `unit_id` ELSE NULL END";

  private async count(queryRunner: QueryRunner, sql: string, params: unknown[] = []): Promise<number> {
    const rows = await queryRunner.query(sql, params);
    return Number(rows[0].cnt);
  }

  private async hasTable(queryRunner: QueryRunner, table: string): Promise<boolean> {
    return (
      (await this.count(
        queryRunner,
        'SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
        [table],
      )) > 0
    );
  }

  private async hasColumn(queryRunner: QueryRunner, table: string, column: string): Promise<boolean> {
    return (
      (await this.count(
        queryRunner,
        'SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
        [table, column],
      )) > 0
    );
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasColumn(queryRunner, TABLE, COLUMN))) return;

    // The table, as TypeORM's own schema builder creates it for MySQL (all columns varchar(255), `value` text).
    if (!(await this.hasTable(queryRunner, METADATA_TABLE))) {
      await queryRunner.query(
        'CREATE TABLE `typeorm_metadata` (`type` varchar(255) NOT NULL, `database` varchar(255) NULL, `schema` varchar(255) NULL, `table` varchar(255) NULL, `name` varchar(255) NULL, `value` text NULL) ENGINE=InnoDB',
      );
    }

    const registered = await this.count(
      queryRunner,
      'SELECT COUNT(*) AS cnt FROM `typeorm_metadata` WHERE `type` = ? AND `schema` = DATABASE() AND `table` = ? AND `name` = ?',
      [METADATA_TYPE, TABLE, COLUMN],
    );
    if (registered === 0) {
      // MySQL keeps the database name in `schema` (the column `database` stays NULL), exactly as TypeORM writes it.
      await queryRunner.query(
        'INSERT INTO `typeorm_metadata` (`type`, `schema`, `table`, `name`, `value`) VALUES (?, DATABASE(), ?, ?, ?)',
        [METADATA_TYPE, TABLE, COLUMN, RegisterCoolingServiceGeneratedColumn1798600000000.ACTIVE_UNIT_KEY_EXPRESSION],
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasTable(queryRunner, METADATA_TABLE))) return;
    await queryRunner.query(
      'DELETE FROM `typeorm_metadata` WHERE `type` = ? AND `schema` = DATABASE() AND `table` = ? AND `name` = ?',
      [METADATA_TYPE, TABLE, COLUMN],
    );
    // The table is TypeORM's own and may hold other entries (views, other generated columns): drop it only when nothing is left.
    const remaining = await queryRunner.query('SELECT COUNT(*) AS cnt FROM `typeorm_metadata`');
    if (Number(remaining[0].cnt) === 0) await queryRunner.query('DROP TABLE `typeorm_metadata`');
  }
}
