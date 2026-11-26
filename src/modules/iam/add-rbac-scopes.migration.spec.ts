import { QueryRunner } from 'typeorm';
import { AddRbacScopes1799200000000 } from '../../migrations-pending/1799200000000-AddRbacScopes';

// The staged migration that creates the RBAC scope registry (`rbac_scopes`). Run against a small in-memory stand-in for the database that answers exactly the statements the migration issues and
// fails on any other. Since 2026-11-25 the System scope is stored as 'SYSTEM' (it was 'PLATFORM'): the migration writes 'SYSTEM', and rewrites legacy 'PLATFORM' rows of a table that already exists —
// created by TypeORM `synchronize` on a development machine — exactly once.

type Row = Record<string, any>;

const ROLE_INSERT = /^INSERT INTO rbac_scopes \(entity_kind, entity_id, scope\) SELECT 'ROLE', r\.id, '(\w+)' FROM roles r WHERE BINARY r\.role_name IN \('SUPER_ADMIN', 'SYSTEM_ADMIN'\) AND r\.deleted_at IS NULL ON DUPLICATE KEY UPDATE rbac_scopes\.scope = rbac_scopes\.scope$/;
const POLICY_INSERT = /^INSERT INTO rbac_scopes \(entity_kind, entity_id, scope\) SELECT 'POLICY', p\.id, '(\w+)' FROM policies p WHERE BINARY p\.name IN \('SUPER_ADMIN Policy', 'SYSTEM_ADMIN Policy'\) AND p\.is_system = 1 AND p\.deleted_at IS NULL ON DUPLICATE KEY UPDATE rbac_scopes\.scope = rbac_scopes\.scope$/;

function fakeDatabase(tables: Record<string, Row[]>) {
  const issued: string[] = [];
  const state = { rowsWritten: 0 };
  const normalize = (sql: string) => sql.replace(/`/g, '').replace(/\s+/g, ' ').trim();
  const protectedRole = (name: string) => name === 'SUPER_ADMIN' || name === 'SYSTEM_ADMIN';
  const protectedPolicy = (name: string) => name === 'SUPER_ADMIN Policy' || name === 'SYSTEM_ADMIN Policy';
  const insertIgnoringDuplicates = (kind: string, id: number, scope: string) => {
    if (!tables.rbac_scopes.some((row) => row.entity_kind === kind && row.entity_id === id)) {
      tables.rbac_scopes.push({ entity_kind: kind, entity_id: id, scope });
      state.rowsWritten++;
    }
  };
  const runner = {
    hasTable: async (table: string) => table in tables,
    query: async (sql: string): Promise<any> => {
      const text = normalize(sql);
      issued.push(text);
      let m: RegExpMatchArray | null;
      if (text.startsWith('CREATE TABLE IF NOT EXISTS rbac_scopes (')) {
        if (!tables.rbac_scopes) tables.rbac_scopes = [];
        return undefined;
      }
      if (text === "UPDATE rbac_scopes SET scope = 'SYSTEM' WHERE scope = 'PLATFORM'") {
        for (const row of tables.rbac_scopes) {
          if (row.scope === 'PLATFORM') {
            row.scope = 'SYSTEM';
            state.rowsWritten++;
          }
        }
        return undefined;
      }
      if ((m = text.match(ROLE_INSERT))) {
        for (const role of tables.roles) if (protectedRole(role.role_name) && !role.deleted_at) insertIgnoringDuplicates('ROLE', role.id, m[1]);
        return undefined;
      }
      if ((m = text.match(POLICY_INSERT))) {
        for (const policy of tables.policies) if (protectedPolicy(policy.name) && policy.is_system === 1 && !policy.deleted_at) insertIgnoringDuplicates('POLICY', policy.id, m[1]);
        return undefined;
      }
      if (text.startsWith('SELECT COUNT(*) AS extra FROM rbac_scopes s WHERE NOT (')) {
        const extra = tables.rbac_scopes.filter((row) => {
          if (row.entity_kind === 'ROLE') return !tables.roles.some((role) => role.id === row.entity_id && protectedRole(role.role_name));
          return !tables.policies.some((policy) => policy.id === row.entity_id && protectedPolicy(policy.name));
        }).length;
        return [{ extra: String(extra) }];
      }
      if (text === 'DROP TABLE rbac_scopes') {
        delete tables.rbac_scopes;
        return undefined;
      }
      throw new Error(`The migration issued a statement this test does not expect: ${text}`);
    },
  };
  return { runner: runner as unknown as QueryRunner, issued, state };
}

const baseline = (): Record<string, Row[]> => ({
  roles: [
    { id: 1, role_name: 'SUPER_ADMIN', deleted_at: null },
    { id: 2, role_name: 'SYSTEM_ADMIN', deleted_at: null },
    { id: 3, role_name: 'BUSINESS_ADMIN', deleted_at: null },
    { id: 4, role_name: 'super_admin', deleted_at: null }, // a look-alike: the column collation is case-insensitive, the match is BINARY
    { id: 5, role_name: 'SYSTEM_ADMIN ', deleted_at: new Date('2026-11-01T00:00:00Z') }, // a deleted row
  ],
  policies: [
    { id: 11, name: 'SUPER_ADMIN Policy', is_system: 1, deleted_at: null },
    { id: 12, name: 'SYSTEM_ADMIN Policy', is_system: 1, deleted_at: null },
    { id: 13, name: 'BUSINESS_ADMIN Policy', is_system: 1, deleted_at: null },
    { id: 14, name: 'system_admin policy', is_system: 1, deleted_at: null }, // a look-alike
    { id: 15, name: 'SUPER_ADMIN Policy', is_system: 0, deleted_at: null }, // not system-managed
  ],
});

describe('AddRbacScopes1799200000000', () => {
  const migration = new AddRbacScopes1799200000000();

  it('creates the table and records the two predefined roles and their two system policies as SYSTEM — by exact name only; BUSINESS_ADMIN, look-alikes and deleted rows are not registered', async () => {
    const tables = baseline();
    const { runner } = fakeDatabase(tables);

    await migration.up(runner);

    expect(tables.rbac_scopes.map((row) => [row.entity_kind, row.entity_id, row.scope]).sort()).toEqual([
      ['POLICY', 11, 'SYSTEM'],
      ['POLICY', 12, 'SYSTEM'],
      ['ROLE', 1, 'SYSTEM'],
      ['ROLE', 2, 'SYSTEM'],
    ]);
  });

  it('never writes the legacy value PLATFORM: the only statement that names it rewrites it away', async () => {
    const tables = baseline();
    const { runner, issued } = fakeDatabase(tables);

    await migration.up(runner);

    expect(tables.rbac_scopes.some((row) => row.scope === 'PLATFORM')).toBe(false);
    const naming = issued.filter((sql) => sql.includes('PLATFORM'));
    expect(naming).toEqual(["UPDATE rbac_scopes SET scope = 'SYSTEM' WHERE scope = 'PLATFORM'"]);
  });

  it('rewrites the legacy PLATFORM rows of a table that ALREADY exists (TypeORM synchronize on a development machine) to SYSTEM — once, leaving BUSINESS rows and the primary key alone', async () => {
    const tables = baseline();
    tables.rbac_scopes = [
      { entity_kind: 'ROLE', entity_id: 1, scope: 'PLATFORM' }, // SUPER_ADMIN, written before the rename
      { entity_kind: 'ROLE', entity_id: 9, scope: 'PLATFORM' }, // a custom System role an administrator created
      { entity_kind: 'POLICY', entity_id: 20, scope: 'PLATFORM' }, // a custom System policy
      { entity_kind: 'ROLE', entity_id: 30, scope: 'BUSINESS' }, // never written by the application, never touched here
    ];
    const { runner } = fakeDatabase(tables);

    await migration.up(runner);

    const byKey = (kind: string, id: number) => tables.rbac_scopes.filter((row) => row.entity_kind === kind && row.entity_id === id);
    expect(byKey('ROLE', 1)).toEqual([{ entity_kind: 'ROLE', entity_id: 1, scope: 'SYSTEM' }]); // converted, not duplicated by the backfill
    expect(byKey('ROLE', 9)).toEqual([{ entity_kind: 'ROLE', entity_id: 9, scope: 'SYSTEM' }]);
    expect(byKey('POLICY', 20)).toEqual([{ entity_kind: 'POLICY', entity_id: 20, scope: 'SYSTEM' }]);
    expect(byKey('ROLE', 30)).toEqual([{ entity_kind: 'ROLE', entity_id: 30, scope: 'BUSINESS' }]);
    expect(tables.rbac_scopes.some((row) => row.scope === 'PLATFORM')).toBe(false);
  });

  it('is idempotent: a second run changes nothing', async () => {
    const tables = baseline();
    tables.rbac_scopes = [{ entity_kind: 'ROLE', entity_id: 9, scope: 'PLATFORM' }];
    const { runner, state } = fakeDatabase(tables);

    await migration.up(runner);
    const afterFirst = state.rowsWritten;
    const snapshot = JSON.stringify(tables.rbac_scopes);
    expect(afterFirst).toBeGreaterThan(0);

    await migration.up(runner);

    expect(state.rowsWritten).toBe(afterFirst);
    expect(JSON.stringify(tables.rbac_scopes)).toBe(snapshot);
  });

  it('on a fresh install (no roles / policies tables yet) it only creates the table', async () => {
    const tables: Record<string, Row[]> = {};
    const { runner } = fakeDatabase(tables);

    await migration.up(runner);

    expect(tables.rbac_scopes).toEqual([]);
  });

  it('changes nothing but rbac_scopes: no ALTER / DELETE / TRUNCATE, no write to roles, policies, user_roles or any permission table', async () => {
    const tables = baseline();
    const { runner, issued } = fakeDatabase(tables);
    const before = JSON.stringify({ roles: tables.roles, policies: tables.policies });

    await migration.up(runner);

    expect(issued.some((sql) => /\b(ALTER|DELETE|TRUNCATE)\b/i.test(sql))).toBe(false);
    expect(issued.filter((sql) => /^(INSERT|UPDATE|CREATE|DROP)/i.test(sql)).every((sql) => /\brbac_scopes\b/.test(sql))).toBe(true);
    expect(JSON.stringify({ roles: tables.roles, policies: tables.policies })).toBe(before);
  });

  it('down() drops the table while it holds only the protected rows, and REFUSES — changing nothing — once a custom System role or policy is recorded', async () => {
    const tables = baseline();
    const { runner } = fakeDatabase(tables);
    await migration.up(runner);

    tables.roles.push({ id: 9, role_name: 'Platform Auditor', deleted_at: null });
    tables.rbac_scopes.push({ entity_kind: 'ROLE', entity_id: 9, scope: 'SYSTEM' });
    await expect(migration.down(runner)).rejects.toThrow(/Cannot roll back AddRbacScopes1799200000000: rbac_scopes still records 1 /);
    expect(tables.rbac_scopes).toBeDefined();

    tables.rbac_scopes = tables.rbac_scopes.filter((row) => row.entity_id !== 9);
    await migration.down(runner);
    expect(tables.rbac_scopes).toBeUndefined();
  });
});
