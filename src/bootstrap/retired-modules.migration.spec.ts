import { existsSync, readdirSync, readFileSync } from 'fs';
import { join, relative, sep } from 'path';
import { getMetadataArgsStorage, QueryRunner } from 'typeorm';
import { ACTIONS, PMODULES, SCREENS, SUB_MODULES } from './seed-data';
import { ACTION_CODES } from '../common/constants/action-codes.constants';
import { RESOURCES } from '../modules/iam/resource-catalog';
import { MappedEntityType, PERSISTED_ENTITY_TYPES } from '../modules/integration/entities/entity-source-mapping.entity';
import '../modules/integration/entities/sync-record-result.entity'; // registers the second entity_type ENUM column in TypeORM's metadata
import { OWNABLE_FIELDS_BY_ENTITY, PARENT_ENTITY_TYPE, REQUIRED_FIELDS_BY_ENTITY } from '../modules/integration/integration.constants';
import { Property } from '../modules/property/entities/property.entity';
import {
  RETIRED_PROVIDER_ACTION_CODES,
  RETIRED_PROVIDER_MODULE_CODES,
  RETIRED_PROVIDER_RESOURCE_CODES,
  RETIRED_PROVIDER_SCREEN_CODES,
  RetireProviderManagement1798700000000,
} from '../migrations/1798700000000-RetireProviderManagement';
import {
  RETIRED_HIERARCHY_ACTION_CODES,
  RETIRED_HIERARCHY_RESOURCE_CODES,
  RETIRED_HIERARCHY_SCREEN_CODES,
  RETIRED_HIERARCHY_SUB_MODULE_CODES,
  RetireDevelopmentAndPhase1799000000000,
} from '../migrations/1799000000000-RetireDevelopmentAndPhase';

// Development, Phase and Provider Management were removed as features (2026-11-16) and their tables were dropped in the legacy-table retirement
// (migrations 1799910000000 / 1799900000000). These tests keep them gone — nothing may offer them again, no code may refer to the removed modules or
// their entities — and keep the two earlier retirement migrations (1798700000000, 1799000000000) honest: still non-destructive, idempotent and
// self-verifying, because an established database that has not run them yet still does when it is brought up to date. They replace the old
// provider-management-retirement.spec.ts and development-phase-retirement.spec.ts, whose "archive entities stay mapped" pins ended with the archive.

const SRC_ROOT = join(__dirname, '..');

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}
const posix = (file: string) => relative(SRC_ROOT, file).split(sep).join('/');
/** Runtime source: no specs, and not the migrations (history legitimately names the retired tables). */
const runtimeSource = () => sourceFiles(SRC_ROOT).filter((file) => !file.endsWith('.spec.ts') && !file.includes(`${sep}migrations${sep}`) && !file.includes(`${sep}migrations-pending${sep}`));

describe('Development / Phase / Provider Management — nothing offers them any more', () => {
  it('the seed has no module, sub-module, screen or action for them (a fresh install never creates them)', () => {
    for (const code of RETIRED_PROVIDER_MODULE_CODES) {
      expect(PMODULES.some((m) => m.code === code)).toBe(false);
      expect(SCREENS.some((s) => s.pModuleCode === code)).toBe(false);
    }
    for (const code of RETIRED_HIERARCHY_SUB_MODULE_CODES) expect(SUB_MODULES.some((s) => s.code === code)).toBe(false);
    for (const code of [...RETIRED_HIERARCHY_SCREEN_CODES, ...RETIRED_PROVIDER_SCREEN_CODES]) {
      expect(SCREENS.some((s) => s.code === code)).toBe(false);
      expect(ACTIONS.some((a) => a.screenCode === code)).toBe(false);
    }
    for (const code of [...RETIRED_HIERARCHY_ACTION_CODES, ...RETIRED_PROVIDER_ACTION_CODES]) expect(ACTIONS.some((a) => a.code === code)).toBe(false);
  });

  it('no resource or action code of them remains in the IAM catalogue or ACTION_CODES — and Community / Property / Unit are still there', () => {
    for (const code of [...RETIRED_HIERARCHY_RESOURCE_CODES, ...RETIRED_PROVIDER_RESOURCE_CODES]) expect(RESOURCES.some((r) => r.code === code)).toBe(false);
    const catalogueCodes = new Set(RESOURCES.flatMap((r) => r.actionCodes));
    const knownCodes = new Set(Object.values(ACTION_CODES));
    for (const code of [...RETIRED_HIERARCHY_ACTION_CODES, ...RETIRED_PROVIDER_ACTION_CODES]) {
      expect(catalogueCodes.has(code)).toBe(false);
      expect(knownCodes.has(code)).toBe(false);
    }
    for (const resource of ['COMMUNITY', 'PROPERTY', 'UNIT']) expect(RESOURCES.some((r) => r.code === resource)).toBe(true);
  });

  it('no controller serves /developments, /phases or /providers, and the removed modules are referenced nowhere', () => {
    const files = runtimeSource();
    const serving = files.filter(
      (file) => file.endsWith('.controller.ts') && /@Controller\(\s*(['"`]\/?(developments?|phases?|providers?)['"`/]|\{\s*path:\s*['"`](developments?|phases?|providers?)['"`/])/.test(readFileSync(file, 'utf8')),
    );
    expect(serving.map(posix)).toEqual([]);

    for (const folder of ['development', 'phase', 'provider', 'hierarchy-archive']) expect(existsSync(join(SRC_ROOT, 'modules', folder))).toBe(false);
    const importing = files.filter((file) => /from\s+['"][^'"]*\/(development|phase|provider|hierarchy-archive)(\/|['"])/.test(readFileSync(file, 'utf8')));
    expect(importing.map(posix)).toEqual([]);
  });

  it('no entity maps one of the dropped tables', () => {
    const dropped = ['developments', 'phases', 'providers', 'provider_roles', 'provider_assignments', 'csp_assignment_settings', 'cooling_service_agreements', 'cooling_service_agreement_history'];
    const declaring = runtimeSource().filter((file) => file.endsWith('.entity.ts') && new RegExp(`@Entity\\(\\s*['"\`](${dropped.join('|')})['"\`]`).test(readFileSync(file, 'utf8')));
    expect(declaring.map(posix)).toEqual([]);
  });

  it('the property API has no phase any more (DTO fields, list / detail responses, filter) and Property maps no phase_id', () => {
    for (const file of ['modules/property/dto/create-property.dto.ts', 'modules/property/dto/property-response.dto.ts', 'modules/property/property.service.ts']) {
      expect(readFileSync(join(SRC_ROOT, file), 'utf8')).not.toMatch(/phaseId|phaseName|resolvePhase|PhaseService/);
    }
    expect(getMetadataArgsStorage().relations.find((r) => r.target === Property && r.propertyName === 'phase')).toBeUndefined();
    expect(getMetadataArgsStorage().joinColumns.find((j) => j.target === Property && j.name === 'phase_id')).toBeUndefined();
  });

  it('the sync hierarchy has no Development / Phase type, and the persisted entity_type ENUM equals the types the code knows, in order', () => {
    expect(PERSISTED_ENTITY_TYPES).toEqual(['communities', 'properties', 'units', 'master_meters', 'sub_meters']);
    expect(PERSISTED_ENTITY_TYPES).toEqual(Object.values(MappedEntityType));
    const enumColumns = getMetadataArgsStorage().columns.filter((c) => c.options.name === 'entity_type' && c.options.type === 'enum');
    expect(enumColumns.length).toBeGreaterThanOrEqual(2); // entity_source_mappings + sync_record_results
    for (const column of enumColumns) expect(column.options.enum).toBe(PERSISTED_ENTITY_TYPES);
    for (const retired of ['developments', 'phases']) {
      expect(Object.keys(PARENT_ENTITY_TYPE)).not.toContain(retired);
      expect(Object.keys(OWNABLE_FIELDS_BY_ENTITY)).not.toContain(retired);
      expect(Object.keys(REQUIRED_FIELDS_BY_ENTITY)).not.toContain(retired);
    }
  });
});

// ── The two earlier retirement migrations, against a small in-memory stand-in for the database ───────────────────────────────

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
          row.deleted_at = new Date('2026-11-23T00:00:00Z');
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
          row.deleted_at = new Date('2026-11-23T00:00:00Z');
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

const DEVELOPMENT_CODES = RETIRED_HIERARCHY_ACTION_CODES.filter((c) => /DEVELOPMENT/.test(c));
const PHASE_CODES = RETIRED_HIERARCHY_ACTION_CODES.filter((c) => /PHASE/.test(c));

function establishedHierarchyDatabase(): Record<string, Row[]> {
  return {
    sub_modules: [
      { code: 'DEVELOPMENT', isActive: 1 },
      { code: 'PHASE', isActive: 1 },
      { code: 'PROPERTY', isActive: 1 },
    ],
    screens: [
      { code: 'DEVELOPMENT', isActive: 1 },
      { code: 'PHASE', isActive: 1 },
      { code: 'PROPERTY', isActive: 1 },
    ],
    actions: [...RETIRED_HIERARCHY_ACTION_CODES.map((code) => ({ code, isActive: 1 })), { code: 'VIEW_PROPERTY', isActive: 1 }],
    resources: [
      { id: 31, code: 'DEVELOPMENT', deleted_at: null },
      { id: 32, code: 'PHASE', deleted_at: null },
      { id: 7, code: 'PROPERTY', deleted_at: null },
    ],
    policy_statements: [
      { id: 137, resourceId: 31, actions: DEVELOPMENT_CODES, deleted_at: null },
      { id: 138, resourceId: 32, actions: PHASE_CODES, deleted_at: null },
      { id: 3, resourceId: 7, actions: ['VIEW_PROPERTY', 'VIEW_PHASE'], deleted_at: null }, // mixed: only the Phase code goes
      { id: 4, resourceId: 7, actions: ['VIEW_PROPERTY'], deleted_at: null }, // untouched
    ],
    role_inline_policy_statements: [{ id: 10, resourceId: 31, actions: '["EDIT_DEVELOPMENT"]', deleted_at: null }], // JSON text, as some drivers return
    user_inline_policy_statements: [],
  };
}

describe('RetireDevelopmentAndPhase1799000000000', () => {
  const migration = new RetireDevelopmentAndPhase1799000000000();

  it('retires the catalogue rows, strips the codes and soft-deletes what is left empty — without deleting anything', async () => {
    const tables = establishedHierarchyDatabase();
    const { runner, issued } = fakeDatabase(tables);

    await migration.up(runner);

    expect(tables.sub_modules.filter((r) => RETIRED_HIERARCHY_SUB_MODULE_CODES.includes(r.code)).every((r) => r.isActive === 0)).toBe(true);
    expect(tables.sub_modules.find((r) => r.code === 'PROPERTY')!.isActive).toBe(1);
    expect(tables.screens.filter((r) => RETIRED_HIERARCHY_SCREEN_CODES.includes(r.code)).every((r) => r.isActive === 0)).toBe(true);
    expect(tables.screens.find((r) => r.code === 'PROPERTY')!.isActive).toBe(1);
    expect(tables.actions.filter((r) => RETIRED_HIERARCHY_ACTION_CODES.includes(r.code)).every((r) => r.isActive === 0)).toBe(true);
    expect(tables.actions.find((r) => r.code === 'VIEW_PROPERTY')!.isActive).toBe(1);

    const [devStatement, phaseStatement, mixed, untouched] = tables.policy_statements;
    expect(devStatement).toMatchObject({ actions: '[]' });
    expect(devStatement.deleted_at).toBeTruthy();
    expect(phaseStatement).toMatchObject({ actions: '[]' });
    expect(phaseStatement.deleted_at).toBeTruthy();
    expect(JSON.parse(mixed.actions as unknown as string)).toEqual(['VIEW_PROPERTY']);
    expect(mixed.deleted_at).toBeNull();
    expect(untouched.actions).toEqual(['VIEW_PROPERTY']); // never rewritten (still the original array)
    expect(tables.role_inline_policy_statements[0]).toMatchObject({ actions: '[]' });
    expect(tables.role_inline_policy_statements[0].deleted_at).toBeTruthy();

    expect(tables.resources.find((r) => r.code === 'DEVELOPMENT')!.deleted_at).toBeTruthy();
    expect(tables.resources.find((r) => r.code === 'PHASE')!.deleted_at).toBeTruthy();
    expect(tables.resources.find((r) => r.code === 'PROPERTY')!.deleted_at).toBeNull();

    // Non-destructive by construction: only reads and UPDATEs, never DELETE / DROP / TRUNCATE / ALTER / INSERT — and never the data tables.
    expect(issued.every((sql) => /^(SELECT|UPDATE) /.test(sql))).toBe(true);
    expect(issued.some((sql) => /\b(DELETE|DROP|TRUNCATE|ALTER|INSERT)\b/i.test(sql))).toBe(false);
    expect(issued.some((sql) => /\b(developments|phases|properties|entity_source_mappings|sync_record_results|audit_logs)\b/i.test(sql))).toBe(false);
  });

  it('is idempotent: a second run changes nothing', async () => {
    const tables = establishedHierarchyDatabase();
    const { runner, state } = fakeDatabase(tables);

    await migration.up(runner);
    const changedByFirstRun = state.rowsChanged;
    expect(changedByFirstRun).toBeGreaterThan(0);

    await migration.up(runner);
    expect(state.rowsChanged).toBe(changedByFirstRun);
  });

  it('leaves a resource alone while a live statement still points at it', async () => {
    const tables = establishedHierarchyDatabase();
    tables.policy_statements.push({ id: 5, resourceId: 31, actions: ['SOME_OTHER_CODE'], deleted_at: null });
    const { runner } = fakeDatabase(tables);

    await migration.up(runner);

    expect(tables.resources.find((r) => r.code === 'DEVELOPMENT')!.deleted_at).toBeNull(); // still referenced
    expect(tables.resources.find((r) => r.code === 'PHASE')!.deleted_at).toBeTruthy();
  });

  it('aborts (rolling the migration back) when what it re-reads is not what it wrote', async () => {
    const { runner } = fakeDatabase(establishedHierarchyDatabase(), { ignoreActionWrites: true });
    await expect(migration.up(runner)).rejects.toThrow(/Equivalence check FAILED/);
  });

  it('does nothing on a database that has none of the tables yet (fresh install before the schema exists)', async () => {
    const { runner, issued } = fakeDatabase({});
    await migration.up(runner);
    await migration.down(runner);
    expect(issued).toEqual([]);
  });

  it('down() restores the catalogue flags and un-deletes the resources', async () => {
    const tables = establishedHierarchyDatabase();
    const { runner } = fakeDatabase(tables);
    await migration.up(runner);

    await migration.down(runner);

    expect(tables.sub_modules.every((r) => r.isActive === 1)).toBe(true);
    expect(tables.screens.every((r) => r.isActive === 1)).toBe(true);
    expect(tables.actions.every((r) => r.isActive === 1)).toBe(true);
    expect(tables.resources.every((r) => r.deleted_at === null)).toBe(true);
  });
});

function establishedProviderDatabase(): Record<string, Row[]> {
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
    actions: [...RETIRED_PROVIDER_ACTION_CODES.map((code) => ({ code, isActive: 1 })), { code: 'VIEW_COMMUNITY', isActive: 1 }],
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
    const tables = establishedProviderDatabase();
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
    const tables = establishedProviderDatabase();
    const { runner, state } = fakeDatabase(tables);

    await migration.up(runner);
    const changedByFirstRun = state.rowsChanged;
    expect(changedByFirstRun).toBeGreaterThan(0);

    await migration.up(runner);
    expect(state.rowsChanged).toBe(changedByFirstRun);
  });

  it('leaves a resource alone while a live statement still points at it', async () => {
    const tables = establishedProviderDatabase();
    tables.policy_statements.push({ id: 5, resourceId: 33, actions: ['SOME_OTHER_CODE'], deleted_at: null });
    const { runner } = fakeDatabase(tables);

    await migration.up(runner);

    expect(tables.resources.find((r) => r.code === 'PROVIDER')!.deleted_at).toBeNull(); // still referenced
    expect(tables.resources.find((r) => r.code === 'PROVIDER_ASSIGNMENT')!.deleted_at).toBeTruthy();
  });

  it('aborts (rolling the migration back) when what it re-reads is not what it wrote', async () => {
    const { runner } = fakeDatabase(establishedProviderDatabase(), { ignoreActionWrites: true });
    await expect(migration.up(runner)).rejects.toThrow(/Equivalence check FAILED/);
  });

  it('does nothing on a database that has none of the tables yet (fresh install before the schema exists)', async () => {
    const { runner, issued } = fakeDatabase({});
    await migration.up(runner);
    await migration.down(runner);
    expect(issued).toEqual([]);
  });

  it('down() restores the catalogue flags and un-deletes the resources', async () => {
    const tables = establishedProviderDatabase();
    const { runner } = fakeDatabase(tables);
    await migration.up(runner);

    await migration.down(runner);

    expect(tables.modules.every((r) => r.isActive === 1)).toBe(true);
    expect(tables.screens.every((r) => r.isActive === 1)).toBe(true);
    expect(tables.actions.every((r) => r.isActive === 1)).toBe(true);
    expect(tables.resources.every((r) => r.deleted_at === null)).toBe(true);
  });
});
