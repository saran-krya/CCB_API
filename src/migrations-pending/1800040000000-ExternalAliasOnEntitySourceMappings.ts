import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * THE SOURCE'S SECOND IDENTIFIER for a record — `entity_source_mappings.external_alias`.
 *
 * A mapping ties ONE record of ONE source to a CCB record by that source's external id. Some systems identify a record two ways: the id their API sends for it (a business code such as `RIV-T01`) and the primary
 * key their own database holds (`23`) — and other records of the system (a master meter's `propertyId`) name it by the second. The alias is that second identifier, kept BESIDE the external id and never in its
 * place (`entity_id` stays the CCB primary key, which is never an alias): a reference that names the record by it resolves to it, within the connection's own records and the connections a relationship's scope
 * names (ParentResolutionService). It is read from where the connection's definition says (`response.aliasIdPath`); a record without one simply has NULL.
 *
 *   entity_source_mappings.external_alias   varchar(150) NULL
 *   UQ_esm_source_alias                     UNIQUE (source_id, entity_type, external_alias) — one record per alias in a source and entity type (NULLs never collide, so every existing row is unaffected)
 *
 * SAFE and ADDITIVE: one nullable column and one unique index; no existing row, key or code path changes, and nothing is back-filled here (an alias is learned by the next synchronization of the connection that
 * carries one). Idempotent: a retried run, or a developer database where the schema sync already added the column and the key from the entity, is fine. `down()` refuses while any alias is stored — dropping it
 * would lose what a synchronization had learned (and references that rest on it would stop resolving).
 */
export class ExternalAliasOnEntitySourceMappings1800040000000 implements MigrationInterface {
  name = 'ExternalAliasOnEntitySourceMappings1800040000000';

  private async count(queryRunner: QueryRunner, sql: string, params: unknown[] = []): Promise<number> {
    const rows = await queryRunner.query(sql, params);
    return Number(rows[0].cnt);
  }

  private hasColumn(queryRunner: QueryRunner): Promise<boolean> {
    return this.count(queryRunner, "SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'entity_source_mappings' AND COLUMN_NAME = 'external_alias'").then((n) => n > 0);
  }

  private hasIndex(queryRunner: QueryRunner): Promise<boolean> {
    return this.count(queryRunner, "SELECT COUNT(*) AS cnt FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'entity_source_mappings' AND INDEX_NAME = 'UQ_esm_source_alias'").then((n) => n > 0);
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasColumn(queryRunner))) {
      await queryRunner.query('ALTER TABLE `entity_source_mappings` ADD COLUMN `external_alias` varchar(150) NULL');
    }
    if (!(await this.hasIndex(queryRunner))) {
      await queryRunner.query('CREATE UNIQUE INDEX `UQ_esm_source_alias` ON `entity_source_mappings` (`source_id`, `entity_type`, `external_alias`)');
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (await this.hasColumn(queryRunner)) {
      const stored = await this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM `entity_source_mappings` WHERE `external_alias` IS NOT NULL');
      if (stored > 0) throw new Error(`Refusing to revert: ${stored} stored alias(es) would be lost.`);
    }
    if (await this.hasIndex(queryRunner)) await queryRunner.query('DROP INDEX `UQ_esm_source_alias` ON `entity_source_mappings`');
    if (await this.hasColumn(queryRunner)) await queryRunner.query('ALTER TABLE `entity_source_mappings` DROP COLUMN `external_alias`');
  }
}
