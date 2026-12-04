import { MigrationInterface, QueryRunner } from 'typeorm';

const METADATA_TABLE = 'typeorm_metadata';
const METADATA_TYPE = 'GENERATED_COLUMN';

/**
 * Meter inventory integration — integrity (2026-11-30). Two things the database has to guarantee, because the application can only promise them:
 *
 * 1. ONE SERIAL NUMBER, ONE METER — WHATEVER THE SPELLING. `master_meters.serial_number` and `sub_meters.serial_number` each had a plain UNIQUE index, which treats `SN-001`, `sn-001` and ` SN-001` as three
 *    different meters (the collation is case-insensitive for comparison, but a trailing / doubled space or a tab is a different string). Each table gets `serial_key` — a VIRTUAL column the DATABASE computes
 *    (trim, collapse every run of whitespace to one space, upper-case; NULL when blank) — with a UNIQUE index: two writers racing the same serial number, from any code path, cannot both succeed. The old
 *    plain unique indexes STAY (nothing is weakened). The expression is the one the application uses to compare (SERIAL_KEY_EXPRESSION in modules/meter/meter-serial.util.ts).
 *    A serial number held by a master meter and a sub meter cannot be one index (they are two tables): that rule is enforced by the application under a per-serial lock, inside the writing transaction.
 *    Any pair that already exists is REPORTED by this migration (a warning, never a block): it needs a person, not a script.
 *    The guard is added ONLY after the data is checked: if a table already holds two meters whose serial numbers normalise to the same key the migration STOPS, listing them, and changes nothing.
 *
 * 2. A SOURCE'S VERSION OF A RECORD IS KEPT EXACTLY. `entity_source_mappings.external_updated_at`, `meter_sync_reviews.external_updated_at` and `sync_failed_records.external_updated_at` become
 *    `datetime(6)`. A column without fractional seconds ROUNDS: a provider version of 11:11:23.532 was stored as 11:11:24, so the record that had just been applied looked "older than the version CCB
 *    already holds" for ever (and a version a moment later looked equal). Widening is lossless: every stored value keeps its value and gains `.000000`.
 *
 * Both generated columns are mapped on their entities and registered in `typeorm_metadata` exactly like `meter_assignments.open_unit_key` (so the developer-machine schema sync neither drops the column nor
 * re-issues an ALTER at every start).
 *
 * Idempotent against a retried run and against a developer database where schema sync already created the columns, indexes and the wider timestamps from the entities (it did, on the developer machine this
 * was written on): every step checks first and skips what is there. `down()` removes the two guards and their registrations; it leaves the timestamps at `datetime(6)` (narrowing could only lose precision).
 */
export class MeterInventoryIntegrity1799950000000 implements MigrationInterface {
  name = 'MeterInventoryIntegrity1799950000000';

  /** MUST equal SERIAL_KEY_EXPRESSION in modules/meter/meter-serial.util.ts (a spec checks): TypeORM compares the registered text with the entity's. */
  static readonly SERIAL_KEY_EXPRESSION = "NULLIF(UPPER(TRIM(REGEXP_REPLACE(`serial_number`, '[[:space:]]+', ' '))), '')";

  /** Table, unique index. */
  static readonly GUARDED_TABLES: ReadonlyArray<readonly [string, string]> = [
    ['master_meters', 'UQ_master_meters_serial_key'],
    ['sub_meters', 'UQ_sub_meters_serial_key'],
  ];

  /** The columns that hold a source's version of a record. */
  static readonly VERSION_COLUMNS: ReadonlyArray<readonly [string, string]> = [
    ['entity_source_mappings', 'external_updated_at'],
    ['meter_sync_reviews', 'external_updated_at'],
    ['sync_failed_records', 'external_updated_at'],
  ];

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

  /** The key expression over another column reference (`m.serial_number`). */
  private keyOver(column: string): string {
    return MeterInventoryIntegrity1799950000000.SERIAL_KEY_EXPRESSION.replace(/`serial_number`/g, column);
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    // ── 1a. check the data BEFORE anything is changed: two meters of one table that share a key would make the unique index fail ─────────
    for (const [table, index] of MeterInventoryIntegrity1799950000000.GUARDED_TABLES) {
      if (!(await this.hasTable(queryRunner, table))) continue; // a fresh database: the baseline creates the table from the entity (already in its final shape)
      if (!(await this.hasColumn(queryRunner, table, 'serial_key')) || !(await this.hasIndex(queryRunner, table, index))) {
        const duplicates: Array<{ serial_key: string; n: number; ids: string }> = await queryRunner.query(
          `SELECT t.k AS serial_key, COUNT(*) AS n, GROUP_CONCAT(t.id ORDER BY t.id) AS ids
             FROM (SELECT id, ${this.keyOver('`serial_number`')} AS k FROM \`${table}\`) t
            WHERE t.k IS NOT NULL GROUP BY t.k HAVING COUNT(*) > 1`,
        );
        if (duplicates.length > 0) {
          const list = duplicates.slice(0, 20).map((d) => `"${d.serial_key}" x${d.n} (ids ${d.ids})`).join('; ');
          throw new Error(
            `Refusing to add the unique serial-number guard on ${table}: ${duplicates.length} serial number(s) are held more than once once case and whitespace are ignored: ${list}. ` +
              'Correct them (the meters are different physical devices, or one is a duplicate to retire) and run the migration again; nothing has been changed.',
          );
        }
      }
    }

    // ── 1b. report (never block on) a serial number held by a master meter AND a sub meter: the application refuses new ones; an existing pair needs a person ─
    if ((await this.hasTable(queryRunner, 'master_meters')) && (await this.hasTable(queryRunner, 'sub_meters'))) {
      const crossKind: Array<{ master_id: number; sub_id: number; serial_number: string }> = await queryRunner.query(
        `SELECT m.id AS master_id, s.id AS sub_id, m.serial_number AS serial_number
           FROM master_meters m JOIN sub_meters s ON ${this.keyOver('m.`serial_number`')} = ${this.keyOver('s.`serial_number`')}
          WHERE ${this.keyOver('m.`serial_number`')} IS NOT NULL
          ORDER BY m.id, s.id LIMIT 50`,
      );
      if (crossKind.length > 0) {
        const list = crossKind.slice(0, 20).map((d) => `"${d.serial_number}" (master meter ${d.master_id}, sub meter ${d.sub_id})`).join('; ');
        console.warn(`[MeterInventoryIntegrity] ${crossKind.length} serial number(s) are held by BOTH a master meter and a sub meter: ${list}. They are left as they are; resolve them in Meter Inventory.`);
      }
    }

    // ── 1c. the generated column, its unique index, and its registration with TypeORM (see the class comment) ──────────────────────────
    let metadataReady = false;
    for (const [table, index] of MeterInventoryIntegrity1799950000000.GUARDED_TABLES) {
      if (!(await this.hasTable(queryRunner, table))) continue;
      if (!metadataReady) {
        if (!(await this.hasTable(queryRunner, METADATA_TABLE))) {
          await queryRunner.query(
            'CREATE TABLE `typeorm_metadata` (`type` varchar(255) NOT NULL, `database` varchar(255) NULL, `schema` varchar(255) NULL, `table` varchar(255) NULL, `name` varchar(255) NULL, `value` text NULL) ENGINE=InnoDB',
          );
        }
        metadataReady = true;
      }
      if (!(await this.hasColumn(queryRunner, table, 'serial_key'))) {
        await queryRunner.query(
          `ALTER TABLE \`${table}\` ADD COLUMN \`serial_key\` varchar(100) GENERATED ALWAYS AS (${MeterInventoryIntegrity1799950000000.SERIAL_KEY_EXPRESSION}) VIRTUAL`,
        );
      }
      if (!(await this.hasIndex(queryRunner, table, index))) {
        await queryRunner.query(`CREATE UNIQUE INDEX \`${index}\` ON \`${table}\` (\`serial_key\`)`);
      }
      const registered = await this.count(
        queryRunner,
        'SELECT COUNT(*) AS cnt FROM `typeorm_metadata` WHERE `type` = ? AND `schema` = DATABASE() AND `table` = ? AND `name` = ?',
        [METADATA_TYPE, table, 'serial_key'],
      );
      if (registered === 0) {
        await queryRunner.query('INSERT INTO `typeorm_metadata` (`type`, `schema`, `table`, `name`, `value`) VALUES (?, DATABASE(), ?, ?, ?)', [
          METADATA_TYPE,
          table,
          'serial_key',
          MeterInventoryIntegrity1799950000000.SERIAL_KEY_EXPRESSION,
        ]);
      }
    }

    // ── 2. a source's version of a record, to the microsecond ───────────────────────────────────────────────────────────────────────────
    for (const [table, column] of MeterInventoryIntegrity1799950000000.VERSION_COLUMNS) {
      if (!(await this.hasTable(queryRunner, table)) || !(await this.hasColumn(queryRunner, table, column))) continue;
      const rows: Array<{ t: string }> = await queryRunner.query(
        'SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
        [table, column],
      );
      if (String(rows[0]?.t).toLowerCase() !== 'datetime(6)') {
        await queryRunner.query(`ALTER TABLE \`${table}\` MODIFY COLUMN \`${column}\` datetime(6) NULL`);
      }
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const [table, index] of MeterInventoryIntegrity1799950000000.GUARDED_TABLES) {
      if (!(await this.hasTable(queryRunner, table))) continue;
      if (await this.hasIndex(queryRunner, table, index)) await queryRunner.query(`DROP INDEX \`${index}\` ON \`${table}\``);
      if (await this.hasColumn(queryRunner, table, 'serial_key')) await queryRunner.query(`ALTER TABLE \`${table}\` DROP COLUMN \`serial_key\``);
      if (await this.hasTable(queryRunner, METADATA_TABLE)) {
        await queryRunner.query('DELETE FROM `typeorm_metadata` WHERE `type` = ? AND `schema` = DATABASE() AND `table` = ? AND `name` = ?', [METADATA_TYPE, table, 'serial_key']);
      }
    }
    // the timestamps stay datetime(6): narrowing them could only lose precision
  }
}
