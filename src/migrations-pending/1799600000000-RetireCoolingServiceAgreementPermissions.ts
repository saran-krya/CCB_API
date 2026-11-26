import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * STAGED, NOT APPLIED. This file sits in `src/migrations-pending/` on purpose (like the other staged migrations there): the migration loader reads
 * `src/migrations/`, and a file placed there runs against the database the next time the API starts (DB_MIGRATIONS_RUN defaults to true) — including a
 * developer's `nest start --watch`. Nothing runs this file until it is moved:
 *
 *     move "CCB API/src/migrations-pending/1799600000000-RetireCoolingServiceAgreementPermissions.ts" "CCB API/src/migrations/"
 *
 * then start the API (or `npm run migration:run`). Back the database up first.
 *
 * The Cooling Service Agreement is removed from CCB: the module (controller, service, entities, DTOs), its two routes' worth of permission codes,
 * the web screens that read it, and the rule that a unit is billable only with an ACTIVE agreement. A unit is billable again when its OWN status is
 * ACTIVE (src/modules/unit/unit-billable.util.ts), which is exactly the rule the agreement migration (1798500000000) replaced and backfilled from.
 *
 * What this migration retires, for an established database (nothing is hard-deleted, every write is re-read and compared, a mismatch throws and
 * rolls the whole migration back):
 *
 *   1. `actions` — VIEW_COOLING_SERVICE and MANAGE_COOLING_SERVICE are marked `isActive = 0`. Every catalogue read (Policy editor, role permission
 *      tree, navigation) filters on `isActive`, and the seeds no longer create or touch them.
 *   2. Statements — the two codes are removed from every statement in `policy_statements`, `role_inline_policy_statements`,
 *      `user_inline_policy_statements`. A statement left with no action at all is soft-deleted (`deleted_at`) instead of staying behind as an empty grant.
 *
 * Deliberately NOT touched (the project's rule: no data is dropped without a separate, approved data-retention decision — see
 * docs/DEVELOPMENT_PHASE_RETIREMENT.md for the same stance on Development / Phase):
 *   - the tables `cooling_service_agreements` and `cooling_service_agreement_history` and every row in them, and the `typeorm_metadata` row of the
 *     generated column `cooling_service_agreements.active_unit_key`. No entity maps them any more; TypeORM's schema sync only reads the tables
 *     of entities it knows, so they are inert. To drop them later, after that decision:
 *         DROP TABLE cooling_service_agreement_history; DROP TABLE cooling_service_agreements;
 *         DELETE FROM typeorm_metadata WHERE `table` = 'cooling_service_agreements';
 *   - the historical `audit_logs` rows (module `cooling_service_agreements` stays classified as a business module, so they remain readable),
 *     the legacy `role_permissions` rows, every role, policy and attachment.
 *
 * BEFORE relying on the new billing rule, compare the two definitions on the target database (read-only):
 *
 *     SELECT u.id, u.unit_status, csa.status AS agreement_status
 *       FROM units u LEFT JOIN cooling_service_agreements csa ON csa.unit_id = u.id AND csa.status <> 'terminated'
 *      WHERE u.deleted_at IS NULL AND ((u.unit_status = 'active') <> (csa.status = 'active'));
 *
 * Every row returned changes sides (billable <-> not billable) with this change.
 *
 * Idempotent: a second run finds nothing to change. down() re-activates the two catalogue rows and restores nothing else: which statement held
 * which code cannot be reconstructed once other writes have happened.
 */
export const RETIRED_COOLING_SERVICE_CODES = ['VIEW_COOLING_SERVICE', 'MANAGE_COOLING_SERVICE'];

/** The three tables whose rows hold a JSON array of action codes next to a `resourceId`. */
const STATEMENT_TABLES = ['policy_statements', 'role_inline_policy_statements', 'user_inline_policy_statements'];

const isRetiredCode = (code: string): boolean => RETIRED_COOLING_SERVICE_CODES.includes(code);
const placeholders = (values: readonly unknown[]): string => values.map(() => '?').join(', ');
const parseActions = (value: unknown): string[] =>
  Array.isArray(value) ? (value as string[]) : typeof value === 'string' ? (JSON.parse(value) as string[]) : [];

async function setActionsActive(queryRunner: QueryRunner, active: boolean): Promise<void> {
  if (!(await queryRunner.hasTable('actions'))) return;
  await queryRunner.query(
    `UPDATE actions SET isActive = ${active ? 1 : 0} WHERE code IN (${placeholders(RETIRED_COOLING_SERVICE_CODES)}) AND isActive = ${active ? 0 : 1}`,
    [...RETIRED_COOLING_SERVICE_CODES],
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

export class RetireCoolingServiceAgreementPermissions1799600000000 implements MigrationInterface {
  name = 'RetireCoolingServiceAgreementPermissions1799600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await setActionsActive(queryRunner, false);
    for (const table of STATEMENT_TABLES) {
      await stripRetiredCodes(queryRunner, table);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await setActionsActive(queryRunner, true);
  }
}
