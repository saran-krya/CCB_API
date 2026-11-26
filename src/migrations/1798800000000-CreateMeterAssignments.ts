import { MigrationInterface, QueryRunner } from 'typeorm';

const TABLE = 'meter_assignments';
const METADATA_TABLE = 'typeorm_metadata';
const METADATA_TYPE = 'GENERATED_COLUMN';

/**
 * Operational foundation — "meter assignment history" (approved 2026-11-18).
 *
 * Until now the link between a sub meter and its unit was one pointer, `sub_meters.unit_id` (UNIQUE): changing it overwrote the
 * past, a retired meter kept blocking its unit, and nothing recorded when a meter was installed, commissioned or replaced.
 * `meter_assignments` is the history: one row per period in which one meter measured one unit (effective from / to, commissioning
 * date + initial reading, final reading, who and why). `sub_meters.unit_id` is NOT touched and stays the "current" pointer, so every
 * existing reader keeps working; the application keeps pointer and history in step.
 *
 * SAFE and ADDITIVE: one new table, no existing column, index or row changed or removed. The back-fill gives every sub meter that is
 * mapped today ONE open assignment, starting at the earliest of (a) its installation date, or the day it was registered when no
 * installation date is recorded, and (b) the date of its oldest stored reading — so every reading already on file falls inside a
 * window — and never later than the day the migration runs (a mistyped future installation date must not hide today's readings). Meters without a unit get no row (they are stock).
 *
 * Two generated columns carry the "no overlapping active assignments" rule at the database level: `open_unit_key` is the unit id
 * while the assignment is open (else NULL) and `open_sub_meter_key` is the meter id while it is open; each has a UNIQUE index, and
 * MySQL treats NULLs as distinct, so closed rows never collide but a second open row for the same unit — or the same meter — is
 * refused atomically. Both columns are mapped on the entity (an unmapped generated column would be dropped by the developer-machine
 * schema sync together with its index) and registered in `typeorm_metadata` below, which is what keeps that sync from re-issuing an
 * ALTER on them at every start (the lesson of `1798600000000-RegisterCoolingServiceGeneratedColumn.ts`).
 *
 * Idempotent against a retried run and against a developer database where schema sync already created the table from the entity:
 * every step checks first. `down()` refuses to drop the table once it holds a row — it is the only record of when meters were
 * installed, replaced or moved, so dropping it is effectively permanent once this has run against real data.
 */
export class CreateMeterAssignments1798800000000 implements MigrationInterface {
  name = 'CreateMeterAssignments1798800000000';

  /** MUST equal OPEN_UNIT_KEY_EXPRESSION / OPEN_SUB_METER_KEY_EXPRESSION in meter-assignment.constants.ts (a spec checks): TypeORM
   *  compares the registered text with the entity's. */
  static readonly OPEN_UNIT_KEY_EXPRESSION = 'CASE WHEN `effective_to` IS NULL AND `deleted_at` IS NULL THEN `unit_id` ELSE NULL END';
  static readonly OPEN_SUB_METER_KEY_EXPRESSION = 'CASE WHEN `effective_to` IS NULL AND `deleted_at` IS NULL THEN `sub_meter_id` ELSE NULL END';

  private async count(queryRunner: QueryRunner, sql: string, params: unknown[] = []): Promise<number> {
    const rows = await queryRunner.query(sql, params);
    return Number(rows[0].cnt);
  }

  private hasTable(queryRunner: QueryRunner, table: string): Promise<boolean> {
    return this.count(
      queryRunner,
      'SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
      [table],
    ).then((n) => n > 0);
  }

  private hasForeignKeyOnColumn(queryRunner: QueryRunner, table: string, column: string): Promise<boolean> {
    return this.count(
      queryRunner,
      `SELECT COUNT(*) AS cnt FROM information_schema.KEY_COLUMN_USAGE
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL`,
      [table, column],
    ).then((n) => n > 0);
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    // ── 1. the table (with both generated keys and their unique indexes) ─────────────────────────
    if (!(await this.hasTable(queryRunner, TABLE))) {
      await queryRunner.query(`
        CREATE TABLE \`meter_assignments\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          \`deleted_at\` datetime(6) NULL,
          \`sub_meter_id\` int NOT NULL,
          \`unit_id\` int NOT NULL,
          \`effective_from\` date NOT NULL,
          \`effective_to\` date NULL,
          \`end_reason\` varchar(20) NULL,
          \`commissioned_on\` date NULL,
          \`initial_reading\` decimal(14,4) NULL,
          \`final_reading\` decimal(14,4) NULL,
          \`notes\` varchar(500) NULL,
          \`end_notes\` varchar(500) NULL,
          \`assigned_by_id\` int NULL,
          \`ended_by_id\` int NULL,
          \`open_unit_key\` int GENERATED ALWAYS AS (${CreateMeterAssignments1798800000000.OPEN_UNIT_KEY_EXPRESSION}) VIRTUAL,
          \`open_sub_meter_key\` int GENERATED ALWAYS AS (${CreateMeterAssignments1798800000000.OPEN_SUB_METER_KEY_EXPRESSION}) VIRTUAL,
          PRIMARY KEY (\`id\`),
          UNIQUE INDEX \`UQ_ma_open_unit\` (\`open_unit_key\`),
          UNIQUE INDEX \`UQ_ma_open_sub_meter\` (\`open_sub_meter_key\`),
          INDEX \`IDX_ma_unit_from\` (\`unit_id\`, \`effective_from\`),
          INDEX \`IDX_ma_sub_meter_from\` (\`sub_meter_id\`, \`effective_from\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }

    // ── 2. register the generated columns with TypeORM (see the class comment) ────────────────────
    if (!(await this.hasTable(queryRunner, METADATA_TABLE))) {
      // The table as TypeORM's own schema builder creates it for MySQL (all columns varchar(255), `value` text).
      await queryRunner.query(
        'CREATE TABLE `typeorm_metadata` (`type` varchar(255) NOT NULL, `database` varchar(255) NULL, `schema` varchar(255) NULL, `table` varchar(255) NULL, `name` varchar(255) NULL, `value` text NULL) ENGINE=InnoDB',
      );
    }
    for (const [name, expression] of [
      ['open_unit_key', CreateMeterAssignments1798800000000.OPEN_UNIT_KEY_EXPRESSION],
      ['open_sub_meter_key', CreateMeterAssignments1798800000000.OPEN_SUB_METER_KEY_EXPRESSION],
    ] as const) {
      const registered = await this.count(
        queryRunner,
        'SELECT COUNT(*) AS cnt FROM `typeorm_metadata` WHERE `type` = ? AND `schema` = DATABASE() AND `table` = ? AND `name` = ?',
        [METADATA_TYPE, TABLE, name],
      );
      if (registered === 0) {
        // MySQL keeps the database name in `schema` (the column `database` stays NULL), exactly as TypeORM writes it.
        await queryRunner.query(
          'INSERT INTO `typeorm_metadata` (`type`, `schema`, `table`, `name`, `value`) VALUES (?, DATABASE(), ?, ?, ?)',
          [METADATA_TYPE, TABLE, name, expression],
        );
      }
    }

    // ── 3. foreign keys + back-fill — skipped only on a genuinely fresh/empty database, where the referenced tables do not exist
    //       yet (migrations run before any sync/seed step would create them) ─────────────────────
    if (!(await this.hasTable(queryRunner, 'sub_meters')) || !(await this.hasTable(queryRunner, 'units'))) return;

    const foreignKeys: Array<[column: string, constraint: string, referenced: string]> = [
      ['sub_meter_id', 'FK_ma_sub_meter', 'sub_meters'],
      ['unit_id', 'FK_ma_unit', 'units'],
      ['assigned_by_id', 'FK_ma_assigned_by', 'users'],
      ['ended_by_id', 'FK_ma_ended_by', 'users'],
    ];
    for (const [column, constraint, referenced] of foreignKeys) {
      if (await this.hasForeignKeyOnColumn(queryRunner, TABLE, column)) continue;
      await queryRunner.query(
        `ALTER TABLE \`${TABLE}\` ADD CONSTRAINT \`${constraint}\` FOREIGN KEY (\`${column}\`) REFERENCES \`${referenced}\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION`,
      );
    }

    // ── 4. back-fill: one OPEN assignment per sub meter that is mapped today. `deleted_at IS NULL` is explicit because this is raw SQL;
    //       the NOT EXISTS guard makes a retried run safe. The start date is the earliest of the installation / registration date and
    //       the oldest stored reading, so no reading already on file falls outside its window. ───────
    await queryRunner.query(`
      INSERT INTO \`meter_assignments\` (\`sub_meter_id\`, \`unit_id\`, \`effective_from\`, \`notes\`, \`created_at\`, \`updated_at\`)
      SELECT s.id,
             s.unit_id,
             LEAST(
               COALESCE(s.installation_date, DATE(s.created_at)),
               COALESCE(
                 (SELECT MIN(r.reading_date) FROM meter_readings r WHERE r.sub_meter_id = s.id AND r.deleted_at IS NULL),
                 COALESCE(s.installation_date, DATE(s.created_at))
               ),
               CURDATE()
             ),
             'Back-filled from the sub meter''s existing unit mapping when assignment history was introduced',
             NOW(6),
             NOW(6)
      FROM sub_meters s
      WHERE s.unit_id IS NOT NULL
        AND s.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM meter_assignments a WHERE a.sub_meter_id = s.id)
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (await this.hasTable(queryRunner, TABLE)) {
      const rows = await queryRunner.query('SELECT COUNT(*) AS row_count FROM `meter_assignments`');
      if (Number(rows[0].row_count) > 0) {
        throw new Error(
          `Refusing to drop meter_assignments: ${rows[0].row_count} row(s) exist -- it is the only record of when meters were installed, replaced or moved. ` +
            'This is expected to be permanent once applied against real data.',
        );
      }
    }
    await queryRunner.query('DROP TABLE IF EXISTS `meter_assignments`');
    if (await this.hasTable(queryRunner, METADATA_TABLE)) {
      await queryRunner.query(
        'DELETE FROM `typeorm_metadata` WHERE `type` = ? AND `schema` = DATABASE() AND `table` = ? AND `name` IN (?, ?)',
        [METADATA_TYPE, TABLE, 'open_unit_key', 'open_sub_meter_key'],
      );
    }
  }
}
