import { readdirSync, readFileSync } from 'fs';
import { join, relative, sep } from 'path';
import { QueryRunner } from 'typeorm';
import { ACTIONS, PMODULES, SCREENS } from '../../bootstrap/seed-data';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { RESOURCES } from '../iam/resource-catalog';
import {
  RETIRED_PROVIDER_ACTION_CODES,
  RETIRED_PROVIDER_MODULE_CODES,
  RETIRED_PROVIDER_RESOURCE_CODES,
  RETIRED_PROVIDER_SCREEN_CODES,
  RetireProviderManagement1798700000000,
} from '../../migrations/1798700000000-RetireProviderManagement';

// Provider Management (CSP/BSP provider master, provider assignments, CSP assignment policy) was removed on 2026-11-16.
// These tests keep it removed: nothing may offer it again, and the migration that retires what an established database still
// holds must stay non-destructive, idempotent and self-verifying. Same shape as dead-action-code-retirement.spec.ts.

const SRC_ROOT = join(__dirname, '..', '..');

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('Provider Management retirement — nothing offers it any more', () => {
  it('the seed has no module, screen or action for it (a fresh install never creates them)', () => {
    for (const moduleCode of RETIRED_PROVIDER_MODULE_CODES) {
      expect(PMODULES.some((m) => m.code === moduleCode)).toBe(false);
      expect(SCREENS.some((s) => s.pModuleCode === moduleCode)).toBe(false);
    }
    for (const screenCode of RETIRED_PROVIDER_SCREEN_CODES) {
      expect(SCREENS.some((s) => s.code === screenCode)).toBe(false);
      expect(ACTIONS.some((a) => a.screenCode === screenCode)).toBe(false);
    }
    for (const actionCode of RETIRED_PROVIDER_ACTION_CODES) {
      expect(ACTIONS.some((a) => a.code === actionCode)).toBe(false);
    }
  });

  it('no resource or action code of it remains in the IAM catalogue or ACTION_CODES', () => {
    for (const resourceCode of RETIRED_PROVIDER_RESOURCE_CODES) {
      expect(RESOURCES.some((r) => r.code === resourceCode)).toBe(false);
    }
    const catalogueCodes = new Set(RESOURCES.flatMap((r) => r.actionCodes));
    const knownCodes = new Set(Object.values(ACTION_CODES));
    for (const actionCode of RETIRED_PROVIDER_ACTION_CODES) {
      expect(catalogueCodes.has(actionCode)).toBe(false);
      expect(knownCodes.has(actionCode)).toBe(false);
    }
  });

  it('no controller serves /providers, and nothing outside the module imports it', () => {
    const files = sourceFiles(SRC_ROOT).filter((file) => !file.endsWith('.spec.ts'));
    const servesProviders = files.filter((file) => file.endsWith('.controller.ts') && /@Controller\(\s*['"`]\/?provider/.test(readFileSync(file, 'utf8')));
    expect(servesProviders.map((f) => relative(SRC_ROOT, f))).toEqual([]);

    const providerFolder = `${sep}modules${sep}provider${sep}`;
    const importers = files.filter((file) => {
      if (file.includes(providerFolder)) return false; // the archive module's own folder
      return /from\s+['"][^'"]*\/modules\/provider\/|from\s+['"]\.\.?\/provider\//.test(readFileSync(file, 'utf8'));
    });
    // The only importer is the root module, which registers the archive module so the retained entities stay mapped.
    expect(importers.map((f) => relative(SRC_ROOT, f).split(sep).join('/'))).toEqual(['app.module.ts']);
  });
});

// ── The retirement migration, against a small in-memory stand-in for the database ─────────────────────────────────────────────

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

      if ((m = text.match(/^UPDATE `(\w+)` SET isActive = ([01]) WHERE code IN \([?, ]+\) AND isActive = ([01])$/))) {
        for (const row of tables[m[1]]) {
          if (params.includes(row.code) && row.isActive === Number(m[3])) {
            row.isActive = Number(m[2]);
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
          row.deleted_at = new Date('2026-11-16T00:00:00Z');
          state.rowsChanged++;
        }
        return undefined;
      }
      if ((m = text.match(/^SELECT actions, deleted_at FROM `(\w+)` WHERE id = \?$/))) {
        const row = tables[m[1]].find((r) => r.id === params[0]);
        return row ? [{ actions: row.actions, deleted_at: row.deleted_at ?? null }] : [];
      }
      if (text === 'SELECT id, deleted_at FROM resources WHERE code = ?') {
        return tables.resources.filter((r) => r.code === params[0]).map((r) => ({ id: r.id, deleted_at: r.deleted_at ?? null }));
      }
      if ((m = text.match(/^SELECT COUNT\(\*\) AS n FROM `(\w+)` WHERE resourceId = \? AND deleted_at IS NULL$/))) {
        return [{ n: String(tables[m[1]].filter((r) => r.resourceId === params[0] && !r.deleted_at).length) }];
      }
      if (text === 'UPDATE resources SET deleted_at = NOW(6) WHERE id = ? AND deleted_at IS NULL') {
        const row = tables.resources.find((r) => r.id === params[0])!;
        if (!row.deleted_at) {
          row.deleted_at = new Date('2026-11-16T00:00:00Z');
          state.rowsChanged++;
        }
        return undefined;
      }
      if (/^UPDATE resources SET deleted_at = NULL WHERE code IN \([?, ]+\) AND deleted_at IS NOT NULL$/.test(text)) {
        for (const row of tables.resources) if (params.includes(row.code) && row.deleted_at) row.deleted_at = null;
        return undefined;
      }
      throw new Error(`The retirement migration issued a statement this test does not expect: ${text}`);
    },
  };
  return { runner: runner as unknown as QueryRunner, issued, state };
}

function establishedDatabase(): Record<string, Row[]> {
  return {
    modules: [
      { code: 'PROVIDER_MANAGEMENT', isActive: 1 },
      { code: 'COMMUNITY_MANAGEMENT', isActive: 1 },
    ],
    screens: [
      { code: 'PROVIDER', isActive: 1 },
      { code: 'PROVIDER_ASSIGNMENT', isActive: 1 },
      { code: 'COMMUNITY', isActive: 1 },
    ],
    actions: [
      ...RETIRED_PROVIDER_ACTION_CODES.map((code) => ({ code, isActive: 1 })),
      { code: 'VIEW_COMMUNITY', isActive: 1 },
    ],
    resources: [
      { id: 33, code: 'PROVIDER', deleted_at: null },
      { id: 34, code: 'PROVIDER_ASSIGNMENT', deleted_at: null },
      { id: 5, code: 'COMMUNITY', deleted_at: null },
    ],
    policy_statements: [
      { id: 1, resourceId: 33, actions: RETIRED_PROVIDER_ACTION_CODES.slice(0, 6), deleted_at: null },
      { id: 2, resourceId: 34, actions: RETIRED_PROVIDER_ACTION_CODES.slice(6), deleted_at: null },
      { id: 3, resourceId: 5, actions: ['VIEW_COMMUNITY', 'VIEW_PROVIDER'], deleted_at: null }, // mixed: only the Provider code goes
      { id: 4, resourceId: 5, actions: ['VIEW_COMMUNITY'], deleted_at: null }, // untouched
    ],
    role_inline_policy_statements: [{ id: 10, resourceId: 33, actions: '["EDIT_PROVIDER"]', deleted_at: null }], // JSON text, as some drivers return
    user_inline_policy_statements: [],
  };
}

describe('RetireProviderManagement1798700000000', () => {
  const migration = new RetireProviderManagement1798700000000();

  it('retires the catalogue rows, strips the codes and soft-deletes what is left empty — without deleting anything', async () => {
    const tables = establishedDatabase();
    const { runner, issued } = fakeDatabase(tables);

    await migration.up(runner);

    expect(tables.modules.find((r) => r.code === 'PROVIDER_MANAGEMENT')!.isActive).toBe(0);
    expect(tables.modules.find((r) => r.code === 'COMMUNITY_MANAGEMENT')!.isActive).toBe(1);
    expect(tables.screens.filter((r) => RETIRED_PROVIDER_SCREEN_CODES.includes(r.code)).every((r) => r.isActive === 0)).toBe(true);
    expect(tables.screens.find((r) => r.code === 'COMMUNITY')!.isActive).toBe(1);
    expect(tables.actions.filter((r) => RETIRED_PROVIDER_ACTION_CODES.includes(r.code)).every((r) => r.isActive === 0)).toBe(true);
    expect(tables.actions.find((r) => r.code === 'VIEW_COMMUNITY')!.isActive).toBe(1);

    const [only1, only2, mixed, untouched] = tables.policy_statements;
    expect(only1).toMatchObject({ actions: '[]' });
    expect(only1.deleted_at).toBeTruthy();
    expect(only2).toMatchObject({ actions: '[]' });
    expect(only2.deleted_at).toBeTruthy();
    expect(JSON.parse(mixed.actions as unknown as string)).toEqual(['VIEW_COMMUNITY']);
    expect(mixed.deleted_at).toBeNull();
    expect(untouched.actions).toEqual(['VIEW_COMMUNITY']); // never rewritten (still the original array)
    expect(tables.role_inline_policy_statements[0]).toMatchObject({ actions: '[]' });
    expect(tables.role_inline_policy_statements[0].deleted_at).toBeTruthy();

    expect(tables.resources.find((r) => r.code === 'PROVIDER')!.deleted_at).toBeTruthy();
    expect(tables.resources.find((r) => r.code === 'PROVIDER_ASSIGNMENT')!.deleted_at).toBeTruthy();
    expect(tables.resources.find((r) => r.code === 'COMMUNITY')!.deleted_at).toBeNull();

    // Non-destructive by construction: only reads and UPDATEs, never DELETE / DROP / TRUNCATE / ALTER / INSERT.
    expect(issued.every((sql) => /^(SELECT|UPDATE) /.test(sql))).toBe(true);
    expect(issued.some((sql) => /\b(DELETE|DROP|TRUNCATE|ALTER|INSERT)\b/i.test(sql))).toBe(false);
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

  it('leaves a resource alone while a live statement still points at it', async () => {
    const tables = establishedDatabase();
    tables.policy_statements.push({ id: 5, resourceId: 33, actions: ['SOME_OTHER_CODE'], deleted_at: null });
    const { runner } = fakeDatabase(tables);

    await migration.up(runner);

    expect(tables.resources.find((r) => r.code === 'PROVIDER')!.deleted_at).toBeNull(); // still referenced
    expect(tables.resources.find((r) => r.code === 'PROVIDER_ASSIGNMENT')!.deleted_at).toBeTruthy();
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

  it('down() restores the catalogue flags and un-deletes the resources', async () => {
    const tables = establishedDatabase();
    const { runner } = fakeDatabase(tables);
    await migration.up(runner);

    await migration.down(runner);

    expect(tables.modules.every((r) => r.isActive === 1)).toBe(true);
    expect(tables.screens.every((r) => r.isActive === 1)).toBe(true);
    expect(tables.actions.every((r) => r.isActive === 1)).toBe(true);
    expect(tables.resources.every((r) => r.deleted_at === null)).toBe(true);
  });
});
