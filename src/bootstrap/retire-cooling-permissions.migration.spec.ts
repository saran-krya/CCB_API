import { QueryRunner } from 'typeorm';
import { RETIRED_COOLING_SERVICE_CODES, RetireCoolingServiceAgreementPermissions1799600000000 } from '../migrations/1799600000000-RetireCoolingServiceAgreementPermissions';

// The Cooling Service Agreement was removed (the unit's own ACTIVE status is what makes it billable). 1799600000000 retires the two permission codes that were
// left: it deactivates them in the catalogue and strips them from every policy statement, without deleting anything. Run against a small in-memory stand-in.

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
          row.deleted_at = new Date('2026-11-29T00:00:00Z');
          state.rowsChanged++;
        }
        return undefined;
      }
      if ((m = text.match(/^SELECT actions, deleted_at FROM `(\w+)` WHERE id = \?$/))) {
        const row = tables[m[1]].find((r) => r.id === params[0]);
        return row ? [{ actions: row.actions, deleted_at: row.deleted_at ?? null }] : [];
      }
      throw new Error(`The migration issued a statement this test does not expect: ${text}`);
    },
  };
  return { runner: runner as unknown as QueryRunner, issued, state };
}

function establishedDatabase(): Record<string, Row[]> {
  return {
    actions: [
      { code: 'VIEW_COOLING_SERVICE', isActive: 1 },
      { code: 'MANAGE_COOLING_SERVICE', isActive: 1 },
      { code: 'VIEW_UNIT', isActive: 1 },
    ],
    policy_statements: [
      { id: 189, resourceId: 10, actions: ['VIEW_UNIT', 'CREATE_UNIT', 'VIEW_COOLING_SERVICE', 'MANAGE_COOLING_SERVICE', 'IMPORT_UNIT'], deleted_at: null }, // mixed: only the cooling codes go
      { id: 190, resourceId: 11, actions: ['VIEW_COOLING_SERVICE'], deleted_at: null }, // nothing else: emptied, then soft-deleted
      { id: 191, resourceId: 12, actions: ['VIEW_COMMUNITY'], deleted_at: null }, // untouched
    ],
    role_inline_policy_statements: [{ id: 10, resourceId: 10, actions: '["MANAGE_COOLING_SERVICE","VIEW_UNIT"]', deleted_at: null }], // JSON text, as some drivers return
    user_inline_policy_statements: [],
  };
}

describe('RetireCoolingServiceAgreementPermissions1799600000000', () => {
  const migration = new RetireCoolingServiceAgreementPermissions1799600000000();

  it('deactivates the two cooling codes and strips them from every statement — without deleting anything', async () => {
    const tables = establishedDatabase();
    const { runner, issued } = fakeDatabase(tables);

    await migration.up(runner);

    expect(tables.actions.filter((r) => RETIRED_COOLING_SERVICE_CODES.includes(r.code)).every((r) => r.isActive === 0)).toBe(true);
    expect(tables.actions.find((r) => r.code === 'VIEW_UNIT')!.isActive).toBe(1);

    const [mixed, onlyCooling, untouched] = tables.policy_statements;
    expect(JSON.parse(mixed.actions as unknown as string)).toEqual(['VIEW_UNIT', 'CREATE_UNIT', 'IMPORT_UNIT']);
    expect(mixed.deleted_at).toBeNull();
    expect(onlyCooling).toMatchObject({ actions: '[]' });
    expect(onlyCooling.deleted_at).toBeTruthy();
    expect(untouched.actions).toEqual(['VIEW_COMMUNITY']); // never rewritten (still the original array)
    expect(JSON.parse(tables.role_inline_policy_statements[0].actions as unknown as string)).toEqual(['VIEW_UNIT']);

    // Non-destructive by construction: only reads and UPDATEs, and never the agreement tables.
    expect(issued.every((sql) => /^(SELECT|UPDATE) /.test(sql))).toBe(true);
    expect(issued.some((sql) => /\b(DELETE|DROP|TRUNCATE|ALTER|INSERT)\b/i.test(sql))).toBe(false);
    expect(issued.some((sql) => /cooling_service_agreement/i.test(sql))).toBe(false);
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

  it('down() puts the two catalogue rows back to active (and nothing else — which statement held which code cannot be reconstructed)', async () => {
    const tables = establishedDatabase();
    const { runner } = fakeDatabase(tables);
    await migration.up(runner);

    await migration.down(runner);

    expect(tables.actions.every((r) => r.isActive === 1)).toBe(true);
    expect(JSON.parse(tables.policy_statements[0].actions as unknown as string)).toEqual(['VIEW_UNIT', 'CREATE_UNIT', 'IMPORT_UNIT']);
  });
});
