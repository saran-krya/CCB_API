import { readdirSync, readFileSync } from 'fs';
import { join, sep } from 'path';
import { QueryRunner } from 'typeorm';
import { ACTIONS, SUB_MODULES } from '../../bootstrap/seed-data';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { NAV_ONLY_ACTION_CODES, RESOURCES } from './resource-catalog';
import {
  RETIRED_UNENFORCED_ACTION_CODES,
  RetirePermissionCodesWithoutEnforcement1799010000000,
  SUB_MODULE_NAME_TYPO,
} from '../../migrations/1799010000000-RetirePermissionCodesWithoutEnforcement';

// Policies & Resources audit (2026-11-23): nine Community / Property / Unit codes were grantable "Write" access that no code path checks.
// These tests keep them retired, pin the (documented) set of catalogue codes that are still not enforced anywhere so a new one cannot be
// added silently, and exercise the non-destructive migration against a small in-memory stand-in for the database.

const SRC_ROOT = join(__dirname, '..', '..');

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('Unenforced permission codes — retired, and the remaining ones are a pinned, documented set', () => {
  it('the nine retired codes are in no seed, no resource and no ACTION_CODES (a fresh install never creates them)', () => {
    const catalogueCodes = new Set(RESOURCES.flatMap((r) => r.actionCodes));
    const knownCodes = new Set(Object.values(ACTION_CODES));
    for (const code of RETIRED_UNENFORCED_ACTION_CODES) {
      expect(ACTIONS.some((a) => a.code === code)).toBe(false);
      expect(catalogueCodes.has(code)).toBe(false);
      expect(knownCodes.has(code)).toBe(false);
    }
  });

  it('what Community / Property / Unit still offer is exactly view plus the closed create / import codes (and, for Unit, the two occupancy confirmations)', () => {
    const offered = (resource: string) => RESOURCES.find((r) => r.code === resource)!.actionCodes.slice().sort();
    expect(offered('COMMUNITY')).toEqual([ACTION_CODES.CREATE_COMMUNITY, ACTION_CODES.IMPORT_COMMUNITY, ACTION_CODES.VIEW_COMMUNITY].sort());
    expect(offered('PROPERTY')).toEqual([ACTION_CODES.CREATE_PROPERTY, ACTION_CODES.IMPORT_PROPERTY, ACTION_CODES.VIEW_PROPERTY].sort());
    // UNIT_MOVE_IN / UNIT_MOVE_OUT are the ONLY way a unit's occupancy changes (an authorized, confirmed move-in / move-out — modules/unit/unit-occupancy.service.ts); the sync, a registration or a mapping never moves it.
    expect(offered('UNIT')).toEqual(
      [ACTION_CODES.CREATE_UNIT, ACTION_CODES.IMPORT_UNIT, ACTION_CODES.VIEW_UNIT, ACTION_CODES.UNIT_MOVE_IN, ACTION_CODES.UNIT_MOVE_OUT].sort(),
    );
  });

  it('the reserved-for-a-planned-feature codes documented in docs/SECURITY_HARDENING.md section 6 are deliberately still catalogued', () => {
    const catalogueCodes = new Set(RESOURCES.flatMap((r) => r.actionCodes));
    for (const code of ['BILL_RUN_HISTORICAL_SUBMIT', 'BILL_RUN_HISTORICAL_APPROVE', 'METER_INVENTORY_DELETE', 'VIEW_SERVICE_REQUESTS_TICKETS']) {
      expect(catalogueCodes.has(code)).toBe(true);
    }
  });

  it('every catalogue code is referenced by runtime code — except this pinned, documented list (add to it only with a documented reason)', () => {
    const skip = (file: string) =>
      file.endsWith('.spec.ts') ||
      file.includes(`${sep}migrations${sep}`) ||
      /bootstrap[\\/]seed-data|resource-catalog\.ts|action-codes\.constants|action-presentation|administration-permissions/.test(file);
    const referenced = new Set<string>();
    for (const file of sourceFiles(SRC_ROOT)) {
      if (skip(file)) continue;
      for (const m of readFileSync(file, 'utf8').matchAll(/ACTION_CODES\.([A-Z_0-9]+)/g)) referenced.add(m[1]);
    }
    const unreferenced = RESOURCES.flatMap((r) => r.actionCodes)
      .filter((code) => !referenced.has(code) && !NAV_ONLY_ACTION_CODES.has(code))
      .sort();
    expect(unreferenced).toEqual(
      [
        'VIEW_ATTRIBUTE', // UI gating only — attribute reads are @Authenticated (SECURITY_HARDENING section 6)
        'BILL_RUN_HISTORICAL_SUBMIT', // reserved, no route yet (SECURITY_HARDENING section 6)
        'VIEW_SERVICE_REQUESTS_TICKETS', // reserved, no consumer yet (SECURITY_HARDENING section 6)
        'METER_INVENTORY_DELETE', // reserved, no route yet (SECURITY_HARDENING section 6)
        'SETTINGS_PROFILE_VIEW', // Account page visibility — business decision pending (docs/POLICIES_RESOURCES_AUDIT.md)
        'SETTINGS_APPEARANCE_VIEW', // same
        'SETTINGS_PASSWORD_VIEW', // same
      ].sort(),
    );
  });

  it('the System Admin sub-module is spelled "User Management" in the seed', () => {
    const row = SUB_MODULES.find((s) => s.code === SUB_MODULE_NAME_TYPO.code)!;
    expect(row.name).toBe(SUB_MODULE_NAME_TYPO.to);
  });
});

// ── The retirement migration, against a small in-memory stand-in for the database ─────────────────────────────────────

type Row = Record<string, any>;

function fakeDatabase(tables: Record<string, Row[]>, options: { ignoreActionWrites?: boolean } = {}) {
  const issued: string[] = [];
  const state = { rowsChanged: 0 };
  const runner = {
    hasTable: async (table: string) => table in tables,
    query: async (sql: string, params: any[] = []): Promise<any> => {
      const text = sql.replace(/\s+/g, ' ').trim();
      issued.push(text);
      let m: RegExpMatchArray | null;

      if ((m = text.match(/^UPDATE actions SET isActive = ([01]) WHERE code IN \([?, ]+\) AND isActive = ([01])$/))) {
        for (const row of tables.actions) {
          if (params.includes(row.code) && row.isActive === Number(m[2])) {
            row.isActive = Number(m[1]);
            state.rowsChanged++;
          }
        }
        return undefined;
      }
      if ((m = text.match(/^SELECT id, actions, deleted_at FROM `(\w+)`$/))) {
        return tables[m[1]].map((r) => ({ id: r.id, actions: r.actions, deleted_at: r.deleted_at ?? null }));
      }
      if ((m = text.match(/^UPDATE `(\w+)` SET actions = \? WHERE id = \?$/))) {
        if (options.ignoreActionWrites) return undefined;
        const row = tables[m[1]].find((r) => r.id === params[1])!;
        row.actions = params[0]; // a JSON string, exactly as the migration writes it
        state.rowsChanged++;
        return undefined;
      }
      if ((m = text.match(/^UPDATE `(\w+)` SET deleted_at = NOW\(6\) WHERE id = \? AND deleted_at IS NULL$/))) {
        const row = tables[m[1]].find((r) => r.id === params[0])!;
        if (!row.deleted_at) {
          row.deleted_at = new Date('2026-11-23T00:00:00Z');
          state.rowsChanged++;
        }
        return undefined;
      }
      if ((m = text.match(/^SELECT actions, deleted_at FROM `(\w+)` WHERE id = \?$/))) {
        const row = tables[m[1]].find((r) => r.id === params[0]);
        return row ? [{ actions: row.actions, deleted_at: row.deleted_at ?? null }] : [];
      }
      if (text.startsWith('UPDATE policy_statements ps INNER JOIN policies p ON p.id = ps.policyId SET ps.deleted_at = NOW(6)')) {
        for (const row of tables.policy_statements) {
          const policy = tables.policies.find((p) => p.id === row.policyId);
          if (!row.deleted_at && policy?.deleted_at) {
            row.deleted_at = new Date('2026-11-23T00:00:00Z');
            state.rowsChanged++;
          }
        }
        return undefined;
      }
      if (text.startsWith('SELECT COUNT(*) AS n FROM policy_statements ps INNER JOIN policies p ON p.id = ps.policyId')) {
        const n = tables.policy_statements.filter((r) => !r.deleted_at && tables.policies.find((p) => p.id === r.policyId)?.deleted_at).length;
        return [{ n: String(n) }];
      }
      if (text === 'SELECT id FROM sub_modules WHERE name = ? AND code <> ?') {
        return tables.sub_modules.filter((r) => r.name === params[0] && r.code !== params[1]).map((r) => ({ id: r.id }));
      }
      if (text === 'UPDATE sub_modules SET name = ? WHERE code = ? AND name = ?') {
        for (const row of tables.sub_modules) {
          if (row.code === params[1] && row.name === params[2]) {
            row.name = params[0];
            state.rowsChanged++;
          }
        }
        return undefined;
      }
      throw new Error(`The retirement migration issued a statement this test does not expect: ${text}`);
    },
  };
  return { runner: runner as unknown as QueryRunner, issued, state };
}

function establishedDatabase(): Record<string, Row[]> {
  return {
    actions: [
      ...RETIRED_UNENFORCED_ACTION_CODES.map((code) => ({ code, isActive: 1 })),
      { code: 'VIEW_COMMUNITY', isActive: 1 },
      { code: 'CREATE_COMMUNITY', isActive: 1 },
      { code: 'METER_INVENTORY_DELETE', isActive: 1 },
    ],
    policies: [
      { id: 1, deleted_at: null },
      { id: 2, deleted_at: new Date('2026-11-01T00:00:00Z') }, // soft-deleted
    ],
    policy_statements: [
      { id: 66, policyId: 1, actions: ['VIEW_COMMUNITY', 'CREATE_COMMUNITY', 'EDIT_COMMUNITY', 'DELETE_COMMUNITY', 'COMMUNITY_STATUS'], deleted_at: null }, // mixed
      { id: 67, policyId: 1, actions: ['EDIT_UNIT', 'DELETE_UNIT', 'UNIT_OCCUPANCY'], deleted_at: null }, // emptied -> soft-deleted
      { id: 77, policyId: 1, actions: ['METER_INVENTORY_DELETE', 'VIEW_COMMUNITY'], deleted_at: null }, // reserved code: untouched
      { id: 103, policyId: 2, actions: ['REPAIR_NEEDED_ORIGINAL_VALUE_LOST'], deleted_at: null }, // orphan under a deleted policy
    ],
    role_inline_policy_statements: [{ id: 10, actions: '["EDIT_PROPERTY","VIEW_COMMUNITY"]', deleted_at: null }], // JSON text, as some drivers return
    user_inline_policy_statements: [{ id: 11, actions: ['PROPERTY_STATUS'], deleted_at: null }],
    sub_modules: [
      { id: 1, code: 'USER_MANAGEMENT', name: 'User Mangement' },
      { id: 2, code: 'ROLE_MANAGEMENT', name: 'Role Management' },
    ],
  };
}

describe('RetirePermissionCodesWithoutEnforcement1799010000000', () => {
  const migration = new RetirePermissionCodesWithoutEnforcement1799010000000();

  it('retires the nine action rows, strips the codes, soft-deletes what is left empty and the orphan, fixes the typo — deleting nothing', async () => {
    const tables = establishedDatabase();
    const { runner, issued } = fakeDatabase(tables);

    await migration.up(runner);

    expect(tables.actions.filter((r) => RETIRED_UNENFORCED_ACTION_CODES.includes(r.code)).every((r) => r.isActive === 0)).toBe(true);
    for (const code of ['VIEW_COMMUNITY', 'CREATE_COMMUNITY', 'METER_INVENTORY_DELETE']) expect(tables.actions.find((r) => r.code === code)!.isActive).toBe(1);

    const [mixed, emptied, reserved, orphan] = tables.policy_statements;
    expect(JSON.parse(mixed.actions as unknown as string)).toEqual(['VIEW_COMMUNITY', 'CREATE_COMMUNITY']); // order and every other code preserved
    expect(mixed.deleted_at).toBeNull();
    expect(emptied.actions).toBe('[]');
    expect(emptied.deleted_at).toBeTruthy();
    expect(reserved.actions).toEqual(['METER_INVENTORY_DELETE', 'VIEW_COMMUNITY']); // never rewritten
    expect(reserved.deleted_at).toBeNull();
    expect(orphan.deleted_at).toBeTruthy(); // its policy is soft-deleted
    expect(orphan.actions).toEqual(['REPAIR_NEEDED_ORIGINAL_VALUE_LOST']); // the content itself is not rewritten

    expect(JSON.parse(tables.role_inline_policy_statements[0].actions as unknown as string)).toEqual(['VIEW_COMMUNITY']);
    expect(tables.role_inline_policy_statements[0].deleted_at).toBeNull();
    expect(tables.user_inline_policy_statements[0].actions).toBe('[]');
    expect(tables.user_inline_policy_statements[0].deleted_at).toBeTruthy();

    expect(tables.sub_modules.find((r) => r.code === 'USER_MANAGEMENT')!.name).toBe('User Management');
    expect(tables.sub_modules.find((r) => r.code === 'ROLE_MANAGEMENT')!.name).toBe('Role Management');

    // Non-destructive by construction: only reads and UPDATEs — never DELETE / DROP / TRUNCATE / ALTER / INSERT.
    expect(issued.every((sql) => /^(SELECT|UPDATE) /.test(sql))).toBe(true);
    expect(issued.some((sql) => /\b(DELETE|DROP|TRUNCATE|ALTER|INSERT)\b/i.test(sql))).toBe(false);
    expect(issued.some((sql) => /\b(role_permissions|role_policies|roles|users|audit_logs)\b/i.test(sql))).toBe(false);
  });

  it('is idempotent: a second run changes nothing', async () => {
    const tables = establishedDatabase();
    const { runner, state } = fakeDatabase(tables);

    await migration.up(runner);
    const changedByFirstRun = state.rowsChanged;
    expect(changedByFirstRun).toBeGreaterThan(0);

    await migration.up(runner);
    expect(state.rowsChanged).toBe(changedByFirstRun);
  });

  it('leaves the typo alone rather than collide when another sub-module already carries the corrected name', async () => {
    const tables = establishedDatabase();
    tables.sub_modules.push({ id: 3, code: 'SOMETHING_ELSE', name: 'User Management' });
    const { runner } = fakeDatabase(tables);

    await migration.up(runner);

    expect(tables.sub_modules.find((r) => r.code === 'USER_MANAGEMENT')!.name).toBe('User Mangement');
  });

  it('aborts (rolling the migration back) when what it re-reads is not what it wrote', async () => {
    const { runner } = fakeDatabase(establishedDatabase(), { ignoreActionWrites: true });
    await expect(migration.up(runner)).rejects.toThrow(/Equivalence check FAILED/);
  });

  it('does nothing on a database that has none of the tables yet (fresh install before the schema exists)', async () => {
    const { runner, issued } = fakeDatabase({});
    await migration.up(runner);
    await migration.down(runner);
    expect(issued).toEqual([]);
  });

  it('down() re-activates the nine catalogue rows and nothing else', async () => {
    const tables = establishedDatabase();
    const { runner } = fakeDatabase(tables);
    await migration.up(runner);
    const statementsAfterUp = JSON.stringify(tables.policy_statements);

    await migration.down(runner);

    expect(tables.actions.every((r) => r.isActive === 1)).toBe(true);
    expect(JSON.stringify(tables.policy_statements)).toBe(statementsAfterUp); // statements are not reconstructed
  });
});
