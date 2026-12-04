import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * THE RECORD AS THE SOURCE SENT IT — `entity_source_mappings.source_record`.
 *
 * CCB keeps a third-party system's data exactly as received (docs/SOURCE_DATA_PRESERVATION.md). The CCB tables (communities, properties, units, master/sub meters) hold what CCB has a typed column for, in the shape the
 * column can hold: a number rounded to the column's decimal places, a category word stored as CCB's own code, a NOT NULL column carrying CCB's default for a field the source never sent, and no place at all for an
 * attribute CCB does not model. The mapping row already identifies the source record (source, external id, alias, hash); this column keeps the record itself, beside it, as sent:
 *
 *   entity_source_mappings.source_record   json NULL   — every attribute under the source's own names, as last received. NULL = none kept yet (a row made before this column existed is filled by its next synchronization).
 *
 * It is what makes the CCB record checkable against the source (nothing was discarded, nothing was changed without a trace), and it is never applied to a CCB record, never edited by CCB, and never part of the sync hash.
 *
 * SAFE and ADDITIVE: one nullable column; no existing row, key or code path changes, and nothing is back-filled here (an unreachable third party cannot be asked from a migration). Idempotent: a retried run, or a
 * developer database where the schema sync already added the column from the entity, is fine. `down()` refuses while any record is stored — dropping the column would throw away what the sources sent.
 */
export class SourceRecordOnEntitySourceMappings1800070000000 implements MigrationInterface {
  name = 'SourceRecordOnEntitySourceMappings1800070000000';

  private async count(queryRunner: QueryRunner, sql: string, params: unknown[] = []): Promise<number> {
    const rows = await queryRunner.query(sql, params);
    return Number(rows[0].cnt);
  }

  private hasColumn(queryRunner: QueryRunner): Promise<boolean> {
    return this.count(queryRunner, "SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'entity_source_mappings' AND COLUMN_NAME = 'source_record'").then((n) => n > 0);
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasColumn(queryRunner))) {
      await queryRunner.query('ALTER TABLE `entity_source_mappings` ADD COLUMN `source_record` json NULL');
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasColumn(queryRunner))) return;
    const stored = await this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM `entity_source_mappings` WHERE `source_record` IS NOT NULL');
    if (stored > 0) throw new Error(`Refusing to revert: ${stored} stored source record(s) would be lost.`);
    await queryRunner.query('ALTER TABLE `entity_source_mappings` DROP COLUMN `source_record`');
  }
}
