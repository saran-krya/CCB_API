import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Policies & Resources audit (2026-11-23). Nine permission codes are offered by the Policy editor ("Choose a resource" -> actions) as
 * grantable "Write" access, but NOTHING on either side checks them any more:
 *
 *   Community: EDIT_COMMUNITY, DELETE_COMMUNITY, COMMUNITY_STATUS
 *   Property:  EDIT_PROPERTY,  DELETE_PROPERTY,  PROPERTY_STATUS
 *   Unit:      EDIT_UNIT,      DELETE_UNIT,      UNIT_OCCUPANCY
 *
 * Community, Property and Unit are synced, read-only master data: their update / delete / status routes were removed (the controllers
 * keep only list + detail; creation and import are closed by @SourceOnlyMasterData), and the web has no screen that offers them. A
 * policy author who ticks one of these believes they granted the ability to edit / delete / change the status of a record; the server
 * ignores the grant. That is a misleading, over-broad access level, not a harmless leftover, so the codes are retired.
 *
 * What this migration does (all soft, idempotent, self-verifying; no DELETE / DROP / TRUNCATE / ALTER):
 *   1. `actions` — the nine codes are marked `isActive = false`. Every catalogue read (Policy editor, role permission tree, navigation)
 *      filters on `isActive`, and `ActionsService.ensureAction` never touches `isActive` on an existing row, so this does not heal itself.
 *   2. Statements — the nine codes are removed from every statement in `policy_statements`, `role_inline_policy_statements`,
 *      `user_inline_policy_statements`. A statement left with no action at all is soft-deleted (`deleted_at`) instead of staying behind as
 *      an empty grant. Every rewritten statement is re-read and compared; a mismatch throws and rolls the whole migration back.
 *   3. Orphans — a live `policy_statements` row whose policy is already soft-deleted is soft-deleted too. `removePolicy` removes a policy's
 *      statements with the policy; rows created before that rule are the only way this can exist (found: three on the local `ccb` —
 *      #103, #110, #111, all under policies deleted in October and left behind by test runs).
 *   4. Naming — the System Admin sub-module "User Mangement" (typo in the seed since the first release) becomes "User Management",
 *      only when no other sub-module already carries that name (the column is unique).
 *
 * Deliberately NOT touched, because they are business decisions, not defects (docs/POLICIES_RESOURCES_AUDIT.md):
 *   - CREATE_ / IMPORT_ codes of Community / Property / Unit: their routes exist and are still decorated, but always answer 403
 *     (@SourceOnlyMasterData). Whether those routes come back is the open master-data-authority decision.
 *   - METER_INVENTORY_DELETE, BILL_RUN_HISTORICAL_SUBMIT / _APPROVE, VIEW_SERVICE_REQUESTS_TICKETS: documented in
 *     docs/SECURITY_HARDENING.md section 6 as reserved for planned features — an earlier decision this audit does not reverse.
 *   - Legacy `role_permissions` rows (authorization ignores that table), `audit_logs`, every role / policy / role-policy attachment.
 *
 * down() re-activates the nine catalogue rows and restores nothing else: which statement held which code cannot be reconstructed once
 * other writes have happened. The local `ccb` pre-state is recorded in docs/POLICIES_RESOURCES_AUDIT.md for that purpose. The sub-module
 * rename is not reverted (it is a typo fix).
 */
export const RETIRED_UNENFORCED_ACTION_CODES = [
  'EDIT_COMMUNITY',
  'DELETE_COMMUNITY',
  'COMMUNITY_STATUS',
  'EDIT_PROPERTY',
  'DELETE_PROPERTY',
  'PROPERTY_STATUS',
  'EDIT_UNIT',
  'DELETE_UNIT',
  'UNIT_OCCUPANCY',
];
export const SUB_MODULE_NAME_TYPO = { code: 'USER_MANAGEMENT', from: 'User Mangement', to: 'User Management' };

/** The three tables whose rows hold a JSON array of action codes next to a `resourceId`. */
const STATEMENT_TABLES = ['policy_statements', 'role_inline_policy_statements', 'user_inline_policy_statements'];

const isRetiredCode = (code: string): boolean => RETIRED_UNENFORCED_ACTION_CODES.includes(code);
const placeholders = (values: readonly unknown[]): string => values.map(() => '?').join(', ');
const parseActions = (value: unknown): string[] =>
  Array.isArray(value) ? (value as string[]) : typeof value === 'string' ? (JSON.parse(value) as string[]) : [];

/** Flips `isActive` for the action rows with these codes, only where it is not already the wanted value (a re-run writes nothing). */
async function setActionsActive(queryRunner: QueryRunner, active: boolean): Promise<void> {
  if (!(await queryRunner.hasTable('actions'))) return;
  await queryRunner.query(
    `UPDATE actions SET isActive = ${active ? 1 : 0} WHERE code IN (${placeholders(RETIRED_UNENFORCED_ACTION_CODES)}) AND isActive = ${active ? 0 : 1}`,
    [...RETIRED_UNENFORCED_ACTION_CODES],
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

/** A live statement under a soft-deleted policy grants nothing (the policy can no longer be attached) but still shows up in listings. */
async function retireOrphanPolicyStatements(queryRunner: QueryRunner): Promise<void> {
  if (!(await queryRunner.hasTable('policy_statements')) || !(await queryRunner.hasTable('policies'))) return;
  await queryRunner.query(
    `UPDATE policy_statements ps INNER JOIN policies p ON p.id = ps.policyId
        SET ps.deleted_at = NOW(6)
      WHERE ps.deleted_at IS NULL AND p.deleted_at IS NOT NULL`,
  );
  const [{ n }]: { n: number | string }[] = await queryRunner.query(
    `SELECT COUNT(*) AS n FROM policy_statements ps INNER JOIN policies p ON p.id = ps.policyId
      WHERE ps.deleted_at IS NULL AND p.deleted_at IS NOT NULL`,
  );
  if (Number(n) !== 0) throw new Error(`${n} live policy statement(s) still point at a soft-deleted policy — aborting`);
}

async function fixSubModuleNameTypo(queryRunner: QueryRunner): Promise<void> {
  if (!(await queryRunner.hasTable('sub_modules'))) return;
  const { code, from, to } = SUB_MODULE_NAME_TYPO;
  const [taken]: { id: number }[] = await queryRunner.query(`SELECT id FROM sub_modules WHERE name = ? AND code <> ?`, [to, code]);
  if (taken) return; // the corrected name belongs to another row — leave the typo rather than collide on the unique name
  await queryRunner.query(`UPDATE sub_modules SET name = ? WHERE code = ? AND name = ?`, [to, code, from]);
}

export class RetirePermissionCodesWithoutEnforcement1799010000000 implements MigrationInterface {
  name = 'RetirePermissionCodesWithoutEnforcement1799010000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await setActionsActive(queryRunner, false);
    for (const table of STATEMENT_TABLES) {
      await stripRetiredCodes(queryRunner, table);
    }
    await retireOrphanPolicyStatements(queryRunner);
    await fixSubModuleNameTypo(queryRunner);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await setActionsActive(queryRunner, true);
  }
}
