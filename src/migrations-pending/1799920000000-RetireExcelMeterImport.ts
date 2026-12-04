import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * STAGED, NOT APPLIED. This file sits in `src/migrations-pending/` on purpose (like the other staged migrations there): the migration loader reads `src/migrations/`, and a file placed
 * there runs against the database the next time the API starts (DB_MIGRATIONS_RUN defaults to true) — including a developer's `nest start --watch`. Nothing runs this file until it is moved:
 *
 *     Move-Item "D:\saran\CCB parent\CCB API\src\migrations-pending\1799920000000-RetireExcelMeterImport.ts" "D:\saran\CCB parent\CCB API\src\migrations\"
 *
 * then start the API (or `npm run migration:run`). Back the database up first. It orders after 1799910000000-DropRetiredLegacyTables and does not depend on it.
 *
 * The Excel meter import is removed from CCB: the Master Meter and Sub Meter bulk import (`POST /meters/master-meters/import`, `/meters/sub-meters/import`), their templates and error / success
 * reports, the import history (`GET /meters/import-history*`), the services and DTOs behind them, the "Last Import" figure of the Meter Inventory and every screen reference to the Import Center
 * (a page that was never built). Master Meters and Sub Meters are registered one at a time (Register meter) or arrive through an integration source's meter master-data sync. The External Meter
 * Import (a reading provider's meter ids mapped to CCB meters, permissions `READING_SOURCE_METER_IMPORT` / `READING_SOURCE_METER_RESOLVE`) is a different feature and is not touched.
 *
 * What this migration retires, for an established database (nothing is hard-deleted; every statement it rewrites is re-read and compared; a mismatch throws, which rolls the whole migration back):
 *
 *   1. Catalogue — the actions `METER_IMPORT` and `IMPORT_CENTER_VIEW`, the `IMPORT_CENTER` screen and the `IMPORT_CENTER` sub-module are marked `isActive = 0`. Every read of the navigation tree,
 *      the role permission tree and the Policy editor filters on `isActive`, and the seeds no longer create or touch them.
 *   2. Policies — the two codes are removed from every statement in `policy_statements`, `role_inline_policy_statements` and `user_inline_policy_statements`. A statement that held nothing else
 *      (every statement of the Import Center resource, since a statement only pairs a resource with that resource's own actions) is soft-deleted (`deleted_at`) instead of staying behind as an empty grant.
 *   3. Resources — the `IMPORT_CENTER` row of the IAM resource catalogue is soft-deleted, but only when no live statement still points at it (`policy_statements.resourceId` is a RESTRICT foreign key).
 *
 * Deliberately NOT touched:
 *   - the two column-list settings `MASTER_METER_IMPORT_COLUMNS` / `SUB_METER_IMPORT_COLUMNS` in `attributes`: the Excel EXPORT of the two inventories still reads them (their stored key names date from
 *     when the import read them too);
 *   - every Master Meter and Sub Meter, including the ones the import created: they are ordinary inventory rows;
 *   - the audit trail: the earlier `IMPORT` / `IMPORT_FAILED` entries stay in `audit_logs`;
 *   - the legacy `role_permissions` rows that point at the retired catalogue rows (that table is historical, authorization ignores it, and the navigation tree skips inactive catalogue rows).
 *
 * Idempotent: every write is conditional on the current state, so a second run changes nothing. No DELETE, DROP, TRUNCATE or ALTER is issued anywhere in this file.
 *
 * down() re-activates the two actions and un-deletes the resource. The Import Center screen and sub-module were reserved (inactive) in every database before this migration, so down() leaves them off.
 * It does NOT put the two codes back into policies (which statement held which code cannot be reconstructed once other writes have happened); statements this migration emptied and soft-deleted
 * stay soft-deleted — they hold nothing.
 */
export const RETIRED_EXCEL_IMPORT_ACTION_CODES = ['METER_IMPORT', 'IMPORT_CENTER_VIEW'];
export const RETIRED_EXCEL_IMPORT_SCREEN_CODES = ['IMPORT_CENTER'];
export const RETIRED_EXCEL_IMPORT_SUB_MODULE_CODES = ['IMPORT_CENTER'];
export const RETIRED_EXCEL_IMPORT_RESOURCE_CODES = ['IMPORT_CENTER'];

/** The three tables whose rows hold a JSON array of action codes next to a `resourceId`. */
const STATEMENT_TABLES = ['policy_statements', 'role_inline_policy_statements', 'user_inline_policy_statements'];

const isRetiredCode = (code: string): boolean => RETIRED_EXCEL_IMPORT_ACTION_CODES.includes(code);
const placeholders = (values: readonly unknown[]): string => values.map(() => '?').join(', ');
const parseActions = (value: unknown): string[] =>
  Array.isArray(value) ? (value as string[]) : typeof value === 'string' ? (JSON.parse(value) as string[]) : [];

/** Flips `isActive` for the rows with these codes, only where it is not already the wanted value (so a re-run writes nothing). */
async function setCatalogueActive(queryRunner: QueryRunner, table: string, codes: readonly string[], active: boolean): Promise<void> {
  if (!(await queryRunner.hasTable(table))) return;
  await queryRunner.query(
    `UPDATE \`${table}\` SET isActive = ${active ? 1 : 0} WHERE code IN (${placeholders(codes)}) AND isActive = ${active ? 0 : 1}`,
    [...codes],
  );
}

/** Removes the retired codes from every statement of one table, soft-deleting a statement that is left with none. */
async function stripRetiredCodes(queryRunner: QueryRunner, table: string): Promise<void> {
  if (!(await queryRunner.hasTable(table))) return;

  const rows: { id: number; actions: unknown; deleted_at: Date | null }[] = await queryRunner.query(
    `SELECT id, actions, deleted_at FROM \`${table}\``,
  );

  for (const row of rows) {
    const before = parseActions(row.actions);
    if (!before.some(isRetiredCode)) continue; // nothing to strip — the row is left exactly as it is

    const expectedAfter = before.filter((code) => !isRetiredCode(code));
    await queryRunner.query(`UPDATE \`${table}\` SET actions = ? WHERE id = ?`, [JSON.stringify(expectedAfter), row.id]);

    // A statement that granted nothing but Import Center actions now grants nothing at all: retire it rather than leave an empty grant.
    const retireStatement = expectedAfter.length === 0 && row.deleted_at === null;
    if (retireStatement) {
      await queryRunner.query(`UPDATE \`${table}\` SET deleted_at = NOW(6) WHERE id = ? AND deleted_at IS NULL`, [row.id]);
    }

    const [reread]: { actions: unknown; deleted_at: Date | null }[] = await queryRunner.query(
      `SELECT actions, deleted_at FROM \`${table}\` WHERE id = ?`,
      [row.id],
    );
    const afterSet = new Set(parseActions(reread?.actions));
    const missing = expectedAfter.filter((code) => !afterSet.has(code));
    const extra = [...afterSet].filter((code) => !expectedAfter.includes(code));
    const retiredFlagWrong = retireStatement && !reread?.deleted_at;
    if (!reread || missing.length > 0 || extra.length > 0 || retiredFlagWrong) {
      throw new Error(
        `Equivalence check FAILED for ${table}.id=${row.id}: expected ${JSON.stringify(expectedAfter)}, re-read from the database got ` +
          `${JSON.stringify([...afterSet])} (missing=${JSON.stringify(missing)} extra=${JSON.stringify(extra)}` +
          `${retiredFlagWrong ? ', the emptied statement was not soft-deleted' : ''}) — aborting, no partial state is committed`,
      );
    }
  }
}

/** Soft-deletes the retired resource, but only once nothing live points at it any more. */
async function retireResources(queryRunner: QueryRunner): Promise<void> {
  if (!(await queryRunner.hasTable('resources'))) return;

  for (const code of RETIRED_EXCEL_IMPORT_RESOURCE_CODES) {
    const [resource]: { id: number; deleted_at: Date | null }[] = await queryRunner.query(
      `SELECT id, deleted_at FROM resources WHERE code = ?`,
      [code],
    );
    if (!resource || resource.deleted_at !== null) continue;

    let liveStatements = 0;
    for (const table of STATEMENT_TABLES) {
      if (!(await queryRunner.hasTable(table))) continue;
      const [{ n }]: { n: number | string }[] = await queryRunner.query(
        `SELECT COUNT(*) AS n FROM \`${table}\` WHERE resourceId = ? AND deleted_at IS NULL`,
        [resource.id],
      );
      liveStatements += Number(n);
    }
    // A live statement that still references it (which the validation rules make impossible, but data can be edited directly):
    // leave the resource where it is rather than orphan that statement.
    if (liveStatements > 0) continue;

    await queryRunner.query(`UPDATE resources SET deleted_at = NOW(6) WHERE id = ? AND deleted_at IS NULL`, [resource.id]);
  }
}

export class RetireExcelMeterImport1799920000000 implements MigrationInterface {
  name = 'RetireExcelMeterImport1799920000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Children first — no row is removed, so the order only matters for how the steps read.
    await setCatalogueActive(queryRunner, 'actions', RETIRED_EXCEL_IMPORT_ACTION_CODES, false);
    await setCatalogueActive(queryRunner, 'screens', RETIRED_EXCEL_IMPORT_SCREEN_CODES, false);
    await setCatalogueActive(queryRunner, 'sub_modules', RETIRED_EXCEL_IMPORT_SUB_MODULE_CODES, false);

    for (const table of STATEMENT_TABLES) {
      await stripRetiredCodes(queryRunner, table);
    }

    await retireResources(queryRunner);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Only what up() switched off while it was live: the two actions and the resource. The reserved Import Center screen and sub-module stay off.
    await setCatalogueActive(queryRunner, 'actions', RETIRED_EXCEL_IMPORT_ACTION_CODES, true);

    if (await queryRunner.hasTable('resources')) {
      await queryRunner.query(
        `UPDATE resources SET deleted_at = NULL WHERE code IN (${placeholders(RETIRED_EXCEL_IMPORT_RESOURCE_CODES)}) AND deleted_at IS NOT NULL`,
        [...RETIRED_EXCEL_IMPORT_RESOURCE_CODES],
      );
    }
  }
}
