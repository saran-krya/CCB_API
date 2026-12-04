import { MigrationInterface, QueryRunner } from 'typeorm';

const TABLE = 'integration_source_api_definitions';

/**
 * API definitions an integration source saves for itself: how its client's REST API is called and read, per entity type — the request (method, path below the Base URL, constant query parameters, headers and
 * body, the entity-type, paging and change-time parameters) and how the answer is read (where the records, ids, parents, change times, cursors and fields are) — as JSON, validated before it is stored.
 *
 *   integration_source_api_definitions   one row per (source, entity type): `definition` is the engine's own request / response shape, `origin` where it came from (custom, template, converted),
 *                                        `definition_version` how many times it was saved. UNIQUE (source_id, entity_type). Deleting a source deletes its definitions (ON DELETE CASCADE).
 *
 * SAFE and ADDITIVE: ONE new table. No existing row or column is changed, and no existing source behaves differently: a source with no row here runs on its provider profile and API style exactly as before;
 * only a source that SAVES definitions (from the wizard, or by converting) runs on them. Nothing is converted by this migration — an existing source is converted only when a person saves it.
 * Idempotent: a retried run, or a developer database where the schema sync already created the table from the entity, is fine. `down()` refuses once the table holds data.
 */
export class IntegrationSourceApiDefinitions1800010000000 implements MigrationInterface {
  name = 'IntegrationSourceApiDefinitions1800010000000';

  private async count(queryRunner: QueryRunner, sql: string, params: unknown[] = []): Promise<number> {
    const rows = await queryRunner.query(sql, params);
    return Number(rows[0].cnt);
  }

  private hasTable(queryRunner: QueryRunner, table: string): Promise<boolean> {
    return this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]).then((n) => n > 0);
  }

  private hasConstraint(queryRunner: QueryRunner, table: string, name: string): Promise<boolean> {
    return this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = ?', [table, name]).then((n) => n > 0);
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasTable(queryRunner, TABLE))) {
      await queryRunner.query(`
        CREATE TABLE \`integration_source_api_definitions\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`source_id\` int NOT NULL,
          \`entity_type\` varchar(32) NOT NULL,
          \`definition\` json NOT NULL,
          \`format_version\` int NOT NULL DEFAULT 1,
          \`origin\` varchar(20) NOT NULL DEFAULT 'custom',
          \`definition_version\` int NOT NULL DEFAULT 1,
          \`created_by\` int NULL,
          \`updated_by\` int NULL,
          \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          UNIQUE INDEX \`UQ_isad_source_entity\` (\`source_id\`, \`entity_type\`),
          PRIMARY KEY (\`id\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }
    if ((await this.hasTable(queryRunner, 'integration_sources')) && !(await this.hasConstraint(queryRunner, TABLE, 'FK_isad_source'))) {
      await queryRunner.query(
        `ALTER TABLE \`${TABLE}\` ADD CONSTRAINT \`FK_isad_source\` FOREIGN KEY (\`source_id\`) REFERENCES \`integration_sources\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasTable(queryRunner, TABLE))) return;
    const rows = await this.count(queryRunner, `SELECT COUNT(*) AS cnt FROM \`${TABLE}\``);
    if (rows > 0) throw new Error(`Refusing to revert: ${rows} saved API definition(s) would be lost.`);
    await queryRunner.query(`DROP TABLE \`${TABLE}\``);
  }
}
