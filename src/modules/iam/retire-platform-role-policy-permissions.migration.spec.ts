import { QueryRunner } from 'typeorm';
import {
  PLATFORM_SYSTEM_POLICY_NAMES,
  RETIRED_PLATFORM_ROLE_POLICY_CODES,
  RETIRED_RESOURCE_TO_SHARED,
  RETIRED_SCREEN_CODES,
  RETIRED_SUB_MODULE_CODES,
  RetirePlatformRolePolicyPermissions1799300000000,
} from '../../migrations-pending/1799300000000-RetirePlatformRolePolicyPermissions';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { RESOURCES } from './resource-catalog';

// The staged migration that retires PLATFORM_ROLE_* / PLATFORM_POLICY_* (Roles and Policies now have ONE set of codes for both administration areas). Run against a small in-memory stand-in for the
// database that answers exactly the statements the migration issues and fails on any other, so the test also pins WHAT it is allowed to do: only SELECT and UPDATE, never a DELETE / DROP / INSERT.
//   - a grant of a PLATFORM-SCOPE managed policy is CARRIED OVER to the shared codes (a System role keeps its access);
//   - the same code in a BUSINESS policy or an inline policy was INERT and is only removed — translating it would hand a business role a permission it never effectively held.

type Row = Record<string, any>;

function fakeDatabase(tables: Record<string, Row[]>, options: { ignoreActionWrites?: boolean } = {}) {
  const issued: string[] = [];
  const state = { rowsChanged: 0 };
  const touched = new Set<string>();
  const normalize = (sql: string) => sql.replace(/`/g, '').replace(/\s+/g, ' ').trim();
  const rowsOf = (table: string): Row[] => tables[table] ?? [];
  const live = (table: string) => rowsOf(table).filter((row) => !row.deleted_at);
  const byId = (table: string, id: number) => rowsOf(table).find((row) => row.id === id);
  const noteWrite = (table: string) => {
    touched.add(table);
    state.rowsChanged++;
  };

  const runner = {
    hasTable: async (table: string) => table in tables,
    query: async (sql: string, params: any[] = []): Promise<any> => {
      const text = normalize(sql);
      issued.push(text);
      let m: RegExpMatchArray | null;

      if (text === 'SELECT id FROM policies WHERE deleted_at IS NULL AND is_system = 1 AND BINARY name IN (?, ?)') {
        return live('policies').filter((row) => row.is_system === 1 && params.includes(row.name)).map((row) => ({ id: row.id }));
      }
      if (text === "SELECT entity_id AS id FROM rbac_scopes WHERE entity_kind = 'POLICY' AND scope IN ('SYSTEM', 'PLATFORM')") {
        return rowsOf('rbac_scopes').filter((row) => row.entity_kind === 'POLICY' && ['SYSTEM', 'PLATFORM'].includes(row.scope)).map((row) => ({ id: row.entity_id }));
      }
      if ((m = text.match(/^SELECT id, code FROM resources WHERE deleted_at IS NULL AND code IN \([?, ]+\)$/))) {
        return live('resources').filter((row) => params.includes(row.code)).map((row) => ({ id: row.id, code: row.code }));
      }
      if ((m = text.match(/^SELECT id, policyId, resourceId, actions FROM (\w+) WHERE deleted_at IS NULL$/))) {
        return live(m[1]).map((row) => ({ id: row.id, policyId: row.policyId, resourceId: row.resourceId, actions: row.actions }));
      }
      if ((m = text.match(/^SELECT id, actions FROM (\w+) WHERE deleted_at IS NULL$/))) {
        return live(m[1]).map((row) => ({ id: row.id, actions: row.actions }));
      }
      if (text === 'SELECT id, actions FROM policy_statements WHERE policyId = ? AND resourceId = ? AND deleted_at IS NULL AND id <> ? ORDER BY id LIMIT 1') {
        return live('policy_statements')
          .filter((row) => row.policyId === params[0] && row.resourceId === params[1] && row.id !== params[2])
          .sort((a, b) => a.id - b.id)
          .slice(0, 1)
          .map((row) => ({ id: row.id, actions: row.actions }));
      }
      if ((m = text.match(/^UPDATE (\w+) SET actions = \? WHERE id = \?$/))) {
        if (options.ignoreActionWrites) return undefined;
        byId(m[1], params[1])!.actions = params[0]; // a JSON string, exactly as the migration writes it
        noteWrite(m[1]);
        return undefined;
      }
      if ((m = text.match(/^UPDATE (\w+) SET deleted_at = NOW\(6\) WHERE id = \? AND deleted_at IS NULL$/))) {
        const row = byId(m[1], params[0])!;
        if (!row.deleted_at) {
          row.deleted_at = new Date('2026-11-25T00:00:00Z');
          noteWrite(m[1]);
        }
        return undefined;
      }
      if (text === 'UPDATE policy_statements SET resourceId = ?, actions = ? WHERE id = ?') {
        const row = byId('policy_statements', params[2])!;
        row.resourceId = params[0];
        row.actions = params[1];
        noteWrite('policy_statements');
        return undefined;
      }
      if ((m = text.match(/^SELECT actions, deleted_at FROM (\w+) WHERE id = \?$/))) {
        const row = byId(m[1], params[0]);
        return row ? [{ actions: row.actions, deleted_at: row.deleted_at ?? null }] : [];
      }
      if (text === 'SELECT actions FROM policy_statements WHERE id = ?') return [{ actions: byId('policy_statements', params[0])?.actions }];
      if (text === 'SELECT deleted_at FROM policy_statements WHERE id = ?') return [{ deleted_at: byId('policy_statements', params[0])?.deleted_at ?? null }];
      if (text === 'SELECT resourceId, actions FROM policy_statements WHERE id = ?') {
        const row = byId('policy_statements', params[0])!;
        return [{ resourceId: row.resourceId, actions: row.actions }];
      }
      if ((m = text.match(/^UPDATE (actions|screens|sub_modules) SET isActive = ([01]) WHERE code IN \([?, ]+\) AND isActive = ([01])$/))) {
        for (const row of rowsOf(m[1])) {
          if (params.includes(row.code) && row.isActive === Number(m[3])) {
            row.isActive = Number(m[2]);
            noteWrite(m[1]);
          }
        }
        return undefined;
      }
      if ((m = text.match(/^SELECT COUNT\(\*\) AS n FROM (\w+) s INNER JOIN resources r ON r\.id = s\.resourceId WHERE s\.deleted_at IS NULL AND r\.code IN \([?, ]+\)$/))) {
        const n = live(m[1]).filter((row) => params.includes(rowsOf('resources').find((resource) => resource.id === row.resourceId)?.code)).length;
        return [{ n: String(n) }];
      }
      if (text.match(/^UPDATE resources SET deleted_at = NOW\(6\) WHERE code IN \([?, ]+\) AND deleted_at IS NULL$/)) {
        for (const row of live('resources')) {
          if (params.includes(row.code)) {
            row.deleted_at = new Date('2026-11-25T00:00:00Z');
            noteWrite('resources');
          }
        }
        return undefined;
      }
      if (text.match(/^UPDATE resources SET deleted_at = NULL WHERE code IN \([?, ]+\) AND deleted_at IS NOT NULL$/)) {
        for (const row of rowsOf('resources')) {
          if (params.includes(row.code) && row.deleted_at) {
            row.deleted_at = null;
            noteWrite('resources');
          }
        }
        return undefined;
      }
      throw new Error(`The migration issued a statement this test does not expect: ${text}`);
    },
  };
  return { runner: runner as unknown as QueryRunner, issued, state, touched };
}

const ROLE_RES = 10;
const POLICY_RES = 11;
const PLATFORM_ROLE_RES = 20;
const PLATFORM_POLICY_RES = 21;
const AUDIT_RES = 22;
const USER_RES = 12;

const SYSTEM_ADMIN_POLICY = 1;
const SUPER_ADMIN_POLICY = 2;
const CUSTOM_SYSTEM_POLICY = 3; // a System policy an administrator created (registered in rbac_scopes)
const BUSINESS_POLICY = 4;

const ROLE_CODES = ['PLATFORM_ROLE_VIEW', 'PLATFORM_ROLE_CREATE', 'PLATFORM_ROLE_EDIT', 'PLATFORM_ROLE_DELETE'];
const POLICY_CODES = ['PLATFORM_POLICY_VIEW', 'PLATFORM_POLICY_CREATE', 'PLATFORM_POLICY_EDIT', 'PLATFORM_POLICY_DELETE'];

function establishedDatabase(options: { withScopeTable?: boolean } = { withScopeTable: true }): Record<string, Row[]> {
  const tables: Record<string, Row[]> = {
    policies: [
      { id: SYSTEM_ADMIN_POLICY, name: 'SYSTEM_ADMIN Policy', is_system: 1, deleted_at: null },
      { id: SUPER_ADMIN_POLICY, name: 'SUPER_ADMIN Policy', is_system: 1, deleted_at: null },
      { id: CUSTOM_SYSTEM_POLICY, name: 'Role readers', is_system: 0, deleted_at: null },
      { id: BUSINESS_POLICY, name: 'Billing readers', is_system: 0, deleted_at: null },
    ],
    resources: [
      { id: ROLE_RES, code: 'ROLE', deleted_at: null },
      { id: POLICY_RES, code: 'POLICY', deleted_at: null },
      { id: USER_RES, code: 'USER', deleted_at: null },
      { id: PLATFORM_ROLE_RES, code: 'PLATFORM_ROLE', deleted_at: null },
      { id: PLATFORM_POLICY_RES, code: 'PLATFORM_POLICY', deleted_at: null },
      { id: AUDIT_RES, code: 'PLATFORM_AUDIT', deleted_at: null },
    ],
    policy_statements: [
      // SYSTEM_ADMIN's system policy (it re-syncs from the catalogue anyway; the migration produces the same result)
      { id: 100, policyId: SYSTEM_ADMIN_POLICY, resourceId: PLATFORM_ROLE_RES, actions: [...ROLE_CODES], deleted_at: null },
      { id: 101, policyId: SYSTEM_ADMIN_POLICY, resourceId: PLATFORM_POLICY_RES, actions: [...POLICY_CODES], deleted_at: null },
      { id: 102, policyId: SYSTEM_ADMIN_POLICY, resourceId: AUDIT_RES, actions: ['PLATFORM_AUDIT_VIEW'], deleted_at: null },
      // SUPER_ADMIN's policy holds BOTH families: the retired statement is merged into the shared one
      { id: 110, policyId: SUPER_ADMIN_POLICY, resourceId: ROLE_RES, actions: ['VIEW_ROLE', 'CREATE_ROLE', 'EDIT_ROLE', 'DELETE_ROLE'], deleted_at: null },
      { id: 111, policyId: SUPER_ADMIN_POLICY, resourceId: PLATFORM_ROLE_RES, actions: [...ROLE_CODES], deleted_at: null },
      { id: 112, policyId: SUPER_ADMIN_POLICY, resourceId: PLATFORM_POLICY_RES, actions: [...POLICY_CODES], deleted_at: null },
      // a custom System policy: only role viewing / editing
      { id: 120, policyId: CUSTOM_SYSTEM_POLICY, resourceId: PLATFORM_ROLE_RES, actions: ['PLATFORM_ROLE_VIEW', 'PLATFORM_ROLE_EDIT'], deleted_at: null },
      // a BUSINESS policy that (impossibly through the API, but possible in old data) lists a retired code beside a real one: the retired code was inert
      { id: 130, policyId: BUSINESS_POLICY, resourceId: PLATFORM_ROLE_RES, actions: ['PLATFORM_ROLE_VIEW'], deleted_at: null },
      { id: 131, policyId: BUSINESS_POLICY, resourceId: USER_RES, actions: ['VIEW_USER', 'PLATFORM_ROLE_EDIT'], deleted_at: null },
      // an already soft-deleted statement is never read
      { id: 140, policyId: BUSINESS_POLICY, resourceId: PLATFORM_ROLE_RES, actions: ['PLATFORM_ROLE_DELETE'], deleted_at: new Date('2026-11-01T00:00:00Z') },
    ],
    role_inline_policy_statements: [{ id: 200, resourceId: PLATFORM_ROLE_RES, actions: '["PLATFORM_ROLE_EDIT"]', deleted_at: null }], // JSON text, as some drivers return
    user_inline_policy_statements: [{ id: 300, resourceId: USER_RES, actions: ['VIEW_USER', 'PLATFORM_POLICY_VIEW'], deleted_at: null }],
    actions: [...ROLE_CODES, ...POLICY_CODES, 'VIEW_ROLE', 'VIEW_POLICY'].map((code) => ({ code, isActive: 1 })),
    screens: [...RETIRED_SCREEN_CODES, 'ROLE', 'POLICY'].map((code) => ({ code, isActive: 1 })),
    sub_modules: [...RETIRED_SUB_MODULE_CODES, 'ROLE_MANAGEMENT', 'POLICY_MANAGEMENT'].map((code) => ({ code, isActive: 1 })),
  };
  if (options.withScopeTable !== false) tables.rbac_scopes = [{ entity_kind: 'POLICY', entity_id: CUSTOM_SYSTEM_POLICY, scope: 'SYSTEM' }];
  return tables;
}

const statement = (tables: Record<string, Row[]>, id: number): Row => tables.policy_statements.find((row) => row.id === id)!;
const actionsOf = (row: Row): string[] => (typeof row.actions === 'string' ? JSON.parse(row.actions) : row.actions);
const liveRetiredCodes = (tables: Record<string, Row[]>): string[] =>
  ['policy_statements', 'role_inline_policy_statements', 'user_inline_policy_statements']
    .flatMap((table) => tables[table].filter((row) => !row.deleted_at).flatMap(actionsOf))
    .filter((code) => code in RETIRED_PLATFORM_ROLE_POLICY_CODES);

describe('RetirePlatformRolePolicyPermissions1799300000000', () => {
  const migration = new RetirePlatformRolePolicyPermissions1799300000000();

  it('maps every retired twin onto the shared code of the same action, and each shared code is a real catalogue code of the shared resource', () => {
    expect(RETIRED_PLATFORM_ROLE_POLICY_CODES).toEqual({
      PLATFORM_ROLE_VIEW: 'VIEW_ROLE',
      PLATFORM_ROLE_CREATE: 'CREATE_ROLE',
      PLATFORM_ROLE_EDIT: 'EDIT_ROLE',
      PLATFORM_ROLE_DELETE: 'DELETE_ROLE',
      PLATFORM_POLICY_VIEW: 'VIEW_POLICY',
      PLATFORM_POLICY_CREATE: 'CREATE_POLICY',
      PLATFORM_POLICY_EDIT: 'EDIT_POLICY',
      PLATFORM_POLICY_DELETE: 'DELETE_POLICY',
    });
    const sharedCodes = (resource: string) => RESOURCES.find((candidate) => candidate.code === resource)!.actionCodes;
    for (const [retired, shared] of Object.entries(RETIRED_PLATFORM_ROLE_POLICY_CODES)) {
      expect(Object.values(ACTION_CODES) as string[]).toContain(shared);
      expect(Object.values(ACTION_CODES) as string[]).not.toContain(retired);
      expect(sharedCodes(retired.startsWith('PLATFORM_ROLE') ? 'ROLE' : 'POLICY')).toContain(shared);
    }
    expect(RETIRED_RESOURCE_TO_SHARED).toEqual({ PLATFORM_ROLE: 'ROLE', PLATFORM_POLICY: 'POLICY' });
    expect(PLATFORM_SYSTEM_POLICY_NAMES).toEqual(['SUPER_ADMIN Policy', 'SYSTEM_ADMIN Policy']);
  });

  it('CARRIES the grants of the System policies over to the shared codes: re-pointed, or merged into the policy\'s own statement for the shared resource', async () => {
    const tables = establishedDatabase();
    const { runner } = fakeDatabase(tables);

    await migration.up(runner);

    // SYSTEM_ADMIN's policy: its two retired statements now sit on ROLE / POLICY with the shared codes (what the start-up sync would build)
    expect(statement(tables, 100)).toMatchObject({ resourceId: ROLE_RES, deleted_at: null });
    expect(actionsOf(statement(tables, 100))).toEqual(['VIEW_ROLE', 'CREATE_ROLE', 'EDIT_ROLE', 'DELETE_ROLE']);
    expect(statement(tables, 101)).toMatchObject({ resourceId: POLICY_RES, deleted_at: null });
    expect(actionsOf(statement(tables, 101))).toEqual(['VIEW_POLICY', 'CREATE_POLICY', 'EDIT_POLICY', 'DELETE_POLICY']);
    expect(actionsOf(statement(tables, 102))).toEqual(['PLATFORM_AUDIT_VIEW']); // a platform resource is never rewritten
    expect(statement(tables, 102).resourceId).toBe(AUDIT_RES);

    // SUPER_ADMIN's policy: the retired ROLE statement is merged into its existing shared one (once each, nothing lost) and soft-deleted; the POLICY one is re-pointed
    expect(actionsOf(statement(tables, 110))).toEqual(['VIEW_ROLE', 'CREATE_ROLE', 'EDIT_ROLE', 'DELETE_ROLE']);
    expect(statement(tables, 111).deleted_at).toBeTruthy();
    expect(statement(tables, 112)).toMatchObject({ resourceId: POLICY_RES, deleted_at: null });
    expect(actionsOf(statement(tables, 112))).toEqual(['VIEW_POLICY', 'CREATE_POLICY', 'EDIT_POLICY', 'DELETE_POLICY']);
  });

  it('carries a custom System policy (registered as PLATFORM in rbac_scopes) over too — a System role keeps exactly the access it had', async () => {
    const tables = establishedDatabase();
    const { runner } = fakeDatabase(tables);

    await migration.up(runner);

    expect(statement(tables, 120)).toMatchObject({ resourceId: ROLE_RES, deleted_at: null });
    expect(actionsOf(statement(tables, 120))).toEqual(['VIEW_ROLE', 'EDIT_ROLE']);
  });

  it('only REMOVES a retired code from a BUSINESS policy and from every inline policy — it was inert, and translating it would hand a business role a permission it never held', async () => {
    const tables = establishedDatabase();
    const { runner } = fakeDatabase(tables);

    await migration.up(runner);

    // business policy: the retired-only statement is emptied and soft-deleted; the real code beside the retired one stays, and NOTHING shared is added
    expect(actionsOf(statement(tables, 130))).toEqual([]);
    expect(statement(tables, 130).deleted_at).toBeTruthy();
    expect(actionsOf(statement(tables, 131))).toEqual(['VIEW_USER']);
    expect(statement(tables, 131).deleted_at).toBeNull();
    expect(tables.policy_statements.filter((row) => row.policyId === BUSINESS_POLICY && !row.deleted_at).flatMap(actionsOf)).toEqual(['VIEW_USER']);

    // inline policies (JSON text or array alike)
    expect(JSON.parse(tables.role_inline_policy_statements[0].actions)).toEqual([]);
    expect(tables.role_inline_policy_statements[0].deleted_at).toBeTruthy();
    expect(tables.user_inline_policy_statements[0].actions).toBe('["VIEW_USER"]');
    expect(tables.user_inline_policy_statements[0].deleted_at).toBeNull();
  });

  it('leaves nothing live that lists a retired code, in any of the three statement tables', async () => {
    const tables = establishedDatabase();
    const { runner } = fakeDatabase(tables);

    await migration.up(runner);

    expect(liveRetiredCodes(tables)).toEqual([]);
  });

  it('retires the catalogue: the eight actions, the two screens and the two sub-modules go inactive, the two resources are SOFT-deleted — the shared ones are untouched', async () => {
    const tables = establishedDatabase();
    const { runner } = fakeDatabase(tables);

    await migration.up(runner);

    for (const row of tables.actions) expect({ [row.code]: row.isActive }).toEqual({ [row.code]: row.code in RETIRED_PLATFORM_ROLE_POLICY_CODES ? 0 : 1 });
    for (const row of tables.screens) expect({ [row.code]: row.isActive }).toEqual({ [row.code]: RETIRED_SCREEN_CODES.includes(row.code) ? 0 : 1 });
    for (const row of tables.sub_modules) expect({ [row.code]: row.isActive }).toEqual({ [row.code]: RETIRED_SUB_MODULE_CODES.includes(row.code) ? 0 : 1 });
    for (const row of tables.resources) expect({ [row.code]: Boolean(row.deleted_at) }).toEqual({ [row.code]: row.code in RETIRED_RESOURCE_TO_SHARED });
  });

  it('is NON-destructive by construction: only reads and UPDATEs — never a DELETE, DROP, TRUNCATE, ALTER or INSERT — and it never touches roles, users, role-policy links, the scope registry, the legacy tree or the audit log', async () => {
    const tables = establishedDatabase();
    const { runner, issued, touched } = fakeDatabase(tables);

    await migration.up(runner);

    expect(issued.every((sql) => /^(SELECT|UPDATE) /.test(sql))).toBe(true);
    expect(issued.some((sql) => /\b(DELETE|DROP|TRUNCATE|ALTER|INSERT)\b/i.test(sql))).toBe(false);
    expect(issued.some((sql) => /\b(role_permissions|role_policies|user_roles|users|audit_logs|rbac_scopes)\b/i.test(sql.replace(/FROM rbac_scopes WHERE entity_kind = 'POLICY' AND scope IN \('SYSTEM', 'PLATFORM'\)/, '')))).toBe(false);
    expect([...touched].sort()).toEqual(['actions', 'policy_statements', 'resources', 'role_inline_policy_statements', 'screens', 'sub_modules', 'user_inline_policy_statements']);
  });

  it('is idempotent: a second run changes nothing', async () => {
    const tables = establishedDatabase();
    const { runner, state } = fakeDatabase(tables);

    await migration.up(runner);
    const changedByFirstRun = state.rowsChanged;
    expect(changedByFirstRun).toBeGreaterThan(0);
    const snapshot = JSON.stringify(tables);

    await migration.up(runner);

    expect(state.rowsChanged).toBe(changedByFirstRun);
    expect(JSON.stringify(tables)).toBe(snapshot);
  });

  it('treats a registry row that still holds the LEGACY value PLATFORM as a System policy (it means SYSTEM), and a BUSINESS registry row as a business one', async () => {
    const tables = establishedDatabase();
    tables.policies.push({ id: 6, name: 'Legacy readers', is_system: 0, deleted_at: null }, { id: 7, name: 'Registered business', is_system: 0, deleted_at: null });
    tables.rbac_scopes.push({ entity_kind: 'POLICY', entity_id: 6, scope: 'PLATFORM' }, { entity_kind: 'POLICY', entity_id: 7, scope: 'BUSINESS' });
    tables.policy_statements.push(
      { id: 170, policyId: 6, resourceId: PLATFORM_ROLE_RES, actions: ['PLATFORM_ROLE_VIEW'], deleted_at: null },
      { id: 171, policyId: 7, resourceId: PLATFORM_ROLE_RES, actions: ['PLATFORM_ROLE_VIEW'], deleted_at: null },
    );
    const { runner } = fakeDatabase(tables);

    await migration.up(runner);

    expect(statement(tables, 170)).toMatchObject({ resourceId: ROLE_RES, deleted_at: null }); // legacy System row: the grant is carried over
    expect(actionsOf(statement(tables, 170))).toEqual(['VIEW_ROLE']);
    expect(actionsOf(statement(tables, 171))).toEqual([]); // BUSINESS row: the code was inert — only removed, never translated
    expect(statement(tables, 171).deleted_at).toBeTruthy();
  });

  it('works on a database the scope migration has not reached (no rbac_scopes table): the two system policies are recognised by their exact names and a custom policy is then a business one — stripped, never translated', async () => {
    const tables = establishedDatabase({ withScopeTable: false });
    const { runner } = fakeDatabase(tables);

    await migration.up(runner);

    expect(statement(tables, 100)).toMatchObject({ resourceId: ROLE_RES });
    expect(actionsOf(statement(tables, 100))).toEqual(['VIEW_ROLE', 'CREATE_ROLE', 'EDIT_ROLE', 'DELETE_ROLE']);
    expect(actionsOf(statement(tables, 120))).toEqual([]); // no registry says it is a System policy
    expect(liveRetiredCodes(tables)).toEqual([]);
  });

  it('matches the system policies on the EXACT name: a look-alike "super_admin policy" is not one of them, so its retired codes are only removed', async () => {
    const tables = establishedDatabase();
    tables.policies.push({ id: 9, name: 'super_admin policy', is_system: 1, deleted_at: null });
    tables.policy_statements.push({ id: 150, policyId: 9, resourceId: PLATFORM_ROLE_RES, actions: ['PLATFORM_ROLE_VIEW'], deleted_at: null });
    const { runner } = fakeDatabase(tables);

    await migration.up(runner);

    expect(actionsOf(statement(tables, 150))).toEqual([]);
    expect(statement(tables, 150).deleted_at).toBeTruthy();
    expect(tables.policy_statements.some((row) => row.policyId === 9 && row.resourceId === ROLE_RES)).toBe(false);
  });

  it('soft-deletes an EMPTY statement left on a retired resource, so the resource can retire cleanly', async () => {
    const tables = establishedDatabase();
    tables.policy_statements.push({ id: 160, policyId: SYSTEM_ADMIN_POLICY, resourceId: PLATFORM_POLICY_RES, actions: [], deleted_at: null });
    const { runner } = fakeDatabase(tables);

    await migration.up(runner);

    expect(statement(tables, 160).deleted_at).toBeTruthy();
    expect(tables.resources.find((row) => row.code === 'PLATFORM_POLICY')!.deleted_at).toBeTruthy();
  });

  it('aborts, changing nothing it cannot carry over, when the shared resource it must move a grant to is missing', async () => {
    const tables = establishedDatabase();
    tables.resources = tables.resources.filter((row) => row.code !== 'ROLE');
    const { runner } = fakeDatabase(tables);

    await expect(migration.up(runner)).rejects.toThrow(/The shared resource ROLE is missing/);
    expect(tables.resources.find((row) => row.code === 'PLATFORM_ROLE')!.deleted_at).toBeNull(); // the retired resource was not touched
  });

  it('aborts (rolling the migration back) when what it re-reads is not what it wrote', async () => {
    const { runner } = fakeDatabase(establishedDatabase(), { ignoreActionWrites: true });

    await expect(migration.up(runner)).rejects.toThrow(/Equivalence check FAILED/);
  });

  it('does nothing on a database that has none of the tables yet (a fresh install before the schema exists)', async () => {
    const { runner, issued } = fakeDatabase({});

    await migration.up(runner);
    await migration.down(runner);

    expect(issued).toEqual([]);
  });

  it('down() re-activates the catalogue rows and un-deletes the two resources — and restores NO statement', async () => {
    const tables = establishedDatabase();
    const { runner } = fakeDatabase(tables);
    await migration.up(runner);
    const statementsAfterUp = JSON.stringify(tables.policy_statements);

    await migration.down(runner);

    expect(tables.actions.every((row) => row.isActive === 1)).toBe(true);
    expect(tables.screens.every((row) => row.isActive === 1)).toBe(true);
    expect(tables.sub_modules.every((row) => row.isActive === 1)).toBe(true);
    expect(tables.resources.every((row) => !row.deleted_at)).toBe(true);
    expect(JSON.stringify(tables.policy_statements)).toBe(statementsAfterUp);
  });
});
