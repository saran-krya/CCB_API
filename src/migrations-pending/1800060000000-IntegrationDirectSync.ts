import { MigrationInterface, QueryRunner } from 'typeorm';

const ARCHIVE = 'integration_direct_sync_archive';
/** The tables of the removed cross-source machinery (relationship mapping, reference links, dependency-plan runs). Their rows are archived whole, with the table's DDL, and the tables are then dropped. */
const OBSOLETE_TABLES = ['integration_source_relationships', 'integration_reference_links', 'integration_plan_runs'] as const;
const CROSS_SOURCE_CONTEXT_KEYS = ['unitRef', 'unitMatch', 'propertyRef', 'propertyMatch'] as const;
const RETIRED_RESPONSE_KEYS = ['unitIdPath', 'propertyIdPath'] as const;
const MAPPING_TARGETS = new Set<string>(['propertyRef', 'unitRef']);

/**
 * INTEGRATION DIRECT SYNC — the simplification of the integration module: every source is independent (Company A: communities / properties / units; Company B: master / sub meters), records reach CCB by
 * REST API or by an uploaded file, and nothing is resolved across sources. This migration is the persisted half of that change.
 *
 *   SCHEMA (additive / relaxing)
 *     integration_sources.ingestion_method     'api' (default, every existing source) | 'file'
 *     sync_executions.trigger_type             + 'file_import'
 *     master_meters.property_id, sub_meters.property_id   NOT NULL -> NULL: a meter provider knows nothing of CCB's estate, so a synced master meter is unplaced until Meter Asset Mapping places it
 *
 *   CONFIG THAT IS NOW OBSOLETE — archived first (table integration_direct_sync_archive), then removed
 *     the three tables of relationship mapping / reference links / plan runs  (rows + DDL archived, tables dropped)
 *     saved API definitions: a sub meter's unitIdPath / propertyIdPath, a master meter's parentIdPath
 *     connector settings: the legacy parentSourceId / parentReference of every entity and a master meter's parentIdField
 *     field mappings that targeted the reported property / unit references (propertyRef, unitRef)
 *     the reported propertyRef / unitRef / propertyMatch / unitMatch of meter mappings and held meters
 *
 *   NEVER touched: provider records, meters, entity_source_mappings rows (only the obsolete keys of their reported context), meter assignments, mapping history, sync history. Valid same-source relationships
 *   (a property's community, a unit's property, a sub meter's master meter) are untouched.
 *
 * Idempotent (a developer database where the schema sync already applied the entity changes is fine). `down()` restores every archived piece and recreates the dropped tables; it REFUSES while a file-fed
 * source, a file import run or an unplaced meter exists (those cannot be represented in the older schema).
 */
export class IntegrationDirectSync1800060000000 implements MigrationInterface {
  name = 'IntegrationDirectSync1800060000000';

  private async rows(queryRunner: QueryRunner, sql: string, params: unknown[] = []): Promise<any[]> {
    return queryRunner.query(sql, params);
  }

  private async count(queryRunner: QueryRunner, sql: string, params: unknown[] = []): Promise<number> {
    return Number((await this.rows(queryRunner, sql, params))[0].cnt);
  }

  private hasTable(queryRunner: QueryRunner, table: string): Promise<boolean> {
    return this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]).then((n) => n > 0);
  }

  private hasColumn(queryRunner: QueryRunner, table: string, column: string): Promise<boolean> {
    return this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]).then((n) => n > 0);
  }

  private async columnType(queryRunner: QueryRunner, table: string, column: string): Promise<{ type: string; nullable: boolean } | null> {
    const found = await this.rows(queryRunner, 'SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]);
    return found.length === 0 ? null : { type: String(found[0].type), nullable: found[0].nullable === 'YES' };
  }

  private async archive(queryRunner: QueryRunner, kind: string, sourceId: number | null, refId: number | null, payload: unknown): Promise<void> {
    await queryRunner.query(`INSERT INTO \`${ARCHIVE}\` (\`kind\`, \`source_id\`, \`ref_id\`, \`payload\`) VALUES (?, ?, ?, ?)`, [kind, sourceId, refId, JSON.stringify(payload)]);
  }

  private parse(value: unknown): any {
    if (typeof value === 'string') {
      try {
        return JSON.parse(value);
      } catch {
        return null;
      }
    }
    return value ?? null;
  }

  /** A value of an archived row as the database takes it back: JSON columns as text (a datetime was archived as the database's own text and goes back as it). */
  private restorable(value: unknown): unknown {
    if (value !== null && typeof value === 'object') return JSON.stringify(value);
    return value;
  }

  /** Field mappings that target the removed reported references: entries (and rule rows) are dropped, everything else is kept as it is. */
  private cleanMapping(value: unknown): { value: unknown; changed: boolean } {
    let changed = false;
    const walk = (node: unknown): unknown => {
      if (Array.isArray(node)) {
        const kept = node.filter((item) => {
          const hit = item !== null && typeof item === 'object' && ['target', 'to', 'field', 'ccbField'].some((key) => MAPPING_TARGETS.has(String((item as Record<string, unknown>)[key])));
          if (hit) changed = true;
          return !hit;
        });
        return kept.map(walk);
      }
      if (node !== null && typeof node === 'object') {
        const out: Record<string, unknown> = {};
        for (const [key, inner] of Object.entries(node as Record<string, unknown>)) {
          if (typeof inner === 'string' && MAPPING_TARGETS.has(inner)) {
            changed = true;
            continue;
          }
          out[key] = walk(inner);
        }
        return out;
      }
      return node;
    };
    return { value: walk(value), changed };
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    // ── schema ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
    if (!(await this.hasColumn(queryRunner, 'integration_sources', 'ingestion_method'))) {
      await queryRunner.query("ALTER TABLE `integration_sources` ADD `ingestion_method` varchar(10) NOT NULL DEFAULT 'api'");
    }
    const trigger = await this.columnType(queryRunner, 'sync_executions', 'trigger_type');
    if (trigger && !trigger.type.includes('file_import')) {
      await queryRunner.query("ALTER TABLE `sync_executions` MODIFY `trigger_type` enum('manual','scheduled','webhook','file_import') NOT NULL");
    }
    for (const table of ['master_meters', 'sub_meters']) {
      const property = await this.columnType(queryRunner, table, 'property_id');
      if (property && !property.nullable) await queryRunner.query(`ALTER TABLE \`${table}\` MODIFY \`property_id\` int NULL`);
    }

    // ── the archive ──────────────────────────────────────────────────────────────────────────────────────────────────────────
    if (!(await this.hasTable(queryRunner, ARCHIVE))) {
      await queryRunner.query(`
        CREATE TABLE \`${ARCHIVE}\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`kind\` varchar(80) NOT NULL,
          \`source_id\` int NULL,
          \`ref_id\` int NULL,
          \`payload\` json NOT NULL,
          \`archived_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          INDEX \`IDX_idsa_kind\` (\`kind\`),
          PRIMARY KEY (\`id\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }

    // ── the three obsolete tables: DDL + rows archived, then dropped ─────────────────────────────────────────────────────────
    for (const table of OBSOLETE_TABLES) {
      if (!(await this.hasTable(queryRunner, table))) continue;
      const [ddl] = await this.rows(queryRunner, `SHOW CREATE TABLE \`${table}\``);
      await this.archive(queryRunner, `table_ddl:${table}`, null, null, { sql: ddl['Create Table'] });
      // the rows are archived by the database itself (JSON_OBJECT), so a datetime is kept exactly as stored — no round trip through a client time zone
      const columns = (await this.rows(queryRunner, 'SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION', [table])).map((c) => String(c.name));
      const object = columns.map((c) => `'${c}', \`${c}\``).join(', ');
      await queryRunner.query(
        `INSERT INTO \`${ARCHIVE}\` (\`kind\`, \`source_id\`, \`ref_id\`, \`payload\`) SELECT ?, ${columns.includes('source_id') ? 'source_id' : 'NULL'}, id, JSON_OBJECT(${object}) FROM \`${table}\``,
        [`table_row:${table}`],
      );
      await queryRunner.query(`DROP TABLE \`${table}\``);
    }

    // ── saved API definitions ────────────────────────────────────────────────────────────────────────────────────────────────
    if (await this.hasTable(queryRunner, 'integration_source_api_definitions')) {
      for (const row of await this.rows(queryRunner, 'SELECT id, source_id, entity_type, definition FROM integration_source_api_definitions')) {
        const definition = this.parse(row.definition);
        const response = definition?.response;
        if (!response || typeof response !== 'object') continue;
        const removed: Record<string, unknown> = {};
        for (const key of RETIRED_RESPONSE_KEYS) if (key in response) removed[key] = response[key];
        if (row.entity_type === 'master_meters' && 'parentIdPath' in response) removed.parentIdPath = response.parentIdPath;
        if (Object.keys(removed).length === 0) continue;
        await this.archive(queryRunner, 'definition_keys', row.source_id, row.id, { entityType: row.entity_type, removed });
        for (const key of Object.keys(removed)) delete response[key];
        await queryRunner.query('UPDATE integration_source_api_definitions SET definition = ? WHERE id = ?', [JSON.stringify(definition), row.id]);
      }
    }

    // ── connector settings and field mappings of the sources ─────────────────────────────────────────────────────────────────
    for (const row of await this.rows(queryRunner, 'SELECT id, connector_settings, field_mapping FROM integration_sources')) {
      const settings = this.parse(row.connector_settings);
      if (settings && typeof settings === 'object' && settings.entities && typeof settings.entities === 'object') {
        const removed: Record<string, Record<string, unknown>> = {};
        for (const [type, own] of Object.entries<any>(settings.entities)) {
          if (!own || typeof own !== 'object') continue;
          for (const key of ['parentSourceId', 'parentReference', ...(type === 'master_meters' ? ['parentIdField'] : [])]) {
            if (key in own) {
              (removed[type] ??= {})[key] = own[key];
              delete own[key];
            }
          }
        }
        if (Object.keys(removed).length > 0) {
          await this.archive(queryRunner, 'connector_settings_keys', row.id, row.id, { removed });
          await queryRunner.query('UPDATE integration_sources SET connector_settings = ? WHERE id = ?', [JSON.stringify(settings), row.id]);
        }
      }
      const mapping = this.parse(row.field_mapping);
      if (mapping) {
        const cleaned = this.cleanMapping(mapping);
        if (cleaned.changed) {
          await this.archive(queryRunner, 'field_mapping', row.id, row.id, mapping);
          await queryRunner.query('UPDATE integration_sources SET field_mapping = ? WHERE id = ?', [JSON.stringify(cleaned.value), row.id]);
        }
      }
    }

    // ── the reported property / unit references kept beside meters ───────────────────────────────────────────────────────────
    const paths = CROSS_SOURCE_CONTEXT_KEYS.map((key) => `'$.${key}'`).join(', ');
    const removeKeys = CROSS_SOURCE_CONTEXT_KEYS.map((key) => `'$.${key}'`).join(', ');
    for (const [table, column, where] of [
      ['entity_source_mappings', 'external_context', "entity_type IN ('master_meters', 'sub_meters')"],
      ['meter_sync_reviews', 'context', '1 = 1'],
    ] as const) {
      if (!(await this.hasTable(queryRunner, table)) || !(await this.hasColumn(queryRunner, table, column))) continue;
      const hit = `${where} AND \`${column}\` IS NOT NULL AND JSON_CONTAINS_PATH(\`${column}\`, 'one', ${paths})`;
      await queryRunner.query(`INSERT INTO \`${ARCHIVE}\` (\`kind\`, \`source_id\`, \`ref_id\`, \`payload\`) SELECT 'context:${table}', NULL, id, \`${column}\` FROM \`${table}\` WHERE ${hit}`);
      await queryRunner.query(`UPDATE \`${table}\` SET \`${column}\` = JSON_REMOVE(\`${column}\`, ${removeKeys}) WHERE ${hit}`);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // what the older schema cannot represent is a reason to stop, not something to lose
    if ((await this.hasColumn(queryRunner, 'integration_sources', 'ingestion_method')) && (await this.count(queryRunner, "SELECT COUNT(*) AS cnt FROM integration_sources WHERE ingestion_method = 'file'")) > 0) {
      throw new Error('Cannot revert: a source that imports files exists. Remove it first.');
    }
    if ((await this.count(queryRunner, "SELECT COUNT(*) AS cnt FROM sync_executions WHERE trigger_type = 'file_import'")) > 0) {
      throw new Error('Cannot revert: file import runs exist in the sync history.');
    }
    for (const table of ['master_meters', 'sub_meters']) {
      if ((await this.count(queryRunner, `SELECT COUNT(*) AS cnt FROM \`${table}\` WHERE property_id IS NULL`)) > 0) {
        throw new Error(`Cannot revert: ${table} holds records that are not placed at a property yet. Place or remove them first.`);
      }
    }

    if (await this.hasTable(queryRunner, ARCHIVE)) {
      // the obsolete tables first (DDL, then rows)
      for (const table of OBSOLETE_TABLES) {
        const ddl = await this.rows(queryRunner, `SELECT payload FROM \`${ARCHIVE}\` WHERE kind = ? ORDER BY id LIMIT 1`, [`table_ddl:${table}`]);
        if (ddl.length === 0 || (await this.hasTable(queryRunner, table))) continue;
        await queryRunner.query(this.parse(ddl[0].payload).sql);
        for (const archived of await this.rows(queryRunner, `SELECT payload FROM \`${ARCHIVE}\` WHERE kind = ? ORDER BY id`, [`table_row:${table}`])) {
          const row = this.parse(archived.payload) as Record<string, unknown>;
          const columns = Object.keys(row);
          await queryRunner.query(`INSERT INTO \`${table}\` (${columns.map((c) => `\`${c}\``).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`, columns.map((c) => this.restorable(row[c])));
        }
      }
      for (const archived of await this.rows(queryRunner, `SELECT kind, ref_id, payload FROM \`${ARCHIVE}\` WHERE kind = 'definition_keys' ORDER BY id`)) {
        const payload = this.parse(archived.payload);
        const [row] = await this.rows(queryRunner, 'SELECT definition FROM integration_source_api_definitions WHERE id = ?', [archived.ref_id]);
        if (!row) continue;
        const definition = this.parse(row.definition);
        definition.response = { ...definition.response, ...payload.removed };
        await queryRunner.query('UPDATE integration_source_api_definitions SET definition = ? WHERE id = ?', [JSON.stringify(definition), archived.ref_id]);
      }
      for (const archived of await this.rows(queryRunner, `SELECT ref_id, payload FROM \`${ARCHIVE}\` WHERE kind = 'connector_settings_keys' ORDER BY id`)) {
        const payload = this.parse(archived.payload);
        const [row] = await this.rows(queryRunner, 'SELECT connector_settings FROM integration_sources WHERE id = ?', [archived.ref_id]);
        if (!row) continue;
        const settings = this.parse(row.connector_settings) ?? {};
        settings.entities = settings.entities ?? {};
        for (const [type, keys] of Object.entries<any>(payload.removed)) settings.entities[type] = { ...(settings.entities[type] ?? {}), ...keys };
        await queryRunner.query('UPDATE integration_sources SET connector_settings = ? WHERE id = ?', [JSON.stringify(settings), archived.ref_id]);
      }
      for (const archived of await this.rows(queryRunner, `SELECT ref_id, payload FROM \`${ARCHIVE}\` WHERE kind = 'field_mapping' ORDER BY id`)) {
        await queryRunner.query('UPDATE integration_sources SET field_mapping = ? WHERE id = ?', [JSON.stringify(this.parse(archived.payload)), archived.ref_id]);
      }
      for (const [table, column] of [['entity_source_mappings', 'external_context'], ['meter_sync_reviews', 'context']] as const) {
        if (!(await this.hasTable(queryRunner, table))) continue;
        await queryRunner.query(`UPDATE \`${table}\` t JOIN \`${ARCHIVE}\` a ON a.kind = ? AND a.ref_id = t.id SET t.\`${column}\` = a.payload`, [`context:${table}`]);
      }
      await queryRunner.query(`DROP TABLE \`${ARCHIVE}\``);
    }

    for (const table of ['master_meters', 'sub_meters']) {
      const property = await this.columnType(queryRunner, table, 'property_id');
      if (property?.nullable) await queryRunner.query(`ALTER TABLE \`${table}\` MODIFY \`property_id\` int NOT NULL`);
    }
    await queryRunner.query("ALTER TABLE `sync_executions` MODIFY `trigger_type` enum('manual','scheduled','webhook') NOT NULL");
    if (await this.hasColumn(queryRunner, 'integration_sources', 'ingestion_method')) await queryRunner.query('ALTER TABLE `integration_sources` DROP COLUMN `ingestion_method`');
  }
}
