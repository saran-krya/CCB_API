import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * STAGED, NOT APPLIED. This file sits in `src/migrations-pending/` on purpose (like 1799100000000-AddEmailEventBindings.ts and 1799200000000-AddRbacScopes.ts): the migration loader only reads
 * `src/migrations/`, and a file there is run against the database the next time the API starts (DB_MIGRATIONS_RUN defaults to true) — including the developer's `nest start --watch`. Nothing runs
 * this file until it is moved:
 *
 *     move "CCB API/src/migrations-pending/1799300000000-RetirePlatformRolePolicyPermissions.ts" "CCB API/src/migrations/"
 *
 * then start the API (or `npm run migration:run`). It is independent of the other two staged migrations (it reads `rbac_scopes` only when that table exists), so the three may be promoted in
 * timestamp order together or one at a time.
 *
 * Retires the PLATFORM twins of the Roles and Policies permissions.
 *
 *   Roles and Policies are managed in BOTH administration areas by ONE set of permission codes now (the COMMON resources ROLE and POLICY — administration-permissions.ts): the codes say WHETHER a
 *   caller may use the role / policy routes, and the caller's own scope (System administrator: System; Business administrator: Business; SUPER_ADMIN: either) says WHICH roles and policies it reaches.
 *   The eight platform twins have no use left:
 *
 *       PLATFORM_ROLE_VIEW / _CREATE / _EDIT / _DELETE      ->  VIEW_ROLE / CREATE_ROLE / EDIT_ROLE / DELETE_ROLE
 *       PLATFORM_POLICY_VIEW / _CREATE / _EDIT / _DELETE    ->  VIEW_POLICY / CREATE_POLICY / EDIT_POLICY / DELETE_POLICY
 *
 *   What this migration does — nothing is hard-deleted, every write is re-read and compared, a mismatch throws and rolls the whole migration back:
 *
 *   1. Statements of a PLATFORM-SCOPE managed policy (the two system policies "SUPER_ADMIN Policy" / "SYSTEM_ADMIN Policy", matched on their EXACT name, and every policy `rbac_scopes` lists as a
 *      PLATFORM policy — a custom System policy): the grant is CARRIED OVER, so a System role keeps exactly the access it had. A statement on the retired resource (PLATFORM_ROLE / PLATFORM_POLICY)
 *      is re-pointed at the shared resource (ROLE / POLICY) with its codes translated; when the same policy already has a statement for the shared resource (the SUPER_ADMIN's policy holds both
 *      families) the codes are merged into it and the retired statement is soft-deleted. A System role's reach does not grow: the shared codes confine it to the System roles and policies
 *      exactly as the twins did (the actor's scope, in RoleService / PolicyAccessService / PolicyQueryService / IamService).
 *   2. Every OTHER place a retired code can sit — a BUSINESS managed policy, a role's or a user's inline policy (inline policies are the business side's: the API refuses them for a platform role and a
 *      platform account) — held an INERT grant: the permission resolver has always dropped a platform-only code from a principal without a platform role, and no write could list one. Those codes
 *      are only REMOVED (a statement left with no action is soft-deleted), never translated — translating them would hand a business role the shared permission it never effectively held.
 *   3. The catalogue: the eight `actions` rows, the `screens` PLATFORM_ROLES / PLATFORM_POLICIES and the `sub_modules` PLATFORM_ROLES / PLATFORM_POLICIES are marked `isActive = 0` (every catalogue read filters
 *      on it; the seeds no longer create them and never touch `isActive` on an existing row, so this does not heal itself), and the `resources` PLATFORM_ROLE / PLATFORM_POLICY are SOFT-deleted — only
 *      after the check that no live statement of any table still points at them.
 *
 *   Deliberately NOT touched: the legacy `role_permissions` rows (authorization ignores that table), `audit_logs`, every role, policy, role-policy attachment and user-role assignment, and the
 *   `rbac_scopes` table.
 *
 * Idempotent: a second run finds no retired code and changes nothing (the catalogue updates are conditional on the current value).
 *
 * WHAT CANNOT WORK UNTIL THIS IS APPLIED (the API itself starts and serves without it):
 *   - a custom System policy that lists a retired code keeps an INERT grant, so a custom System role that was given System role / policy management through those twins cannot use the Roles / Policies
 *     pages until this migration translates the grant (or somebody re-selects the Roles / Policies resource in that policy's editor). The two predefined System roles are not affected: SYSTEM_ADMIN's
 *     policy mirrors the catalogue on every start and SUPER_ADMIN's resolves everything;
 *   - the retired catalogue rows (if the API ever ran with the former seeds) stay in the database: the policy editors already ignore a resource the catalogue no longer defines, but the legacy
 *     navigation catalogue (GET /auth/me/nav-catalog) still lists the two retired sub-modules until `isActive` is cleared — the web draws no entry for a code it has no rule for, so it is cosmetic.
 *
 * Rollback — down() re-activates the catalogue rows and un-deletes the two resources and restores NOTHING else: which statement held which twin cannot be reconstructed once the shared statements were
 * merged. The predefined roles' policies are re-synced from the catalogue on the next start of the code that has the twins; a custom System policy would have to be edited again.
 */
export const RETIRED_PLATFORM_ROLE_POLICY_CODES: Readonly<Record<string, string>> = {
    PLATFORM_ROLE_VIEW: 'VIEW_ROLE',
    PLATFORM_ROLE_CREATE: 'CREATE_ROLE',
    PLATFORM_ROLE_EDIT: 'EDIT_ROLE',
    PLATFORM_ROLE_DELETE: 'DELETE_ROLE',
    PLATFORM_POLICY_VIEW: 'VIEW_POLICY',
    PLATFORM_POLICY_CREATE: 'CREATE_POLICY',
    PLATFORM_POLICY_EDIT: 'EDIT_POLICY',
    PLATFORM_POLICY_DELETE: 'DELETE_POLICY',
};
/** The retired catalogue resource -> the shared resource its statements move to. */
export const RETIRED_RESOURCE_TO_SHARED: Readonly<Record<string, string>> = { PLATFORM_ROLE: 'ROLE', PLATFORM_POLICY: 'POLICY' };
export const RETIRED_SCREEN_CODES = ['PLATFORM_ROLES', 'PLATFORM_POLICIES'];
export const RETIRED_SUB_MODULE_CODES = ['PLATFORM_ROLES', 'PLATFORM_POLICIES'];
/** The two predefined system policies — platform entities matched on their EXACT (case-sensitive) name. */
export const PLATFORM_SYSTEM_POLICY_NAMES = ['SUPER_ADMIN Policy', 'SYSTEM_ADMIN Policy'];

const RETIRED_CODES = Object.keys(RETIRED_PLATFORM_ROLE_POLICY_CODES);
const RETIRED_RESOURCE_CODES = Object.keys(RETIRED_RESOURCE_TO_SHARED);
const SHARED_RESOURCE_CODES = Object.values(RETIRED_RESOURCE_TO_SHARED);
const MANAGED_TABLE = 'policy_statements';
const INLINE_TABLES = ['role_inline_policy_statements', 'user_inline_policy_statements'];

const isRetiredCode = (code: string): boolean => Object.prototype.hasOwnProperty.call(RETIRED_PLATFORM_ROLE_POLICY_CODES, code);
const toShared = (code: string): string => (isRetiredCode(code) ? RETIRED_PLATFORM_ROLE_POLICY_CODES[code] : code);
const unique = (codes: readonly string[]): string[] => [...new Set(codes)];
const placeholders = (values: readonly unknown[]): string => values.map(() => '?').join(', ');
const parseActions = (value: unknown): string[] => (Array.isArray(value) ? (value as string[]) : typeof value === 'string' ? (JSON.parse(value) as string[]) : []);
const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((code, index) => code === b[index]);

interface StatementRow {
    id: number;
    policyId?: number;
    resourceId?: number;
    actions: unknown;
}

/** The ids of the managed policies of the PLATFORM scope: the two system policies by exact name, plus every policy the scope registry lists as PLATFORM (when that table exists). */
async function systemPolicyIds(queryRunner: QueryRunner): Promise<Set<number>> {
    const ids = new Set<number>();
    if (!(await queryRunner.hasTable('policies'))) return ids;
    const named: { id: number }[] = await queryRunner.query(
        `SELECT id FROM policies WHERE deleted_at IS NULL AND is_system = 1 AND BINARY name IN (?, ?)`,
        [...PLATFORM_SYSTEM_POLICY_NAMES],
    );
    named.forEach((row) => ids.add(Number(row.id)));
    if (await queryRunner.hasTable('rbac_scopes')) {
        // the System scope is stored as 'SYSTEM'; 'PLATFORM' is the value written before 2026-11-25 and may still be in the table (1799200000000 rewrites it) — both mean SYSTEM
        const registered: { id: number }[] = await queryRunner.query(`SELECT entity_id AS id FROM rbac_scopes WHERE entity_kind = 'POLICY' AND scope IN ('SYSTEM', 'PLATFORM')`);
        registered.forEach((row) => ids.add(Number(row.id)));
    }
    return ids;
}

async function liveStatements(queryRunner: QueryRunner, table: string): Promise<StatementRow[]> {
    if (!(await queryRunner.hasTable(table))) return [];
    return table === MANAGED_TABLE
        ? queryRunner.query(`SELECT id, policyId, resourceId, actions FROM \`${table}\` WHERE deleted_at IS NULL`)
        : queryRunner.query(`SELECT id, actions FROM \`${table}\` WHERE deleted_at IS NULL`);
}

/** Removes the retired codes from ONE statement, soft-deleting it when nothing is left — the INERT-grant case (nothing is translated). */
async function stripRetired(queryRunner: QueryRunner, table: string, row: StatementRow): Promise<void> {
    const before = parseActions(row.actions);
    const after = before.filter((code) => !isRetiredCode(code));
    await queryRunner.query(`UPDATE \`${table}\` SET actions = ? WHERE id = ?`, [JSON.stringify(after), row.id]);
    const retire = after.length === 0;
    if (retire) await queryRunner.query(`UPDATE \`${table}\` SET deleted_at = NOW(6) WHERE id = ? AND deleted_at IS NULL`, [row.id]);

    const [reread]: { actions: unknown; deleted_at: Date | null }[] = await queryRunner.query(`SELECT actions, deleted_at FROM \`${table}\` WHERE id = ?`, [row.id]);
    if (!reread || !sameList(parseActions(reread.actions), after) || (retire && !reread.deleted_at)) {
        throw new Error(
            `Equivalence check FAILED for ${table}.id=${row.id}: expected ${JSON.stringify(after)}${retire ? ' (soft-deleted)' : ''}, re-read from the database got ` +
                `${JSON.stringify(reread ? parseActions(reread.actions) : null)} — aborting, no partial state is committed`,
        );
    }
}

/** Carries ONE statement of a platform-scope managed policy over to the shared resource: merged into the policy's own statement for it when there is one, else re-pointed. */
async function translateStatement(queryRunner: QueryRunner, row: StatementRow, targetResourceId: number): Promise<void> {
    const mapped = unique(parseActions(row.actions).map(toShared));
    const [sibling]: { id: number; actions: unknown }[] = await queryRunner.query(
        `SELECT id, actions FROM policy_statements WHERE policyId = ? AND resourceId = ? AND deleted_at IS NULL AND id <> ? ORDER BY id LIMIT 1`,
        [row.policyId, targetResourceId, row.id],
    );

    if (sibling) {
        const merged = unique([...parseActions(sibling.actions), ...mapped]);
        await queryRunner.query(`UPDATE policy_statements SET actions = ? WHERE id = ?`, [JSON.stringify(merged), sibling.id]);
        await queryRunner.query(`UPDATE policy_statements SET deleted_at = NOW(6) WHERE id = ? AND deleted_at IS NULL`, [row.id]);
        const [keeper]: { actions: unknown }[] = await queryRunner.query(`SELECT actions FROM policy_statements WHERE id = ?`, [sibling.id]);
        const [gone]: { deleted_at: Date | null }[] = await queryRunner.query(`SELECT deleted_at FROM policy_statements WHERE id = ?`, [row.id]);
        if (!keeper || !sameList(parseActions(keeper.actions), merged) || !gone?.deleted_at) {
            throw new Error(`Equivalence check FAILED merging policy_statements.id=${row.id} into id=${sibling.id}: expected ${JSON.stringify(merged)} — aborting, no partial state is committed`);
        }
        return;
    }

    await queryRunner.query(`UPDATE policy_statements SET resourceId = ?, actions = ? WHERE id = ?`, [targetResourceId, JSON.stringify(mapped), row.id]);
    const [moved]: { resourceId: number; actions: unknown }[] = await queryRunner.query(`SELECT resourceId, actions FROM policy_statements WHERE id = ?`, [row.id]);
    if (!moved || Number(moved.resourceId) !== targetResourceId || !sameList(parseActions(moved.actions), mapped)) {
        throw new Error(`Equivalence check FAILED re-pointing policy_statements.id=${row.id}: expected resource ${targetResourceId} and ${JSON.stringify(mapped)} — aborting, no partial state is committed`);
    }
}

/** Steps 1 and 2: every live statement that lists a retired code is translated (platform-scope managed policy) or stripped (everywhere else). Throws when nothing it needs is there. */
async function rewriteStatements(queryRunner: QueryRunner): Promise<void> {
    const resources: { id: number; code: string }[] = (await queryRunner.hasTable('resources'))
        ? await queryRunner.query(
              `SELECT id, code FROM resources WHERE deleted_at IS NULL AND code IN (${placeholders([...RETIRED_RESOURCE_CODES, ...SHARED_RESOURCE_CODES])})`,
              [...RETIRED_RESOURCE_CODES, ...SHARED_RESOURCE_CODES],
          )
        : [];
    const idByCode = new Map(resources.map((resource) => [resource.code, Number(resource.id)]));
    const codeById = new Map(resources.map((resource) => [Number(resource.id), resource.code]));
    // A statement needs handling when it lists a retired code — or when it is an EMPTY statement on a retired resource (it grants nothing and the resource is about to go).
    const managed = (await liveStatements(queryRunner, MANAGED_TABLE)).filter(
        (row) => parseActions(row.actions).some(isRetiredCode) || (parseActions(row.actions).length === 0 && RETIRED_RESOURCE_TO_SHARED[codeById.get(Number(row.resourceId)) ?? ''] !== undefined),
    );
    if (managed.length > 0) {
        const platformIds = await systemPolicyIds(queryRunner);

        for (const row of managed) {
            const retiredResource = codeById.get(Number(row.resourceId));
            const sharedCode = retiredResource ? RETIRED_RESOURCE_TO_SHARED[retiredResource] : undefined;
            // translated only where the grant was EFFECTIVE: a platform-scope policy, on the retired resource it was always written under (an empty statement has nothing to carry over)
            if (platformIds.has(Number(row.policyId)) && sharedCode !== undefined && parseActions(row.actions).length > 0) {
                const target = idByCode.get(sharedCode);
                if (target === undefined) throw new Error(`The shared resource ${sharedCode} is missing: the grants of policy_statements.id=${row.id} cannot be carried over — aborting, nothing is changed`);
                await translateStatement(queryRunner, row, target);
            } else {
                await stripRetired(queryRunner, MANAGED_TABLE, row);
            }
        }
    }
    for (const table of INLINE_TABLES) {
        for (const row of (await liveStatements(queryRunner, table)).filter((candidate) => parseActions(candidate.actions).some(isRetiredCode))) {
            await stripRetired(queryRunner, table, row);
        }
    }

    // Nothing live may still list a retired code, in any of the three tables.
    for (const table of [MANAGED_TABLE, ...INLINE_TABLES]) {
        const left = (await liveStatements(queryRunner, table)).filter((row) => parseActions(row.actions).some(isRetiredCode));
        if (left.length > 0) throw new Error(`${left.length} live statement(s) in ${table} still list a retired PLATFORM_ROLE_* / PLATFORM_POLICY_* code — aborting, no partial state is committed`);
    }
}

/** Step 3: the catalogue rows. Conditional on the current value, so a re-run writes nothing. */
async function retireCatalogue(queryRunner: QueryRunner): Promise<void> {
    if (await queryRunner.hasTable('actions')) {
        await queryRunner.query(`UPDATE actions SET isActive = 0 WHERE code IN (${placeholders(RETIRED_CODES)}) AND isActive = 1`, [...RETIRED_CODES]);
    }
    if (await queryRunner.hasTable('screens')) {
        await queryRunner.query(`UPDATE screens SET isActive = 0 WHERE code IN (${placeholders(RETIRED_SCREEN_CODES)}) AND isActive = 1`, [...RETIRED_SCREEN_CODES]);
    }
    if (await queryRunner.hasTable('sub_modules')) {
        await queryRunner.query(`UPDATE sub_modules SET isActive = 0 WHERE code IN (${placeholders(RETIRED_SUB_MODULE_CODES)}) AND isActive = 1`, [...RETIRED_SUB_MODULE_CODES]);
    }
    if (!(await queryRunner.hasTable('resources'))) return;

    // The resources are soft-deleted only when nothing live points at them any more.
    for (const table of [MANAGED_TABLE, ...INLINE_TABLES]) {
        if (!(await queryRunner.hasTable(table))) continue;
        const [{ n }]: { n: number | string }[] = await queryRunner.query(
            `SELECT COUNT(*) AS n FROM \`${table}\` s INNER JOIN resources r ON r.id = s.resourceId WHERE s.deleted_at IS NULL AND r.code IN (${placeholders(RETIRED_RESOURCE_CODES)})`,
            [...RETIRED_RESOURCE_CODES],
        );
        if (Number(n) !== 0) throw new Error(`${n} live statement(s) in ${table} still point at a retired platform Roles / Policies resource — aborting, no partial state is committed`);
    }
    await queryRunner.query(`UPDATE resources SET deleted_at = NOW(6) WHERE code IN (${placeholders(RETIRED_RESOURCE_CODES)}) AND deleted_at IS NULL`, [...RETIRED_RESOURCE_CODES]);
}

export class RetirePlatformRolePolicyPermissions1799300000000 implements MigrationInterface {
    name = 'RetirePlatformRolePolicyPermissions1799300000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await rewriteStatements(queryRunner);
        await retireCatalogue(queryRunner);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        if (await queryRunner.hasTable('actions')) {
            await queryRunner.query(`UPDATE actions SET isActive = 1 WHERE code IN (${placeholders(RETIRED_CODES)}) AND isActive = 0`, [...RETIRED_CODES]);
        }
        if (await queryRunner.hasTable('screens')) {
            await queryRunner.query(`UPDATE screens SET isActive = 1 WHERE code IN (${placeholders(RETIRED_SCREEN_CODES)}) AND isActive = 0`, [...RETIRED_SCREEN_CODES]);
        }
        if (await queryRunner.hasTable('sub_modules')) {
            await queryRunner.query(`UPDATE sub_modules SET isActive = 1 WHERE code IN (${placeholders(RETIRED_SUB_MODULE_CODES)}) AND isActive = 0`, [...RETIRED_SUB_MODULE_CODES]);
        }
        if (await queryRunner.hasTable('resources')) {
            await queryRunner.query(`UPDATE resources SET deleted_at = NULL WHERE code IN (${placeholders(RETIRED_RESOURCE_CODES)}) AND deleted_at IS NOT NULL`, [...RETIRED_RESOURCE_CODES]);
        }
    }
}
