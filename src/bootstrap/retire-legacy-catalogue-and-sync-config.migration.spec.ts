import { QueryRunner } from 'typeorm';
import { RetireLegacyCatalogueAndSyncConfig1799900000000 } from '../migrations/1799900000000-RetireLegacyCatalogueAndSyncConfig';

// 1799900000000 is the data half of the legacy-table retirement: it removes `developments` / `phases` from the integration sources that still list them and
// SOFT-deletes the retired RBAC catalogue rows and the legacy grants that point at them. Run against a small in-memory stand-in for the database.

type Row = Record<string, any>;

function fakeDatabase(tables: Record<string, Row[]>) {
  const issued: string[] = [];
  const state = { rowsChanged: 0 };
  const grantColumns = (text: string): string[] => [...text.matchAll(/`(\w+)` IN \(\?\)/g)].map((m) => m[1]);
  const grantRows = (columns: string[], params: any[]): Row[] =>
    tables.role_permissions.filter((row) => columns.some((column, index) => (params[index] as number[]).includes(row[column])));
  const runner = {
    hasTable: async (table: string) => table in tables,
    query: async (sql: string, params: any[] = []): Promise<any> => {
      const text = sql.replace(/\s+/g, ' ').trim();
      issued.push(text);
      let m: RegExpMatchArray | null;

      if (text === 'SELECT id, supported_entities FROM integration_sources WHERE supported_entities IS NOT NULL') {
        return tables.integration_sources.filter((r) => r.supported_entities !== null).map((r) => ({ id: r.id, supported_entities: r.supported_entities }));
      }
      if (text === 'UPDATE integration_sources SET supported_entities = CAST(? AS JSON) WHERE id = ?') {
        tables.integration_sources.find((r) => r.id === params[1])!.supported_entities = JSON.parse(params[0]);
        state.rowsChanged++;
        return undefined;
      }
      if (text === 'SELECT supported_entities FROM integration_sources WHERE id = ?') {
        return tables.integration_sources.filter((r) => r.id === params[0]).map((r) => ({ supported_entities: r.supported_entities }));
      }
      if ((m = text.match(/^SELECT id FROM `(\w+)` WHERE code IN \(\?\)$/))) {
        return tables[m[1]].filter((r) => (params[0] as string[]).includes(r.code)).map((r) => ({ id: r.id }));
      }
      if ((m = text.match(/^SELECT COUNT\(\*\) AS n FROM `(\w+)` WHERE id IN \(\?\) AND isActive = 1 AND deleted_at IS NULL$/))) {
        return [{ n: String(tables[m[1]].filter((r) => (params[0] as number[]).includes(r.id) && r.isActive === 1 && !r.deleted_at).length) }];
      }
      if ((m = text.match(/^SELECT COUNT\(\*\) AS n FROM `(\w+)` WHERE id IN \(\?\) AND deleted_at IS NULL$/))) {
        return [{ n: String(tables[m[1]].filter((r) => (params[0] as number[]).includes(r.id) && !r.deleted_at).length) }];
      }
      if ((m = text.match(/^UPDATE `(\w+)` SET deleted_at = NOW\(6\) WHERE id IN \(\?\) AND deleted_at IS NULL$/))) {
        for (const row of tables[m[1]]) if ((params[0] as number[]).includes(row.id) && !row.deleted_at) { row.deleted_at = new Date('2026-11-29T00:00:00Z'); state.rowsChanged++; }
        return undefined;
      }
      if ((m = text.match(/^UPDATE `(\w+)` SET deleted_at = NULL WHERE id IN \(\?\) AND deleted_at IS NOT NULL$/))) {
        for (const row of tables[m[1]]) if ((params[0] as number[]).includes(row.id) && row.deleted_at) { row.deleted_at = null; state.rowsChanged++; }
        return undefined;
      }
      if ((m = text.match(/^UPDATE role_permissions SET deleted_at = NOW\(6\) WHERE deleted_at IS NULL AND \((.+)\)$/))) {
        for (const row of grantRows(grantColumns(m[1]), params)) if (!row.deleted_at) { row.deleted_at = new Date('2026-11-29T00:00:00Z'); state.rowsChanged++; }
        return undefined;
      }
      if ((m = text.match(/^UPDATE role_permissions SET deleted_at = NULL WHERE deleted_at IS NOT NULL AND \((.+)\)$/))) {
        for (const row of grantRows(grantColumns(m[1]), params)) if (row.deleted_at) { row.deleted_at = null; state.rowsChanged++; }
        return undefined;
      }
      if ((m = text.match(/^SELECT COUNT\(\*\) AS n FROM role_permissions WHERE deleted_at IS NULL AND \((.+)\)$/))) {
        return [{ n: String(grantRows(grantColumns(m[1]), params).filter((row) => !row.deleted_at).length) }];
      }
      throw new Error(`The migration issued a statement this test does not expect: ${text}`);
    },
  };
  return { runner: runner as unknown as QueryRunner, issued, state };
}

function establishedDatabase(): Record<string, Row[]> {
  const retiredAction = (id: number, code: string) => ({ id, code, isActive: 0, deleted_at: null });
  return {
    integration_sources: [
      { id: 1, supported_entities: null }, // manual source: no list
      { id: 2, supported_entities: ['developments', 'communities', 'phases', 'properties', 'units'] },
      { id: 3, supported_entities: ['communities', 'developments', 'phases', 'properties', 'units'] },
      { id: 4, supported_entities: ['communities', 'units', 'properties'] }, // nothing to remove: must stay byte-identical
      { id: 5, supported_entities: ['developments'] }, // would become empty
    ],
    actions: [
      retiredAction(195, 'VIEW_DEVELOPMENT'),
      retiredAction(207, 'VIEW_PROVIDER'),
      retiredAction(217, 'VIEW_COOLING_SERVICE'), // deactivated by 1799600000000 before this one runs
      { id: 1, code: 'VIEW_UNIT', isActive: 1, deleted_at: null },
    ],
    screens: [
      { id: 51, code: 'DEVELOPMENT', isActive: 0, deleted_at: null },
      { id: 53, code: 'PROVIDER', isActive: 0, deleted_at: null },
      { id: 11, code: 'UNIT', isActive: 1, deleted_at: null },
    ],
    sub_modules: [
      { id: 55, code: 'DEVELOPMENT', isActive: 0, deleted_at: null },
      { id: 7, code: 'PROPERTY', isActive: 1, deleted_at: null },
    ],
    modules: [
      { id: 18, code: 'PROVIDER_MANAGEMENT', isActive: 0, deleted_at: null },
      { id: 7, code: 'COMMUNITY_MANAGEMENT', isActive: 1, deleted_at: null },
    ],
    role_permissions: [
      { id: 1, roleId: 2, actionId: 195, screenId: 51, subModuleId: 55, moduleId: 7, deleted_at: null }, // a retired action on a retired screen
      { id: 2, roleId: 2, actionId: 207, screenId: 53, subModuleId: null, moduleId: 18, deleted_at: null },
      { id: 3, roleId: 2, actionId: 217, screenId: 11, subModuleId: null, moduleId: 7, deleted_at: null }, // the cooling grant
      { id: 4, roleId: 2, actionId: null, screenId: null, subModuleId: null, moduleId: 18, deleted_at: null }, // module-level grant of the retired module
      { id: 5, roleId: 2, actionId: 1, screenId: 11, subModuleId: 7, moduleId: 7, deleted_at: null }, // a live grant: untouched
    ],
  };
}

describe('RetireLegacyCatalogueAndSyncConfig1799900000000', () => {
  const migration = new RetireLegacyCatalogueAndSyncConfig1799900000000();

  it('removes developments / phases from the sources that list them — the other values and their order stay, other sources are untouched', async () => {
    const tables = establishedDatabase();
    const { runner } = fakeDatabase(tables);

    await migration.up(runner);

    const byId = (id: number) => tables.integration_sources.find((r) => r.id === id)!.supported_entities;
    expect(byId(1)).toBeNull();
    expect(byId(2)).toEqual(['communities', 'properties', 'units']);
    expect(byId(3)).toEqual(['communities', 'properties', 'units']);
    expect(byId(4)).toEqual(['communities', 'units', 'properties']); // never rewritten: the original order, not even re-sorted
    expect(byId(5)).toEqual([]);
  });

  it('soft-deletes exactly the retired catalogue rows and the grants that point at them — nothing live is touched, nothing is deleted', async () => {
    const tables = establishedDatabase();
    const { runner, issued } = fakeDatabase(tables);

    await migration.up(runner);

    const deleted = (table: string) => tables[table].filter((r) => r.deleted_at).map((r) => r.id).sort((a, b) => a - b);
    expect(deleted('actions')).toEqual([195, 207, 217]);
    expect(deleted('screens')).toEqual([51, 53]);
    expect(deleted('sub_modules')).toEqual([55]);
    expect(deleted('modules')).toEqual([18]);
    expect(deleted('role_permissions')).toEqual([1, 2, 3, 4]);
    expect(tables.role_permissions.find((r) => r.id === 5)!.deleted_at).toBeNull();

    // Never a hard delete: only reads and UPDATEs.
    expect(issued.every((sql) => /^(SELECT|UPDATE) /.test(sql))).toBe(true);
    expect(issued.some((sql) => /\b(DELETE|DROP|TRUNCATE|ALTER|INSERT)\b/i.test(sql))).toBe(false);
  });

  it('refuses while a retired catalogue row is still ACTIVE (the cooling migration has not run) and soft-deletes nothing', async () => {
    const tables = establishedDatabase();
    tables.actions.find((r) => r.code === 'VIEW_COOLING_SERVICE')!.isActive = 1;
    const { runner } = fakeDatabase(tables);

    await expect(migration.up(runner)).rejects.toThrow(/still active/);

    for (const table of ['actions', 'screens', 'sub_modules', 'modules', 'role_permissions']) expect(tables[table].some((r) => r.deleted_at)).toBe(false);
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

  it('does nothing on a database that has none of the tables yet (fresh install before the schema exists)', async () => {
    const { runner, issued } = fakeDatabase({});
    await migration.up(runner);
    await migration.down(runner);
    expect(issued).toEqual([]);
  });

  it('down() un-deletes the catalogue rows and the grants, and leaves the cleaned source lists alone', async () => {
    const tables = establishedDatabase();
    const { runner } = fakeDatabase(tables);
    await migration.up(runner);

    await migration.down(runner);

    for (const table of ['actions', 'screens', 'sub_modules', 'modules', 'role_permissions']) expect(tables[table].every((r) => !r.deleted_at)).toBe(true);
    expect(tables.integration_sources.find((r) => r.id === 2)!.supported_entities).toEqual(['communities', 'properties', 'units']);
  });
});
