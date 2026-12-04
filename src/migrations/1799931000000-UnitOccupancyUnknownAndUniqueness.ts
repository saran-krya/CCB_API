import { MigrationInterface, QueryRunner } from 'typeorm';

const METADATA_TABLE = 'typeorm_metadata';
const METADATA_TYPE = 'GENERATED_COLUMN';

/**
 * Supabase master-data integration (approved 2026-11-29) — what a unit's occupancy means, and the database guard that a property never holds two live units with the same number.
 *
 * 1. OCCUPANCY HAS A THIRD, HONEST VALUE. `units.occupancy_status` was ENUM('occupied','vacant') DEFAULT 'vacant', and the synchronization stamped every unit it created `vacant` — a fact nobody had stated. It
 *    becomes ENUM('occupied','vacant','unknown') DEFAULT 'unknown' (appended: an instant, in-place change). From now on a unit starts `unknown` ("Unknown / Not Registered") and only a confirmed move-in or
 *    move-out (`unit_occupancy_events`) changes it.
 *
 * 2. EXISTING UNITS ARE NOT BULK-CONVERTED BLINDLY. A `vacant` unit becomes `unknown` ONLY when every piece of evidence says the `vacant` was a default stamp and not a statement: the unit was created by a
 *    synchronization (it has a source mapping), nobody ever changed its occupancy (no audit row mentions it), it has no tenant, no customer (ever, deleted or not), no additional-unit link, no registration
 *    request, no meter assignment and no meter. Each converted unit gets an audit row naming this migration. Every other `vacant` unit — and every `occupied` one — is left exactly as it is.
 *
 * 3. ONE LIVE UNIT NUMBER PER PROPERTY. Until now only `business_code` was unique on `units`: the same number could be created twice in a property by any path that did not check first. A database-computed key,
 *    `live_unit_key` = `property_id:unit_number` while the unit is not soft-deleted (else NULL), gets a UNIQUE index — atomic whatever the code path, and a soft-deleted unit never blocks its number. It is mapped on
 *    the entity and registered in `typeorm_metadata` exactly like `meter_assignments.open_unit_key` (so the developer-machine schema sync does not re-issue an ALTER at every start). The guard is added ONLY after
 *    the data is checked: if any live property already holds a duplicate number the migration STOPS, listing them, and changes nothing.
 *
 * 4. `unit_occupancy_events` — NEW: one row per confirmed move-in / move-out (who confirmed it, when, which customer, what the occupancy was before and became). Rows are never edited or deleted.
 *
 * Idempotent against a retried run and against a developer database where schema sync already created something from the entities. `down()` refuses to go back while any unit is `unknown` or any event exists.
 */
export class UnitOccupancyUnknownAndUniqueness1799931000000 implements MigrationInterface {
  name = 'UnitOccupancyUnknownAndUniqueness1799931000000';

  /** MUST equal LIVE_UNIT_KEY_EXPRESSION in modules/unit/unit.constants.ts (a spec checks): TypeORM compares the registered text with the entity's. */
  static readonly LIVE_UNIT_KEY_EXPRESSION = "CASE WHEN `deleted_at` IS NULL THEN CONCAT(`property_id`, ':', `unit_number`) ELSE NULL END";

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

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasTable(queryRunner, 'units'))) return; // a fresh database: the baseline creates `units` from the entity (already in its final shape)

    // ── 1. the occupancy ENUM ──────────────────────────────────────────────────────────────────────
    const typeRows = await queryRunner.query("SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'units' AND COLUMN_NAME = 'occupancy_status'");
    const occupancyType = typeRows.length ? String(typeRows[0].t) : '';
    if (!occupancyType.includes("'unknown'")) {
      await queryRunner.query("ALTER TABLE `units` MODIFY COLUMN `occupancy_status` enum('occupied','vacant','unknown') NOT NULL DEFAULT 'unknown'");
    } else {
      // already has the value (schema sync): make sure the default is the honest one too
      await queryRunner.query("ALTER TABLE `units` ALTER COLUMN `occupancy_status` SET DEFAULT 'unknown'");
    }

    // ── 3a. duplicates are checked BEFORE the guard is added; a duplicate stops the migration with nothing changed beyond the (harmless) enum above ─
    if (!(await this.hasColumn(queryRunner, 'units', 'live_unit_key'))) {
      const duplicates: Array<{ property_id: number; unit_number: string; n: number; ids: string }> = await queryRunner.query(
        `SELECT property_id, unit_number, COUNT(*) AS n, GROUP_CONCAT(id ORDER BY id) AS ids
           FROM units WHERE deleted_at IS NULL GROUP BY property_id, unit_number HAVING COUNT(*) > 1`,
      );
      if (duplicates.length > 0) {
        const list = duplicates.slice(0, 20).map((d) => `property ${d.property_id} unit "${d.unit_number}" x${d.n} (ids ${d.ids})`).join('; ');
        throw new Error(
          `Refusing to add the unique guard on (property_id, unit_number): ${duplicates.length} live duplicate(s) exist: ${list}. ` +
            'Resolve them (archive or renumber the extra units) and run the migration again; nothing has been changed for the guard.',
        );
      }
      await queryRunner.query(
        `ALTER TABLE \`units\` ADD COLUMN \`live_unit_key\` varchar(64) GENERATED ALWAYS AS (${UnitOccupancyUnknownAndUniqueness1799931000000.LIVE_UNIT_KEY_EXPRESSION}) VIRTUAL`,
      );
    }
    if (!(await this.hasIndex(queryRunner, 'units', 'UQ_units_property_unit_live'))) {
      await queryRunner.query('CREATE UNIQUE INDEX `UQ_units_property_unit_live` ON `units` (`live_unit_key`)');
    }

    // ── 3b. register the generated column with TypeORM (see the class comment) ─────────────────────
    if (!(await this.hasTable(queryRunner, METADATA_TABLE))) {
      await queryRunner.query(
        'CREATE TABLE `typeorm_metadata` (`type` varchar(255) NOT NULL, `database` varchar(255) NULL, `schema` varchar(255) NULL, `table` varchar(255) NULL, `name` varchar(255) NULL, `value` text NULL) ENGINE=InnoDB',
      );
    }
    const registered = await this.count(
      queryRunner,
      'SELECT COUNT(*) AS cnt FROM `typeorm_metadata` WHERE `type` = ? AND `schema` = DATABASE() AND `table` = ? AND `name` = ?',
      [METADATA_TYPE, 'units', 'live_unit_key'],
    );
    if (registered === 0) {
      await queryRunner.query('INSERT INTO `typeorm_metadata` (`type`, `schema`, `table`, `name`, `value`) VALUES (?, DATABASE(), ?, ?, ?)', [
        METADATA_TYPE,
        'units',
        'live_unit_key',
        UnitOccupancyUnknownAndUniqueness1799931000000.LIVE_UNIT_KEY_EXPRESSION,
      ]);
    }

    // ── 4. the move-in / move-out history ──────────────────────────────────────────────────────────
    if (!(await this.hasTable(queryRunner, 'unit_occupancy_events'))) {
      await queryRunner.query(`
        CREATE TABLE \`unit_occupancy_events\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          \`deleted_at\` datetime(6) NULL,
          \`unit_id\` int NOT NULL,
          \`event_type\` enum('move_in','move_out') NOT NULL,
          \`effective_date\` date NOT NULL,
          \`customer_id\` int NULL,
          \`previous_status\` enum('occupied','vacant','unknown') NOT NULL,
          \`new_status\` enum('occupied','vacant','unknown') NOT NULL,
          \`notes\` varchar(500) NULL,
          \`confirmed_by_id\` int NULL,
          \`confirmed_at\` datetime(6) NOT NULL,
          INDEX \`IDX_uoe_unit_effective\` (\`unit_id\`, \`effective_date\`),
          PRIMARY KEY (\`id\`),
          CONSTRAINT \`FK_uoe_unit\` FOREIGN KEY (\`unit_id\`) REFERENCES \`units\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION,
          CONSTRAINT \`FK_uoe_customer\` FOREIGN KEY (\`customer_id\`) REFERENCES \`customers\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION,
          CONSTRAINT \`FK_uoe_confirmed_by\` FOREIGN KEY (\`confirmed_by_id\`) REFERENCES \`users\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }

    // ── 2. the evidence-gated conversion (see the class comment) ───────────────────────────────────
    await this.convertDefaultVacantUnits(queryRunner);
  }

  /** `vacant` → `unknown` for a unit whose `vacant` is demonstrably a default stamp — each one audited. Everything else stays untouched. */
  private async convertDefaultVacantUnits(queryRunner: QueryRunner): Promise<void> {
    const tables = ['entity_source_mappings', 'audit_logs', 'customers', 'customer_additional_units', 'registration_request_units', 'meter_assignments', 'sub_meters'];
    for (const table of tables) {
      if (!(await this.hasTable(queryRunner, table))) {
        console.warn(`[UnitOccupancyUnknownAndUniqueness] "${table}" does not exist, so the evidence cannot be checked: no unit is converted to unknown.`);
        return;
      }
    }
    await queryRunner.query('DROP TEMPORARY TABLE IF EXISTS `tmp_unit_default_vacant`');
    await queryRunner.query(`
      CREATE TEMPORARY TABLE \`tmp_unit_default_vacant\` AS
      SELECT u.id
        FROM units u
       WHERE u.deleted_at IS NULL
         AND u.occupancy_status = 'vacant'
         AND (u.tenant_id IS NULL OR u.tenant_id = '')
         AND EXISTS (SELECT 1 FROM entity_source_mappings m WHERE m.entity_type = 'units' AND m.entity_id = u.id)
         AND NOT EXISTS (SELECT 1 FROM audit_logs a WHERE a.module_name = 'units' AND a.entity_id = u.id AND a.action = 'UPDATE'
                           AND (a.old_value LIKE '%occupancyStatus%' OR a.new_value LIKE '%occupancyStatus%'))
         AND NOT EXISTS (SELECT 1 FROM customers c WHERE c.unit_id = u.id)
         AND NOT EXISTS (SELECT 1 FROM customer_additional_units cau WHERE cau.unit_id = u.id)
         AND NOT EXISTS (SELECT 1 FROM registration_request_units rru WHERE rru.unit_id = u.id)
         AND NOT EXISTS (SELECT 1 FROM meter_assignments ma WHERE ma.unit_id = u.id)
         AND NOT EXISTS (SELECT 1 FROM sub_meters sm WHERE sm.unit_id = u.id)
    `);
    const [{ eligible }] = await queryRunner.query('SELECT COUNT(*) AS eligible FROM `tmp_unit_default_vacant`');
    const [{ vacantTotal }] = await queryRunner.query("SELECT COUNT(*) AS vacantTotal FROM `units` WHERE `deleted_at` IS NULL AND `occupancy_status` = 'vacant'");
    if (Number(eligible) > 0) {
      await queryRunner.query(`
        INSERT INTO \`audit_logs\` (\`module_name\`, \`entity_id\`, \`action\`, \`old_value\`, \`new_value\`, \`performed_by\`, \`actor_type\`)
        SELECT 'units', t.id, 'UPDATE', '{"occupancyStatus":"vacant"}',
               '{"occupancyStatus":"unknown","reason":"migration 1799931000000: vacant was the default stamped at creation; no move-in, move-out, customer, registration or meter evidence exists"}',
               NULL, 'system'
          FROM \`tmp_unit_default_vacant\` t
      `);
      await queryRunner.query("UPDATE `units` u JOIN `tmp_unit_default_vacant` t ON t.id = u.id SET u.occupancy_status = 'unknown'");
    }
    await queryRunner.query('DROP TEMPORARY TABLE `tmp_unit_default_vacant`');
    console.log(`[UnitOccupancyUnknownAndUniqueness] vacant units: ${vacantTotal}; converted to unknown (default stamp, no evidence of any occupancy): ${eligible}; left as vacant: ${Number(vacantTotal) - Number(eligible)}.`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (await this.hasTable(queryRunner, 'unit_occupancy_events')) {
      if ((await this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM `unit_occupancy_events`')) > 0) {
        throw new Error('Refusing to drop unit_occupancy_events: it is the record of confirmed move-ins and move-outs.');
      }
      await queryRunner.query('DROP TABLE `unit_occupancy_events`');
    }
    if (await this.hasIndex(queryRunner, 'units', 'UQ_units_property_unit_live')) await queryRunner.query('DROP INDEX `UQ_units_property_unit_live` ON `units`');
    if (await this.hasColumn(queryRunner, 'units', 'live_unit_key')) await queryRunner.query('ALTER TABLE `units` DROP COLUMN `live_unit_key`');
    if (await this.hasTable(queryRunner, METADATA_TABLE)) {
      await queryRunner.query('DELETE FROM `typeorm_metadata` WHERE `type` = ? AND `schema` = DATABASE() AND `table` = ? AND `name` = ?', [METADATA_TYPE, 'units', 'live_unit_key']);
    }
    if ((await this.count(queryRunner, "SELECT COUNT(*) AS cnt FROM `units` WHERE `occupancy_status` = 'unknown'")) > 0) {
      throw new Error("Refusing to remove the 'unknown' occupancy value: units still hold it. Their occupancy has to be confirmed (move-in / move-out) first.");
    }
    await queryRunner.query("ALTER TABLE `units` MODIFY COLUMN `occupancy_status` enum('occupied','vacant') NOT NULL DEFAULT 'vacant'");
  }
}
