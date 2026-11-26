/**
 * READ-ONLY audit of the IAM and workflow data against the rules the API enforces on every write. It reports and
 * never changes anything (every query runs inside START TRANSACTION READ ONLY), so it is safe against any database.
 *
 *   1. Policy statements — managed, role-inline and user-inline — that the API would refuse today: an unknown
 *      resource, an action code that is unknown / inactive / not in that resource's catalogue, an effect other
 *      than Allow, no actions at all, or the same resource twice in one policy.
 *   2. Business-approval codes stored for SUPER_ADMIN or for a user who holds it. At runtime they are ignored
 *      (SUPER_ADMIN never holds them); the SUPER_ADMIN system policy is also cleaned on every API start. Anything
 *      listed here other than that system policy has to be edited or detached by an administrator.
 *   3. Active workflow levels whose approver role is SUPER_ADMIN, or no longer holds the workflow's approve code
 *      through its policies — a level nobody can act on.
 *   4. Reserved-name look-alikes: live roles whose name normalises to SUPER_ADMIN / SYSTEM_ADMIN / BUSINESS_ADMIN (a case variant, an accent, a
 *      full-width spelling, an invisible character) without being that name. By identity they are ordinary business roles — nothing
 *      treats them as protected or as platform roles — but they can be mistaken for the real ones, so an administrator should rename
 *      them (src/common/security/administrator-roles.ts, "THE ONE MECHANISM"). Also reported here: a live role that carries the EXACT name
 *      SYSTEM_ADMIN or BUSINESS_ADMIN but is not system-managed (no "<name> Policy" system policy attached) — typically an ordinary role somebody
 *      created before the name was reserved. SYSTEM_ADMIN is a PLATFORM role by its exact name, so such a role's holders would be treated as
 *      platform administrators: rename it before the API provisions the predefined role (it never adopts an existing role by itself).
 *   5. MIXED-SCOPE ACCOUNTS: accounts that hold BOTH a platform role (SYSTEM_ADMIN, a role of the platform scope registry) and a
 *      business role. The API refuses to create such an account (UserRoleService.addRolesToUser), so they can only predate the scopes.
 *      The report names each account with the roles of each scope and prints the remediation steps for an administrator to carry out.
 *      An account that holds SUPER_ADMIN is NOT a mixed-scope account: the owner of the installation is the one cross-scope identity,
 *      explicitly authorised for both scopes (it is listed in an informational note, never counted as a finding).
 *      It ONLY reports: no assignment is changed, no account is split, nothing is deleted (docs/PLATFORM_RBAC.md, "Mixed-scope accounts").
 *
 * Exit code 0 = clean, 2 = something was found (usable as a deploy gate), 1 = the audit itself failed.
 * Repairs stay with scripts/maintenance/repair-iam-policy-statements.ts (dry run by default).
 *
 *   cd "CCB API"
 *   APP_ENV=<env>   (unset = .env; see src/config/env-file.ts)  \
 *   npx ts-node -T -r tsconfig-paths/register scripts/maintenance/audit-iam-rbac.ts
 */
import { AppDataSource } from '../../src/config/data-source';
import { isReservedRoleNameLookAlike } from '../../src/common/security/administrator-roles';
import { APPROVE_ACTION_CODES, BUSINESS_APPROVAL_ACTION_CODES } from '../../src/modules/iam/business-approval-actions';
import { RESOURCES } from '../../src/modules/iam/resource-catalog';

const SUPER_ADMIN = 'SUPER_ADMIN';
const SYSTEM_ADMIN = 'SYSTEM_ADMIN';
const BUSINESS_ADMIN = 'BUSINESS_ADMIN';

/** The scope registry table is created by the STAGED migration 1799200000000-AddRbacScopes; until it is applied this audit knows SUPER_ADMIN and SYSTEM_ADMIN (by their exact names) as the only platform roles. */
const isMissingTable = (error: unknown): boolean => {
  const e = error as { code?: string; errno?: number; driverError?: { code?: string; errno?: number } } | undefined;
  return e?.code === 'ER_NO_SUCH_TABLE' || e?.errno === 1146 || e?.driverError?.code === 'ER_NO_SUCH_TABLE' || e?.driverError?.errno === 1146;
};

/** What an administrator does about a mixed-scope account — printed after section 5, never carried out by this script. */
const MIXED_SCOPE_REMEDIATION = [
  'Remediation for the accounts above (this audit changed nothing, and nothing in the application changes them for you — no assignment is rewritten, no account is split or deleted):',
  '  How such an account behaves today: it is treated as a PLATFORM account everywhere — the permission resolver drops every business permission for a principal that holds a platform role, so its',
  '  business roles grant nothing; it is hidden from the business administrator\'s Users list; its invitation (if any) belongs to the platform. Nobody can add the mix again, only remove from it.',
  '  The recommended end state is SEPARATE accounts: a SYSTEM_ADMIN (platform) account for System Administration and a business account for Business Administration, each with its own e-mail address.',
  '  For each account decide which scope the PERSON belongs to, then (a platform administrator does this under Users — a business administrator is refused on an account that holds a platform role):',
  '    1. Platform work only      -> remove the account\'s BUSINESS role(s). The account stays a platform administrator (SYSTEM_ADMIN).',
  '    2. Business work only      -> remove the account\'s PLATFORM role(s) (only a super administrator may; the initial SUPER_ADMIN and the last active one are protected and cannot be demoted). The account',
  '                                  then becomes an ordinary business user, which the business administrator manages from then on.',
  '    3. A person who needs both -> TWO accounts with two different e-mail addresses: keep this one for one scope (remove the other scope\'s roles as in 1 or 2) and have the OTHER scope\'s administrator',
  '                                  create an account for the other (the super administrator or a SYSTEM_ADMIN invites a system administrator; the business administrator invites the business user). Never merge them back.',
  '  The history is preserved: the audit trail, the invitations and the account\'s earlier activity stay as they are — only the role assignments change, one role at a time (Users > Roles).',
  '  An account must keep at least one role, so remove the roles of ONE scope, not all of them. Re-run this audit afterwards: section 5 must read "clean".',
];

const STATEMENT_TABLES = [
  { table: 'policy_statements', parent: 'policies', label: 'managed policy' },
  { table: 'role_inline_policy_statements', parent: 'role_inline_policies', label: 'role inline policy' },
  { table: 'user_inline_policy_statements', parent: 'user_inline_policies', label: 'user inline policy' },
] as const;

const allowedByResource = new Map<string, Set<string>>(RESOURCES.map((resource) => [resource.code, new Set(resource.actionCodes)]));

const parseActions = (value: unknown): string[] => {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
};

async function main() {
  await AppDataSource.initialize();
  const runner = AppDataSource.createQueryRunner();
  const findings: string[] = [];
  const report = (section: string, lines: string[]) => {
    console.log(`\n${section}: ${lines.length === 0 ? 'clean' : `${lines.length} finding(s)`}`);
    for (const line of lines) console.log(`  - ${line}`);
    findings.push(...lines);
  };

  try {
    await runner.query('SET SESSION TRANSACTION READ ONLY');
    await runner.query('START TRANSACTION READ ONLY');

    const activeCodes = new Set<string>(
      (await runner.query('SELECT code FROM actions WHERE isActive = 1 AND deleted_at IS NULL')).map((row: { code: string }) => row.code),
    );

    // 1 ── statements the API would refuse today
    const statementProblems: string[] = [];
    for (const { table, parent, label } of STATEMENT_TABLES) {
      const rows: { id: number; policyId: number; effect: string; actions: unknown; resourceCode: string | null; policyName: string }[] =
        await runner.query(
          `SELECT s.id, s.policyId, s.effect, s.actions, r.code AS resourceCode, p.name AS policyName
             FROM ${table} s
             JOIN ${parent} p ON p.id = s.policyId AND p.deleted_at IS NULL
             LEFT JOIN resources r ON r.id = s.resourceId
            WHERE s.deleted_at IS NULL`,
        );
      const perPolicyResource = new Map<string, number>();
      for (const row of rows) {
        const where = `${table}#${row.id} (${label} "${row.policyName}", resource ${row.resourceCode ?? '?'})`;
        const actions = parseActions(row.actions);
        const allowed = row.resourceCode ? allowedByResource.get(row.resourceCode) : undefined;
        if (!row.resourceCode || !allowed) statementProblems.push(`${where}: unknown resource`);
        if (row.effect !== 'Allow') statementProblems.push(`${where}: effect is "${row.effect}", only Allow is supported`);
        if (actions.length === 0) statementProblems.push(`${where}: lists no actions`);
        for (const code of actions) {
          if (!activeCodes.has(code)) statementProblems.push(`${where}: unknown or inactive action code "${code}"`);
          else if (allowed && !allowed.has(code)) statementProblems.push(`${where}: "${code}" does not belong to that resource`);
        }
        const key = `${table}:${row.policyId}:${row.resourceCode}`;
        perPolicyResource.set(key, (perPolicyResource.get(key) ?? 0) + 1);
      }
      for (const [key, count] of perPolicyResource) {
        if (count > 1) statementProblems.push(`${key.split(':')[0]} policy #${key.split(':')[1]}: resource ${key.split(':')[2]} appears in ${count} statements`);
      }
    }
    report('1. policy statements the API would refuse today', statementProblems);

    // 2 ── business-approval codes stored for SUPER_ADMIN or one of its holders
    const approvalProblems: string[] = [];
    const restrictedIn = (value: unknown) => parseActions(value).filter((code) => BUSINESS_APPROVAL_ACTION_CODES.has(code));
    const attachedRows: { roleName: string; policyName: string; isSystem: number; actions: unknown }[] = await runner.query(
      `SELECT r.role_name AS roleName, p.name AS policyName, p.is_system AS isSystem, s.actions
         FROM role_policies rp
         JOIN roles r ON r.id = rp.roleId AND r.deleted_at IS NULL
         JOIN policies p ON p.id = rp.policyId AND p.deleted_at IS NULL
         JOIN policy_statements s ON s.policyId = p.id AND s.deleted_at IS NULL
        WHERE rp.deleted_at IS NULL`,
    );
    for (const row of attachedRows.filter((r) => r.roleName === SUPER_ADMIN)) {
      const codes = restrictedIn(row.actions);
      if (codes.length > 0) {
        const where = row.isSystem ? 'the system policy (cleaned automatically on the next API start)' : `policy "${row.policyName}" (edit or detach it)`;
        approvalProblems.push(`SUPER_ADMIN holds ${codes.join(', ')} through ${where}`);
      }
    }
    const roleInlineRows: { roleName: string; policyName: string; actions: unknown }[] = await runner.query(
      `SELECT r.role_name AS roleName, ip.name AS policyName, s.actions
         FROM role_inline_policy_statements s
         JOIN role_inline_policies ip ON ip.id = s.policyId AND ip.deleted_at IS NULL
         JOIN roles r ON r.id = ip.roleId AND r.deleted_at IS NULL
        WHERE s.deleted_at IS NULL`,
    );
    for (const row of roleInlineRows.filter((r) => r.roleName === SUPER_ADMIN)) {
      const codes = restrictedIn(row.actions);
      if (codes.length > 0) approvalProblems.push(`SUPER_ADMIN holds ${codes.join(', ')} through its inline policy "${row.policyName}" (edit or delete it)`);
    }
    const userInlineRows: { userId: number; policyName: string; actions: unknown; roleName: string }[] = await runner.query(
      `SELECT ip.userId AS userId, ip.name AS policyName, s.actions, r.role_name AS roleName
         FROM user_inline_policy_statements s
         JOIN user_inline_policies ip ON ip.id = s.policyId AND ip.deleted_at IS NULL
         JOIN user_roles ur ON ur.user_id = ip.userId
         JOIN roles r ON r.id = ur.role_id AND r.deleted_at IS NULL
        WHERE s.deleted_at IS NULL`,
    );
    for (const row of userInlineRows.filter((r) => r.roleName === SUPER_ADMIN)) {
      const codes = restrictedIn(row.actions);
      if (codes.length > 0) approvalProblems.push(`user #${row.userId} (holds SUPER_ADMIN) has ${codes.join(', ')} in the inline policy "${row.policyName}" (edit or delete it)`);
    }
    report('2. business-approval codes stored for SUPER_ADMIN or a SUPER_ADMIN holder', approvalProblems);

    // 3 ── active workflow levels nobody can act on
    const codesByRole = new Map<number, Set<string>>();
    const addCodes = (roleId: number, actions: unknown) => {
      const set = codesByRole.get(roleId) ?? new Set<string>();
      for (const code of parseActions(actions)) set.add(code);
      codesByRole.set(roleId, set);
    };
    const attachedByRole: { roleId: number; actions: unknown }[] = await runner.query(
      `SELECT rp.roleId AS roleId, s.actions
         FROM role_policies rp
         JOIN policies p ON p.id = rp.policyId AND p.deleted_at IS NULL
         JOIN policy_statements s ON s.policyId = p.id AND s.deleted_at IS NULL AND s.effect = 'Allow'
        WHERE rp.deleted_at IS NULL`,
    );
    for (const row of attachedByRole) addCodes(row.roleId, row.actions);
    const inlineByRole: { roleId: number; actions: unknown }[] = await runner.query(
      `SELECT ip.roleId AS roleId, s.actions
         FROM role_inline_policy_statements s
         JOIN role_inline_policies ip ON ip.id = s.policyId AND ip.deleted_at IS NULL
        WHERE s.deleted_at IS NULL AND s.effect = 'Allow'`,
    );
    for (const row of inlineByRole) addCodes(row.roleId, row.actions);

    const levels: { workflowType: string; levelOrder: number; roleId: number; roleName: string }[] = await runner.query(
      `SELECT d.workflowType AS workflowType, l.levelOrder AS levelOrder, l.roleId AS roleId, r.role_name AS roleName
         FROM workflow_definition_levels l
         JOIN workflow_definitions d ON d.id = l.definitionId AND d.status = 'ACTIVE' AND d.deleted_at IS NULL
         JOIN roles r ON r.id = l.roleId AND r.deleted_at IS NULL
        WHERE l.deleted_at IS NULL
        ORDER BY d.workflowType, l.levelOrder`,
    );
    const workflowProblems: string[] = [];
    for (const level of levels) {
      const at = `${level.workflowType} workflow, Level ${level.levelOrder + 1}, role "${level.roleName}"`;
      const required = (APPROVE_ACTION_CODES as Record<string, string[]>)[level.workflowType] ?? [];
      if (level.roleName === SUPER_ADMIN) workflowProblems.push(`${at}: SUPER_ADMIN cannot be a workflow approver — publish a new version with a business role`);
      else if (!required.some((code) => codesByRole.get(level.roleId)?.has(code))) {
        workflowProblems.push(`${at}: the role no longer holds ${required.join(' / ')} — grant it again or publish a new version with another role`);
      }
    }
    report('3. active workflow levels nobody can act on', workflowProblems);

    // 4 ── reserved-name look-alikes: by identity an ordinary business role, but one that can be mistaken for SUPER_ADMIN / SYSTEM_ADMIN / BUSINESS_ADMIN — and a role that carries SYSTEM_ADMIN / BUSINESS_ADMIN EXACTLY without being system-managed
    const roleNameRows: { id: number; roleName: string }[] = await runner.query('SELECT id, role_name AS roleName FROM roles WHERE deleted_at IS NULL ORDER BY id');
    const systemManagedRows: { roleId: number | string }[] = await runner.query(
      `SELECT rp.roleId AS roleId
         FROM role_policies rp
         JOIN roles r ON r.id = rp.roleId AND r.deleted_at IS NULL
         JOIN policies p ON p.id = rp.policyId AND p.deleted_at IS NULL AND p.is_system = 1
        WHERE rp.deleted_at IS NULL AND BINARY p.name = CONCAT(r.role_name, ' Policy')`,
    );
    const systemManagedRoleIds = new Set(systemManagedRows.map((row) => Number(row.roleId)));
    report('4. reserved-name look-alike roles and unmanaged predefined names', [
      ...roleNameRows
        .filter((row) => isReservedRoleNameLookAlike(row.roleName))
        .map(
          (row) =>
            `role #${row.id} "${row.roleName}" reads like a predefined role name but is not it — it is an ordinary business role (it holds no platform power), yet it can be mistaken for the protected one: rename it on Roles > Edit`,
        ),
      ...roleNameRows
        .filter((row) => (row.roleName === SYSTEM_ADMIN || row.roleName === BUSINESS_ADMIN) && !systemManagedRoleIds.has(row.id))
        .map((row) =>
          row.roleName === SYSTEM_ADMIN
            ? `role #${row.id} "${row.roleName}" carries the predefined platform name EXACTLY but is not system-managed (no "${row.roleName} Policy" attached) — SYSTEM_ADMIN is a platform role by its exact name, so its holders count as platform administrators and ` +
              'the API will not provision the predefined role while this one exists: rename it on Roles > Edit (an ordinary business role can use another name), then restart the API'
            : `role #${row.id} "${row.roleName}" carries the predefined business-administrator name but is not system-managed (no "${row.roleName} Policy" attached) — the API left it untouched; the initial setup can adopt it on request, or rename it`,
        ),
    ]);

    // 5 ── mixed-scope accounts: a platform role AND a business role on one account. Identification + remediation advice only — no assignment is changed, no account is split.
    let systemRoleIds = new Set<number>();
    try {
      // SYSTEM rows — and the value written before the rename (2026-11-25), which means the same, until the staged migration rewrites it
      const scopeRows: { entityId: number | string }[] = await runner.query("SELECT entity_id AS entityId FROM rbac_scopes WHERE entity_kind = 'ROLE' AND scope IN ('SYSTEM', 'PLATFORM')");
      systemRoleIds = new Set(scopeRows.map((row) => Number(row.entityId)));
    } catch (error) {
      if (!isMissingTable(error)) throw error;
      console.log('\n(the rbac_scopes table does not exist yet — the staged migration 1799200000000 is not applied — so SUPER_ADMIN and SYSTEM_ADMIN (by their exact names) are the only platform roles section 5 can recognise)');
    }
    const heldRoleRows: { userId: number; email: string; active: number | boolean; roleId: number; roleName: string }[] = await runner.query(
      `SELECT ur.user_id AS userId, u.email AS email, u.active AS active, r.id AS roleId, r.role_name AS roleName
         FROM user_roles ur
         JOIN users u ON u.id = ur.user_id AND u.deleted_at IS NULL
         JOIN roles r ON r.id = ur.role_id AND r.deleted_at IS NULL
        WHERE ur.deleted_at IS NULL
        ORDER BY ur.user_id, r.id`,
    );
    const accounts = new Map<number, { email: string; active: boolean; owner: boolean; platform: string[]; business: string[] }>();
    for (const row of heldRoleRows) {
      const account = accounts.get(row.userId) ?? { email: row.email, active: Number(row.active) === 1, owner: false, platform: [], business: [] };
      if (row.roleName === SUPER_ADMIN) account.owner = true;
      // PLATFORM = SUPER_ADMIN and SYSTEM_ADMIN by their exact names, or a role recorded in the scope registry; every other role is a business role (exact identity — never a guess from a look-alike name).
      (row.roleName === SUPER_ADMIN || row.roleName === SYSTEM_ADMIN || systemRoleIds.has(Number(row.roleId)) ? account.platform : account.business).push(`${row.roleName} (#${row.roleId})`);
      accounts.set(row.userId, account);
    }
    // The owner of the installation (SUPER_ADMIN) is the one cross-scope identity, explicitly authorised for both scopes: an account holding it is not an unauthorised mix. It is listed below for
    // information only (a business role on that account is redundant, never a privilege problem) and is never counted as a finding.
    const ownerAccounts = [...accounts.entries()].filter(([, account]) => account.owner && account.business.length > 0);
    const mixedAccounts = [...accounts.entries()].filter(([, account]) => !account.owner && account.platform.length > 0 && account.business.length > 0);
    report(
      '5. mixed-scope accounts (a platform role and a business role on one account; the SUPER_ADMIN, authorised for both scopes, is exempt)',
      mixedAccounts.map(
        ([userId, account]) =>
          `account #${userId} <${account.email}> (${account.active ? 'active' : 'inactive'}) holds platform role(s) ${account.platform.join(', ')} AND business role(s) ${account.business.join(', ')}`,
      ),
    );
    if (ownerAccounts.length > 0) {
      console.log(`  (information, not a finding) ${ownerAccounts.length} SUPER_ADMIN account(s) also hold business role(s) — the owner is cross-scope by design, so nothing is wrong; the extra role(s) are redundant:`);
      for (const [userId, account] of ownerAccounts) console.log(`    account #${userId} <${account.email}> holds ${account.platform.join(', ')} and ${account.business.join(', ')}`);
    }
    if (mixedAccounts.length > 0) for (const line of MIXED_SCOPE_REMEDIATION) console.log(line);

    await runner.query('ROLLBACK');
    console.log(findings.length === 0 ? '\nAudit clean.' : `\n${findings.length} finding(s) in total — see above. Nothing was changed.`);
    process.exitCode = findings.length === 0 ? 0 : 2;
  } finally {
    await runner.release();
    await AppDataSource.destroy();
  }
}

main().catch((error) => {
  console.error('Audit failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
