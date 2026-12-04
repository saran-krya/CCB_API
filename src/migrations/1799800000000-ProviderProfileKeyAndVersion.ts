import { MigrationInterface, QueryRunner } from 'typeorm';

const TABLE = 'integration_sources';

/** The eight keys the column's ENUM held (migration 1798200000000), in its order — what `down()` restores. */
const ORIGINAL_PROVIDER_KEYS = ['salesforce_crm', 'sap_erp', 'oracle_erp', 'custom_pms', 'custom_epms', 'other_erp', 'other_crm', 'generic_rest_api'] as const;

/**
 * Provider Profiles (docs/PROVIDER_PROFILES.md): the provider catalog becomes backend-managed, so a source's provider is validated against the Provider Profile Registry, not against a database ENUM.
 *
 *  1. `integration_sources.provider_key`  ENUM(8 keys) -> VARCHAR(50) NULL. MySQL keeps every stored value as the text it already is: no row is read, rewritten or moved.
 *  2. `integration_sources.profile_version`  INT NULL, new. NULL = the source predates provider profiles and runs on version 1 of its provider — the original CCB Generic REST contract — so every existing
 *     row resolves to the backward-compatible profile with no data written.
 *
 * NOTHING ELSE changes: no row, no encrypted `auth_config_encrypted`, no mapping, schedule, status or webhook secret is touched, and no index or foreign key is added or removed.
 *
 * Idempotent against a retried run and against a developer database where TypeORM's schema sync already applied the entity (every step checks the column first).
 * `down()` restores the ENUM and drops `profile_version`, but REFUSES while that would lose something: a source whose provider key is not one of the original eight (the ENUM cannot hold it), or whose pinned
 * version is not 1 (version 1 is what NULL means, so only a later version is information).
 */
export class ProviderProfileKeyAndVersion1799800000000 implements MigrationInterface {
  name = 'ProviderProfileKeyAndVersion1799800000000';

  private async column(queryRunner: QueryRunner, column: string): Promise<{ dataType: string; length: number | null; nullable: boolean } | null> {
    const rows = await queryRunner.query(
      'SELECT DATA_TYPE AS dataType, CHARACTER_MAXIMUM_LENGTH AS length, IS_NULLABLE AS nullable FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
      [TABLE, column],
    );
    if (!rows[0]) return null;
    return { dataType: String(rows[0].dataType).toLowerCase(), length: rows[0].length === null ? null : Number(rows[0].length), nullable: rows[0].nullable === 'YES' };
  }

  private async hasTable(queryRunner: QueryRunner): Promise<boolean> {
    const rows = await queryRunner.query('SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [TABLE]);
    return Number(rows[0]?.cnt ?? 0) > 0;
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasTable(queryRunner))) return;

    const providerKey = await this.column(queryRunner, 'provider_key');
    if (!providerKey) {
      // The column belongs to migration 1798200000000; a database that somehow lacks it gets it in its final form.
      await queryRunner.query('ALTER TABLE `integration_sources` ADD `provider_key` varchar(50) NULL AFTER `source_type`');
    } else if (!(providerKey.dataType === 'varchar' && providerKey.length === 50 && providerKey.nullable)) {
      await queryRunner.query('ALTER TABLE `integration_sources` MODIFY COLUMN `provider_key` varchar(50) NULL');
    }

    if (!(await this.column(queryRunner, 'profile_version'))) {
      await queryRunner.query('ALTER TABLE `integration_sources` ADD `profile_version` int NULL AFTER `provider_key`');
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasTable(queryRunner))) return;

    const providerKey = await this.column(queryRunner, 'provider_key');
    if (providerKey && providerKey.dataType !== 'enum') {
      const quoted = ORIGINAL_PROVIDER_KEYS.map((key) => `'${key}'`).join(',');
      const [{ cnt }] = await queryRunner.query(`SELECT COUNT(*) AS cnt FROM \`integration_sources\` WHERE \`provider_key\` IS NOT NULL AND \`provider_key\` NOT IN (${quoted})`);
      if (Number(cnt) > 0) {
        throw new Error(`Refusing to restore the provider_key ENUM: ${cnt} integration source(s) hold a provider key outside the original eight, which the ENUM cannot store. Re-register or remove them deliberately first.`);
      }
    }
    if (await this.column(queryRunner, 'profile_version')) {
      const [{ cnt }] = await queryRunner.query('SELECT COUNT(*) AS cnt FROM `integration_sources` WHERE `profile_version` IS NOT NULL AND `profile_version` <> 1');
      if (Number(cnt) > 0) {
        throw new Error(`Refusing to drop integration_sources.profile_version: ${cnt} source(s) are pinned to a profile version other than 1, which would be lost.`);
      }
    }

    if (providerKey && providerKey.dataType !== 'enum') {
      const values = ORIGINAL_PROVIDER_KEYS.map((key) => `'${key}'`).join(',');
      await queryRunner.query(`ALTER TABLE \`integration_sources\` MODIFY COLUMN \`provider_key\` enum (${values}) NULL`);
    }
    if (await this.column(queryRunner, 'profile_version')) {
      await queryRunner.query('ALTER TABLE `integration_sources` DROP COLUMN `profile_version`');
    }
  }
}
