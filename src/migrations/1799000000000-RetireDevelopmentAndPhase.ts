import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Development and Phase (the two optional levels between a Community and its Properties) are removed from CCB — the hierarchy is
 * Community -> Property -> Unit. The code is gone (controllers, services, DTOs, bulk imports, sync handling, action codes, seed rows);
 * this migration retires what an ESTABLISHED database still holds for them, so the menu, the Policy editor and every user's permission
 * list stop offering levels that no longer exist:
 *
 *   1. Catalogue — the `DEVELOPMENT` and `PHASE` sub-modules and screens (children of COMMUNITY_MANAGEMENT, which stays) and the
 *      twelve action codes below are marked `isActive = false`. Every read of the navigation tree, the role permission tree and the
 *      Policy editor filters on `isActive`, so the sidebar entries, the "Choose a resource" entries and the actions disappear.
 *      No row is deleted.
 *   2. Policies — the twelve codes are removed from every statement that holds them, in all three statement tables
 *      (`policy_statements`, `role_inline_policy_statements`, `user_inline_policy_statements`). A statement that held nothing else
 *      (the case for every Development / Phase statement, since a statement only ever pairs a resource with that resource's own
 *      actions) is soft-deleted (`deleted_at`, the project's convention) instead of being left behind as an empty grant. In practice
 *      that is the two statements the system-managed administrator policy carries for these resources.
 *   3. Resources — the `DEVELOPMENT` and `PHASE` rows of the IAM resource catalogue are soft-deleted, but only when no live
 *      statement still points at them (`policy_statements.resourceId` is a RESTRICT foreign key).
 *
 * What it deliberately does NOT touch: the data tables (`developments`, `phases`) and every row, column and foreign key in them;
 * `properties.phase_id` and its foreign key; the `entity_source_mappings` / `sync_record_results` rows (and their `entity_type`
 * ENUM values) written while the levels could be synced; the historical `audit_logs` rows (the audit trail is append-only); the legacy
 * `role_permissions` rows that point at the retired catalogue rows (that table is historical, authorization ignores it, and the
 * navigation tree skips inactive catalogue rows). Dropping any of that is a separate, approved data-retention decision — see
 * docs/DEVELOPMENT_PHASE_RETIREMENT.md.
 *
 * Idempotent: every write is conditional on the current state, so a second run changes nothing. Self-verifying: every statement it
 * rewrites is re-read from the database and compared with what was meant to be written; any mismatch throws, which rolls the whole
 * migration back. No DELETE, DROP, TRUNCATE or ALTER is issued anywhere in this file.
 *
 * down() restores the catalogue flags and un-deletes the two resources — enough for the previous code to find its catalogue again. It
 * does NOT put the twelve codes back into policies (which statements held which codes cannot be reconstructed once other writes have
 * happened; the system administrator policy re-acquires its grants on the next boot, from the catalogue). Statements that this
 * migration emptied and soft-deleted stay soft-deleted — they hold nothing.
 *
 * Note for anyone re-introducing the levels: the soft-deleted `resources` rows keep their unique `code`, so `ensureResourceCatalog`
 * would collide on `DEVELOPMENT` / `PHASE` — run down() first (or restore the rows) before adding the entries back.
 */
export const RETIRED_HIERARCHY_SUB_MODULE_CODES = ['DEVELOPMENT', 'PHASE'];
export const RETIRED_HIERARCHY_SCREEN_CODES = ['DEVELOPMENT', 'PHASE'];
export const RETIRED_HIERARCHY_RESOURCE_CODES = ['DEVELOPMENT', 'PHASE'];
export const RETIRED_HIERARCHY_ACTION_CODES = [
  'VIEW_DEVELOPMENT',
  'CREATE_DEVELOPMENT',
  'EDIT_DEVELOPMENT',
  'DELETE_DEVELOPMENT',
  'DEVELOPMENT_STATUS',
  'IMPORT_DEVELOPMENT',
  'VIEW_PHASE',
  'CREATE_PHASE',
  'EDIT_PHASE',
  'DELETE_PHASE',
  'PHASE_STATUS',
  'IMPORT_PHASE',
];

/** The three tables whose rows hold a JSON array of action codes next to a `resourceId`. */
const STATEMENT_TABLES = ['policy_statements', 'role_inline_policy_statements', 'user_inline_policy_statements'];

const isRetiredCode = (code: string): boolean => RETIRED_HIERARCHY_ACTION_CODES.includes(code);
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

    // A statement that granted nothing but Development / Phase actions now grants nothing at all: retire it rather than leave an empty grant.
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

/** Soft-deletes the two retired resources, but only once nothing live points at them any more. */
async function retireResources(queryRunner: QueryRunner): Promise<void> {
  if (!(await queryRunner.hasTable('resources'))) return;

  for (const code of RETIRED_HIERARCHY_RESOURCE_CODES) {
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

export class RetireDevelopmentAndPhase1799000000000 implements MigrationInterface {
  name = 'RetireDevelopmentAndPhase1799000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Children first — no row is removed, so the order only matters for how the steps read. The parent module stays.
    await setCatalogueActive(queryRunner, 'actions', RETIRED_HIERARCHY_ACTION_CODES, false);
    await setCatalogueActive(queryRunner, 'screens', RETIRED_HIERARCHY_SCREEN_CODES, false);
    await setCatalogueActive(queryRunner, 'sub_modules', RETIRED_HIERARCHY_SUB_MODULE_CODES, false);

    for (const table of STATEMENT_TABLES) {
      await stripRetiredCodes(queryRunner, table);
    }

    await retireResources(queryRunner);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await setCatalogueActive(queryRunner, 'sub_modules', RETIRED_HIERARCHY_SUB_MODULE_CODES, true);
    await setCatalogueActive(queryRunner, 'screens', RETIRED_HIERARCHY_SCREEN_CODES, true);
    await setCatalogueActive(queryRunner, 'actions', RETIRED_HIERARCHY_ACTION_CODES, true);

    if (await queryRunner.hasTable('resources')) {
      await queryRunner.query(
        `UPDATE resources SET deleted_at = NULL WHERE code IN (${placeholders(RETIRED_HIERARCHY_RESOURCE_CODES)}) AND deleted_at IS NOT NULL`,
        [...RETIRED_HIERARCHY_RESOURCE_CODES],
      );
    }
  }
}
