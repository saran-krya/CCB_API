import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Stage B of the legacy-table retirement, part 1 of 2 — DATA ONLY, nothing is dropped and nothing is hard-deleted.
 * Part 2 is 1799910000000-DropRetiredLegacyTables, which refuses to run until this one has.
 *
 * Development, Phase, Provider Management and the Cooling Service Agreement no longer exist as features; their tables are dropped by part 2.
 * What the earlier retirement migrations (1798700000000, 1799000000000, 1799600000000) deliberately left behind is cleaned here:
 *
 *   1. Integration sources — `integration_sources.supported_entities` still names `developments` and `phases` in some rows. Those two values are
 *      removed (every other value, and the order of the list, is kept). A sync run ignores them already (it filters through SYNC_ORDER), but the
 *      stored sync-contract validation answers INVALID for such a source ("not an entity type CCB synchronizes").
 *   2. RBAC catalogue — the retired module (PROVIDER_MANAGEMENT), sub-modules (DEVELOPMENT, PHASE), screens (DEVELOPMENT, PHASE, PROVIDER,
 *      PROVIDER_ASSIGNMENT) and the 23 retired action codes are SOFT-deleted (`deleted_at`), together with the legacy `role_permissions` grants that
 *      point at them. The matching `resources` rows were soft-deleted by the earlier migrations already. Nothing is DELETEd, no policy is touched
 *      (the retired codes left every statement in the earlier migrations), no audit row is touched.
 *
 * It must run AFTER 1799600000000-RetireCoolingServiceAgreementPermissions, which deactivates the two cooling codes: a retired catalogue row that is
 * still ACTIVE aborts this migration (it would mean somebody brought a feature back), and nothing is changed.
 *
 * Idempotent (a second run changes nothing) and self-verifying (every write is re-read; a mismatch throws).
 *
 * down() un-deletes the catalogue rows by code and the grants that point at them. It does NOT put the two values back into `supported_entities`
 * (they were never functional). If some of those grant rows had already been soft-deleted before this migration, down() restores them too — they are
 * inert while their catalogue row is inactive.
 */
const LEGACY_ENTITY_TYPES = ['developments', 'phases'];

/** The code lists the earlier retirement migrations wrote, repeated here so this file stays self-contained (history must not depend on another file). */
const RETIRED_ACTION_CODES = [
  // Development (6) + Phase (6) — RetireDevelopmentAndPhase1799000000000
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
  // Provider Management (9) — RetireProviderManagement1798700000000
  'VIEW_PROVIDER',
  'CREATE_PROVIDER',
  'EDIT_PROVIDER',
  'DELETE_PROVIDER',
  'PROVIDER_STATUS',
  'MANAGE_CSP_ASSIGNMENT_POLICY',
  'VIEW_PROVIDER_ASSIGNMENT',
  'CREATE_PROVIDER_ASSIGNMENT',
  'EDIT_PROVIDER_ASSIGNMENT',
  // Cooling Service Agreement (2) — RetireCoolingServiceAgreementPermissions1799600000000 (it deactivates them; this migration soft-deletes them)
  'VIEW_COOLING_SERVICE',
  'MANAGE_COOLING_SERVICE',
];
const RETIRED_SCREEN_CODES = ['DEVELOPMENT', 'PHASE', 'PROVIDER', 'PROVIDER_ASSIGNMENT'];
const RETIRED_SUB_MODULE_CODES = ['DEVELOPMENT', 'PHASE'];
const RETIRED_MODULE_CODES = ['PROVIDER_MANAGEMENT'];

const CATALOGUE: ReadonlyArray<{ table: string; codes: readonly string[] }> = [
  { table: 'actions', codes: RETIRED_ACTION_CODES },
  { table: 'screens', codes: RETIRED_SCREEN_CODES },
  { table: 'sub_modules', codes: RETIRED_SUB_MODULE_CODES },
  { table: 'modules', codes: RETIRED_MODULE_CODES },
];

const parseList = (value: unknown): string[] =>
  Array.isArray(value) ? (value as string[]) : typeof value === 'string' ? (JSON.parse(value) as string[]) : [];

/** Step 1 — remove exactly the two retired entity types from every source that lists them. */
async function removeLegacyEntityTypes(queryRunner: QueryRunner): Promise<void> {
  if (!(await queryRunner.hasTable('integration_sources'))) return;
  const rows: { id: number; supported_entities: unknown }[] = await queryRunner.query(
    'SELECT id, supported_entities FROM integration_sources WHERE supported_entities IS NOT NULL',
  );
  for (const row of rows) {
    const before = parseList(row.supported_entities);
    const after = before.filter((entity) => !LEGACY_ENTITY_TYPES.includes(entity));
    if (after.length === before.length) continue; // nothing to remove — the row is left exactly as it is
    await queryRunner.query('UPDATE integration_sources SET supported_entities = CAST(? AS JSON) WHERE id = ?', [JSON.stringify(after), row.id]);
    const [reread]: { supported_entities: unknown }[] = await queryRunner.query('SELECT supported_entities FROM integration_sources WHERE id = ?', [row.id]);
    if (!reread || JSON.stringify(parseList(reread.supported_entities)) !== JSON.stringify(after)) {
      throw new Error(`integration_sources.id=${row.id}: expected ${JSON.stringify(after)} after the clean-up, re-read ${JSON.stringify(reread && parseList(reread.supported_entities))} — aborting`);
    }
  }
}

/** The ids of the retired rows of one catalogue table, whether or not they are already soft-deleted. */
async function retiredIds(queryRunner: QueryRunner, table: string, codes: readonly string[]): Promise<number[]> {
  if (!(await queryRunner.hasTable(table))) return [];
  const rows: { id: number }[] = await queryRunner.query(`SELECT id FROM \`${table}\` WHERE code IN (?)`, [codes]);
  return rows.map((row) => row.id);
}

/** The legacy grant rows that point at one of the retired catalogue rows. */
async function grantFilter(queryRunner: QueryRunner): Promise<{ where: string; params: unknown[] } | null> {
  if (!(await queryRunner.hasTable('role_permissions'))) return null;
  const columnOf: Record<string, string> = { actions: 'actionId', screens: 'screenId', sub_modules: 'subModuleId', modules: 'moduleId' };
  const conditions: string[] = [];
  const params: unknown[] = [];
  for (const { table, codes } of CATALOGUE) {
    const ids = await retiredIds(queryRunner, table, codes);
    if (ids.length === 0) continue;
    conditions.push(`\`${columnOf[table]}\` IN (?)`);
    params.push(ids);
  }
  return conditions.length === 0 ? null : { where: `(${conditions.join(' OR ')})`, params };
}

/** Step 2 — soft-delete the retired catalogue rows and the legacy grants that point at them. */
async function retireCatalogue(queryRunner: QueryRunner): Promise<void> {
  // Guard: a retired row that is still ACTIVE means a feature was brought back (or the cooling migration has not run) — change nothing.
  for (const { table, codes } of CATALOGUE) {
    const ids = await retiredIds(queryRunner, table, codes);
    if (ids.length === 0) continue;
    const [{ n }]: { n: number | string }[] = await queryRunner.query(
      `SELECT COUNT(*) AS n FROM \`${table}\` WHERE id IN (?) AND isActive = 1 AND deleted_at IS NULL`,
      [ids],
    );
    if (Number(n) > 0) {
      throw new Error(`${table}: ${n} retired row(s) are still active — refusing to soft-delete them (has 1799600000000-RetireCoolingServiceAgreementPermissions run?). Nothing was changed.`);
    }
  }

  // Grants first (they point at the catalogue rows), then the catalogue rows, children before parents: actions, screens, sub-modules, modules.
  const grants = await grantFilter(queryRunner);
  if (grants) {
    await queryRunner.query(`UPDATE role_permissions SET deleted_at = NOW(6) WHERE deleted_at IS NULL AND ${grants.where}`, grants.params);
  }
  for (const { table, codes } of CATALOGUE) {
    const ids = await retiredIds(queryRunner, table, codes);
    if (ids.length === 0) continue;
    await queryRunner.query(`UPDATE \`${table}\` SET deleted_at = NOW(6) WHERE id IN (?) AND deleted_at IS NULL`, [ids]);
  }

  // Verify: nothing retired is left live, and no live grant still points at a retired row.
  for (const { table, codes } of CATALOGUE) {
    const ids = await retiredIds(queryRunner, table, codes);
    if (ids.length === 0) continue;
    const [{ n }]: { n: number | string }[] = await queryRunner.query(`SELECT COUNT(*) AS n FROM \`${table}\` WHERE id IN (?) AND deleted_at IS NULL`, [ids]);
    if (Number(n) > 0) throw new Error(`${table}: ${n} retired row(s) were not soft-deleted — aborting`);
  }
  if (grants) {
    const [{ n }]: { n: number | string }[] = await queryRunner.query(`SELECT COUNT(*) AS n FROM role_permissions WHERE deleted_at IS NULL AND ${grants.where}`, grants.params);
    if (Number(n) > 0) throw new Error(`role_permissions: ${n} live grant(s) still point at a retired catalogue row — aborting`);
  }
}

export class RetireLegacyCatalogueAndSyncConfig1799900000000 implements MigrationInterface {
  name = 'RetireLegacyCatalogueAndSyncConfig1799900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await removeLegacyEntityTypes(queryRunner);
    await retireCatalogue(queryRunner);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Un-delete the grants first (their filter needs the catalogue rows to be found, which a raw query does whether or not they are soft-deleted),
    // then the catalogue rows. The supported_entities clean-up is not undone.
    const grants = await grantFilter(queryRunner);
    if (grants) {
      await queryRunner.query(`UPDATE role_permissions SET deleted_at = NULL WHERE deleted_at IS NOT NULL AND ${grants.where}`, grants.params);
    }
    for (const { table, codes } of CATALOGUE) {
      const ids = await retiredIds(queryRunner, table, codes);
      if (ids.length === 0) continue;
      await queryRunner.query(`UPDATE \`${table}\` SET deleted_at = NULL WHERE id IN (?) AND deleted_at IS NOT NULL`, [ids]);
    }
  }
}
