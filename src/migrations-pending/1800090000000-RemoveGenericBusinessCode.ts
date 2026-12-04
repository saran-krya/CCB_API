import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * REMOVE THE GENERIC `business_code` FROM THE FIVE SYNCHRONIZED ENTITIES — communities, properties, units, master_meters, sub_meters.
 *
 * Each of the five now has exactly one code, its own: communities.code (`communityCode`), properties.property_code (`propertyCode`), units.unit_code (`unitCode`), master_meters.master_meter_code (`masterMeterCode`) and
 * sub_meters.sub_meter_code (`subMeterCode`). The application no longer reads or writes `business_code` on these tables; this migration takes the column away. Other modules keep theirs (customers, bill runs, billing
 * cycles, tariffs, invoices, inspections ...): NOT touched.
 *
 * NEEDS 1800080000000-EntitySpecificCodes FIRST (it adds the three code columns and copies each record's `business_code` into its own code where that is free). This migration refuses to run without them.
 *
 * NOTHING IS DROPPED UNTIL EVERYTHING IS VERIFIED (all checks run first and change nothing; one problem refuses the whole migration, listing every problem):
 *   - a record that has a `business_code` but NO code of its own, in units / master meters / sub meters, is a DUPLICATE the back-fill had to skip (another record already holds that code as its own). It is never overwritten
 *     and never discarded: the migration stops and lists each one — a person decides which record keeps the code;
 *   - nothing may depend on the column: no view, trigger, generated column or foreign key mentions it.
 *
 * WHAT IT DOES, in this order:
 *   1. ARCHIVES every non-empty `business_code` of the five tables, with the record's own code beside it, in `retired_business_codes` (unique per table + record). Nothing is lost, and a record whose generic code differed
 *      from its own (the generated COM-/PRP-/UNT-/SMT- ones) can still be looked up. Idempotent.
 *   2. RE-KEYS readings: `meter_readings.meter_id` holds the text key a reading was stored under, which for a sub meter was its business code. Where the sub meter's own code is different, the readings follow it, so a
 *      reading stays attached to its meter. Only rows linked to the sub meter (`sub_meter_id`) are touched; the unique key is (sub_meter_id, reading_date), so a re-key cannot collide. Each change is printed.
 *   3. REWRITES SAVED CONFIGURATION to today's names (no other change): an integration source's field mapping and ownership rules (`code` -> `communityCode` / `propertyCode`; a mapping onto `businessCode` is removed; a
 *      NON-EMPTY ownership list of units / master meters / sub meters gains its own code field, because the code was written implicitly before and is an ordinary field now — an empty list stays empty: "none selected"
 *      is a choice); a reading source's meter-key strategy (`business_code` -> `sub_meter_code`); a meter master import's matching rules (`business_code` -> `property_code` / `unit_code` / `sub_meter_code`) and the
 *      candidates kept on its records (`businessCode` -> `subMeterCode`). Each rewritten row is printed.
 *   4. DROPS the unique index and the column `business_code` of the five tables.
 *
 * `down()` puts the nullable column and a unique index back and restores every value from the archive (and re-keys the readings back); it cannot restore the rewritten JSON names (the application no longer reads the old
 * ones) and it keeps the archive table. Run on a copy of the database first; take a dump before the real one.
 */
export class RemoveGenericBusinessCode1800090000000 implements MigrationInterface {
  name = 'RemoveGenericBusinessCode1800090000000';

  private static readonly ARCHIVE = 'retired_business_codes';

  private static readonly TABLES = [
    { table: 'communities', code: 'code', key: 'communityCode' },
    { table: 'properties', code: 'property_code', key: 'propertyCode' },
    { table: 'units', code: 'unit_code', key: 'unitCode' },
    { table: 'master_meters', code: 'master_meter_code', key: 'masterMeterCode' },
    { table: 'sub_meters', code: 'sub_meter_code', key: 'subMeterCode' },
  ] as const;

  /** The ownable CCB field a saved ownership list gains for a non-empty list: the code these three entities used to own implicitly. */
  private static readonly IMPLICIT_OWNED: Readonly<Record<string, string>> = { units: 'unitCode', master_meters: 'masterMeterCode', sub_meters: 'subMeterCode' };

  private static readonly RENAMED: Readonly<Record<string, Readonly<Record<string, string>>>> = { communities: { code: 'communityCode' }, properties: { code: 'propertyCode' } };

  private async count(queryRunner: QueryRunner, sql: string, params: unknown[] = []): Promise<number> {
    const rows = await queryRunner.query(sql, params);
    return Number(rows[0].cnt);
  }

  private hasColumn(queryRunner: QueryRunner, table: string, column: string): Promise<boolean> {
    return this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]).then((n) => n > 0);
  }

  private hasTable(queryRunner: QueryRunner, table: string): Promise<boolean> {
    return this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]).then((n) => n > 0);
  }

  private log(message: string): void {
    // eslint-disable-next-line no-console
    console.log(`[RemoveGenericBusinessCode] ${message}`);
  }

  /** Everything that must be true before anything is changed; returns the problems, empty when it is safe. */
  private async verify(queryRunner: QueryRunner): Promise<string[]> {
    const problems: string[] = [];
    for (const { table, code } of RemoveGenericBusinessCode1800090000000.TABLES) {
      if (!(await this.hasColumn(queryRunner, table, code))) {
        problems.push(`${table}.${code} does not exist — run 1800080000000-EntitySpecificCodes first`);
        continue;
      }
      if (!(await this.hasColumn(queryRunner, table, 'business_code'))) continue; // already dropped
      // a duplicate the back-fill skipped: the generic code is the only copy of what this record was called
      const stranded: Array<{ id: number; business_code: string }> = await queryRunner.query(`SELECT id, business_code FROM \`${table}\` WHERE business_code IS NOT NULL AND \`${code}\` IS NULL ORDER BY id LIMIT 20`);
      if (stranded.length > 0) {
        const shown = stranded.map((row) => `#${row.id} "${row.business_code}"`).join(', ');
        problems.push(`${table}: ${stranded.length}${stranded.length === 20 ? '+' : ''} record(s) have a business_code but no ${code} (1800080000000 has not run, or skipped it because another record already holds that code): ${shown}. Decide which record keeps each code, then run again`);
      }
    }
    const dependants: Array<{ kind: string; name: string }> = await queryRunner.query(
      `SELECT 'view' AS kind, TABLE_NAME AS name FROM information_schema.VIEWS WHERE TABLE_SCHEMA = DATABASE() AND VIEW_DEFINITION LIKE '%business_code%'
       UNION ALL SELECT 'trigger', TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND ACTION_STATEMENT LIKE '%business_code%'
       UNION ALL SELECT 'generated column', CONCAT(TABLE_NAME, '.', COLUMN_NAME) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND GENERATION_EXPRESSION LIKE '%business_code%'
       UNION ALL SELECT 'foreign key', CONCAT(TABLE_NAME, '.', COLUMN_NAME) FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_COLUMN_NAME = 'business_code' AND REFERENCED_TABLE_NAME IN ('communities','properties','units','master_meters','sub_meters')`,
    );
    for (const d of dependants) problems.push(`a ${d.kind} depends on business_code: ${d.name}`);
    return problems;
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    const problems = await this.verify(queryRunner);
    if (problems.length > 0) throw new Error(`Refusing to remove the generic business_code — nothing was changed:\n - ${problems.join('\n - ')}`);

    await this.archive(queryRunner);
    await this.rekeyReadings(queryRunner);
    await this.rewriteSavedConfiguration(queryRunner);
    await this.dropColumns(queryRunner);
  }

  // ── 1. archive ─────────────────────────────────────────────────────────────────────────────────────────────────

  private async archive(queryRunner: QueryRunner): Promise<void> {
    const archive = RemoveGenericBusinessCode1800090000000.ARCHIVE;
    if (!(await this.hasTable(queryRunner, archive))) {
      await queryRunner.query(
        `CREATE TABLE \`${archive}\` (
           \`id\` int NOT NULL AUTO_INCREMENT,
           \`table_name\` varchar(64) NOT NULL,
           \`entity_id\` int NOT NULL,
           \`business_code\` varchar(20) NOT NULL,
           \`entity_code\` varchar(50) NULL,
           \`retired_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
           PRIMARY KEY (\`id\`),
           UNIQUE KEY \`UQ_retired_business_codes_record\` (\`table_name\`, \`entity_id\`)
         ) ENGINE=InnoDB`,
      );
    }
    for (const { table, code } of RemoveGenericBusinessCode1800090000000.TABLES) {
      if (!(await this.hasColumn(queryRunner, table, 'business_code'))) continue;
      const result = await queryRunner.query(
        `INSERT IGNORE INTO \`${archive}\` (table_name, entity_id, business_code, entity_code) SELECT ?, id, business_code, \`${code}\` FROM \`${table}\` WHERE business_code IS NOT NULL`,
        [table],
      );
      this.log(`archived ${Number(result?.affectedRows ?? 0)} business_code value(s) of ${table} into ${archive}`);
    }
  }

  // ── 2. readings follow the sub meter's own code ────────────────────────────────────────────────────────────────

  private async rekeyReadings(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasColumn(queryRunner, 'sub_meters', 'business_code'))) return;
    const changes: Array<{ id: number; from: string; to: string; readings: number }> = await queryRunner.query(
      `SELECT s.id AS id, s.business_code AS \`from\`, s.sub_meter_code AS \`to\`, COUNT(r.id) AS readings
         FROM sub_meters s JOIN meter_readings r ON r.sub_meter_id = s.id AND r.meter_id = s.business_code
        WHERE s.business_code IS NOT NULL AND s.sub_meter_code IS NOT NULL AND s.sub_meter_code <> s.business_code
        GROUP BY s.id, s.business_code, s.sub_meter_code`,
    );
    for (const c of changes) this.log(`readings re-keyed: sub meter #${c.id}  meter_id "${c.from}" -> "${c.to}"  (${Number(c.readings)} reading(s))`);
    if (changes.length === 0) {
      this.log('readings re-keyed: none (no sub meter has a different business_code and sub_meter_code with readings under it)');
      return;
    }
    await queryRunner.query(
      `UPDATE meter_readings r JOIN sub_meters s ON s.id = r.sub_meter_id AND r.meter_id = s.business_code
          SET r.meter_id = s.sub_meter_code
        WHERE s.business_code IS NOT NULL AND s.sub_meter_code IS NOT NULL AND s.sub_meter_code <> s.business_code`,
    );
  }

  // ── 3. saved configuration, rewritten to today's names ─────────────────────────────────────────────────────────

  private static readonly isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

  private asJson(value: unknown): unknown {
    if (typeof value !== 'string') return value;
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }

  /** Reads each row's JSON column, transforms it, and writes it back only when the transform changed it. */
  private async rewriteJson(queryRunner: QueryRunner, table: string, columns: string[], transform: (row: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
    if (!(await this.hasTable(queryRunner, table))) return;
    for (const column of columns) if (!(await this.hasColumn(queryRunner, table, column))) return;
    const rows: Array<Record<string, unknown>> = await queryRunner.query(`SELECT id, ${columns.map((c) => `\`${c}\``).join(', ')} FROM \`${table}\` WHERE ${columns.map((c) => `\`${c}\` IS NOT NULL`).join(' OR ')}`);
    for (const row of rows) {
      const before: Record<string, unknown> = {};
      for (const column of columns) before[column] = this.asJson(row[column]);
      const after = transform(before);
      const changed = columns.filter((column) => JSON.stringify(before[column]) !== JSON.stringify(after[column]));
      if (changed.length === 0) continue;
      for (const column of changed) {
        await queryRunner.query(`UPDATE \`${table}\` SET \`${column}\` = ? WHERE id = ?`, [after[column] === null ? null : JSON.stringify(after[column]), row.id]);
        this.log(`${table} #${row.id}.${column}: ${JSON.stringify(before[column])} -> ${JSON.stringify(after[column])}`);
      }
    }
  }

  private renameTarget(entityType: string, name: string): string | null {
    if (name === 'businessCode') return null;
    return RemoveGenericBusinessCode1800090000000.RENAMED[entityType]?.[name] ?? name;
  }

  private rewriteFieldMapping(stored: unknown): unknown {
    const isObject = RemoveGenericBusinessCode1800090000000.isObject;
    if (!isObject(stored)) return stored;
    const dropRetired = (map: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(map).filter(([, ccb]) => ccb !== 'businessCode'));
    const renameMap = (entityType: string, map: Record<string, unknown>): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      for (const [provider, ccb] of Object.entries(map)) {
        if (typeof ccb !== 'string') {
          out[provider] = ccb; // a null ("do not map this one") stays
          continue;
        }
        const next = this.renameTarget(entityType, ccb);
        if (next !== null) out[provider] = next;
      }
      return out;
    };
    const scoped = isObject(stored.entities) || isObject(stored.default) || isObject(stored.rules);
    if (!scoped) return dropRetired(stored); // a flat map applies to every entity: `code` is read per entity when a record is mapped, only `businessCode` can be removed here
    const next: Record<string, unknown> = { ...stored };
    if (isObject(stored.default)) next.default = dropRetired(stored.default);
    if (isObject(stored.entities)) next.entities = Object.fromEntries(Object.entries(stored.entities).map(([type, map]) => [type, isObject(map) ? renameMap(type, map) : map]));
    if (isObject(stored.rules)) {
      next.rules = Object.fromEntries(
        Object.entries(stored.rules).map(([type, rules]) => [
          type,
          Array.isArray(rules)
            ? rules.flatMap((rule) => {
                if (!isObject(rule) || typeof rule.target !== 'string') return [rule];
                const target = this.renameTarget(type, rule.target);
                return target === null ? [] : [target === rule.target ? rule : { ...rule, target }];
              })
            : rules,
        ]),
      );
    }
    return next;
  }

  private rewriteOwnershipRules(stored: unknown): unknown {
    const isObject = RemoveGenericBusinessCode1800090000000.isObject;
    if (!isObject(stored)) return stored;
    const out: Record<string, unknown> = {};
    for (const [entityType, list] of Object.entries(stored)) {
      if (!Array.isArray(list)) {
        out[entityType] = list;
        continue;
      }
      const next: string[] = [];
      for (const name of list) {
        const current = typeof name === 'string' ? this.renameTarget(entityType, name) : null;
        if (current !== null && !next.includes(current)) next.push(current);
      }
      // the code of a unit / master meter / sub meter was written without anyone ticking it; it is an ordinary field now, so a source that owned anything keeps owning it. An empty list stays empty.
      const implicit = RemoveGenericBusinessCode1800090000000.IMPLICIT_OWNED[entityType];
      if (implicit && list.length > 0 && !next.includes(implicit)) next.push(implicit);
      out[entityType] = next;
    }
    return out;
  }

  private async rewriteSavedConfiguration(queryRunner: QueryRunner): Promise<void> {
    const isObject = RemoveGenericBusinessCode1800090000000.isObject;

    await this.rewriteJson(queryRunner, 'integration_sources', ['field_mapping', 'ownership_rules'], (row) => ({ field_mapping: this.rewriteFieldMapping(row.field_mapping), ownership_rules: this.rewriteOwnershipRules(row.ownership_rules) }));

    await this.rewriteJson(queryRunner, 'reading_sources', ['mapping_json'], (row) => {
      const mapping = row.mapping_json;
      if (!isObject(mapping) || !isObject(mapping.meterKey) || mapping.meterKey.strategy !== 'business_code') return row;
      return { mapping_json: { ...mapping, meterKey: { ...mapping.meterKey, strategy: 'sub_meter_code' } } };
    });

    await this.rewriteJson(queryRunner, 'meter_master_imports', ['mapping_json'], (row) => {
      const mapping = row.mapping_json;
      if (!isObject(mapping) || !isObject(mapping.matching)) return row;
      const m = mapping.matching;
      const matching: Record<string, unknown> = { ...m };
      if (m.propertyKey === 'business_code') matching.propertyKey = 'property_code';
      if (m.unitKey === 'business_code') matching.unitKey = 'unit_code';
      if (m.additionalIdentifier === 'business_code') matching.additionalIdentifier = 'sub_meter_code';
      return { mapping_json: { ...mapping, matching } };
    });

    await this.rewriteJson(queryRunner, 'meter_master_records', ['candidates_json'], (row) => {
      const candidates = row.candidates_json;
      if (!Array.isArray(candidates)) return row;
      return {
        candidates_json: candidates.map((candidate) => {
          if (!isObject(candidate) || !('businessCode' in candidate)) return candidate;
          const { businessCode, ...rest } = candidate;
          return { ...rest, subMeterCode: 'subMeterCode' in rest ? rest.subMeterCode : businessCode };
        }),
      };
    });
  }

  // ── 4. drop ────────────────────────────────────────────────────────────────────────────────────────────────────

  private async dropColumns(queryRunner: QueryRunner): Promise<void> {
    for (const { table } of RemoveGenericBusinessCode1800090000000.TABLES) {
      if (!(await this.hasColumn(queryRunner, table, 'business_code'))) continue;
      // every index that covers the column (only the unique one on these tables; the names are generated, so they are looked up)
      const indexes: Array<{ name: string }> = await queryRunner.query(`SELECT DISTINCT INDEX_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'business_code' AND INDEX_NAME <> 'PRIMARY'`, [table]);
      for (const { name } of indexes) await queryRunner.query(`DROP INDEX \`${name}\` ON \`${table}\``);
      await queryRunner.query(`ALTER TABLE \`${table}\` DROP COLUMN \`business_code\``);
      this.log(`dropped ${table}.business_code`);
    }
  }

  // ── down ───────────────────────────────────────────────────────────────────────────────────────────────────────

  public async down(queryRunner: QueryRunner): Promise<void> {
    const archive = RemoveGenericBusinessCode1800090000000.ARCHIVE;
    if (!(await this.hasTable(queryRunner, archive))) throw new Error(`Refusing to revert: ${archive} is missing, so the retired business codes cannot be restored.`);
    for (const { table } of RemoveGenericBusinessCode1800090000000.TABLES) {
      if (!(await this.hasColumn(queryRunner, table, 'business_code'))) {
        await queryRunner.query(`ALTER TABLE \`${table}\` ADD COLUMN \`business_code\` varchar(20) NULL`);
        await queryRunner.query(`CREATE UNIQUE INDEX \`UQ_${table}_business_code\` ON \`${table}\` (\`business_code\`)`);
      }
      await queryRunner.query(`UPDATE \`${table}\` t JOIN \`${archive}\` a ON a.table_name = ? AND a.entity_id = t.id SET t.business_code = a.business_code WHERE t.business_code IS NULL`, [table]);
    }
    // the readings go back under the key they were stored with
    await queryRunner.query(
      `UPDATE meter_readings r JOIN sub_meters s ON s.id = r.sub_meter_id AND r.meter_id = s.sub_meter_code
          SET r.meter_id = s.business_code
        WHERE s.business_code IS NOT NULL AND s.sub_meter_code IS NOT NULL AND s.sub_meter_code <> s.business_code`,
    );
  }
}
