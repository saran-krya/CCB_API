import { readdirSync, readFileSync } from 'fs';
import { join, relative, sep } from 'path';
import { getMetadataArgsStorage, QueryRunner } from 'typeorm';
import { ACTIONS, SCREENS, SUB_MODULES } from '../../bootstrap/seed-data';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { RESOURCES } from '../iam/resource-catalog';
import { MappedEntityType, PERSISTED_ENTITY_TYPES } from '../integration/entities/entity-source-mapping.entity';
import '../integration/entities/sync-record-result.entity'; // registers the second entity_type ENUM column in TypeORM's metadata
import { PARENT_ENTITY_TYPE, OWNABLE_FIELDS_BY_ENTITY, REQUIRED_FIELDS_BY_ENTITY } from '../integration/integration.constants';
import { Property } from '../property/entities/property.entity';
import {
  RETIRED_HIERARCHY_ACTION_CODES,
  RETIRED_HIERARCHY_RESOURCE_CODES,
  RETIRED_HIERARCHY_SCREEN_CODES,
  RETIRED_HIERARCHY_SUB_MODULE_CODES,
  RetireDevelopmentAndPhase1799000000000,
} from '../../migrations/1799000000000-RetireDevelopmentAndPhase';

// Development and Phase were removed: CCB's hierarchy is Community -> Property -> Unit. These tests keep them removed — nothing may offer
// them again — while the data they once held stays untouched: the archive entities stay mapped (so a schema sync can never drop their
// tables or `properties.phase_id`), and the migration that retires what an established database still holds is non-destructive,
// idempotent and self-verifying. Same shape as provider-management-retirement.spec.ts.

const SRC_ROOT = join(__dirname, '..', '..');

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}
const posix = (file: string) => relative(SRC_ROOT, file).split(sep).join('/');

describe('Development / Phase retirement — nothing offers them any more', () => {
  it('the seed has no sub-module, screen or action for them (a fresh install never creates them)', () => {
    for (const code of RETIRED_HIERARCHY_SUB_MODULE_CODES) expect(SUB_MODULES.some((s) => s.code === code)).toBe(false);
    for (const code of RETIRED_HIERARCHY_SCREEN_CODES) {
      expect(SCREENS.some((s) => s.code === code)).toBe(false);
      expect(ACTIONS.some((a) => a.screenCode === code)).toBe(false);
    }
    for (const code of RETIRED_HIERARCHY_ACTION_CODES) expect(ACTIONS.some((a) => a.code === code)).toBe(false);
  });

  it('no resource or action code of them remains in the IAM catalogue or ACTION_CODES — and Community / Property / Unit are still there', () => {
    for (const code of RETIRED_HIERARCHY_RESOURCE_CODES) expect(RESOURCES.some((r) => r.code === code)).toBe(false);
    const catalogueCodes = new Set(RESOURCES.flatMap((r) => r.actionCodes));
    const knownCodes = new Set(Object.values(ACTION_CODES));
    for (const code of RETIRED_HIERARCHY_ACTION_CODES) {
      expect(catalogueCodes.has(code)).toBe(false);
      expect(knownCodes.has(code)).toBe(false);
    }
    for (const resource of ['COMMUNITY', 'PROPERTY', 'UNIT']) expect(RESOURCES.some((r) => r.code === resource)).toBe(true);
  });

  it('no controller serves /developments or /phases, and nothing but the archive and the Property mapping imports their folders', () => {
    const files = sourceFiles(SRC_ROOT).filter((file) => !file.endsWith('.spec.ts'));
    const serving = files.filter((file) => file.endsWith('.controller.ts') && /@Controller\(\s*(['"`]\/?(developments?|phases?)|\{\s*path:\s*['"`](developments?|phases?))/.test(readFileSync(file, 'utf8')));
    expect(serving.map(posix)).toEqual([]);

    const importers = files.filter((file) => {
      const own = `${sep}modules${sep}development${sep}`;
      const ownPhase = `${sep}modules${sep}phase${sep}`;
      if (file.includes(own) || file.includes(ownPhase)) return false; // the two entity files themselves
      return /from\s+['"][^'"]*\/(development|phase)\/(entities|dto|[a-z-]+\.(module|service|controller))/.test(readFileSync(file, 'utf8'));
    });
    expect(importers.map(posix).sort()).toEqual(['modules/hierarchy-archive/hierarchy-archive.module.ts', 'modules/property/entities/property.entity.ts']);
  });

  it('only the two archived entity files are left in the development / phase folders', () => {
    const left = sourceFiles(join(SRC_ROOT, 'modules', 'development')).concat(sourceFiles(join(SRC_ROOT, 'modules', 'phase')));
    expect(left.map(posix).sort()).toEqual(['modules/development/entities/development.entity.ts', 'modules/phase/entities/phase.entity.ts']);
  });

  it('the property API has no phase any more (DTO fields, list / detail responses, filter)', () => {
    for (const file of ['modules/property/dto/create-property.dto.ts', 'modules/property/dto/property-response.dto.ts', 'modules/property/property.service.ts']) {
      expect(readFileSync(join(SRC_ROOT, file), 'utf8')).not.toMatch(/phaseId|phaseName|resolvePhase|PhaseService/);
    }
  });

  it('the sync hierarchy is Community -> Property -> Unit (no Development / Phase type, parent map, ownable or required fields)', () => {
    expect(Object.values(MappedEntityType).sort()).toEqual(['communities', 'properties', 'units']);
    expect(PARENT_ENTITY_TYPE).toEqual({ [MappedEntityType.PROPERTY]: MappedEntityType.COMMUNITY, [MappedEntityType.UNIT]: MappedEntityType.PROPERTY });
    expect(Object.keys(OWNABLE_FIELDS_BY_ENTITY).sort()).toEqual(['communities', 'properties', 'units']);
    expect(Object.keys(REQUIRED_FIELDS_BY_ENTITY).sort()).toEqual(['communities', 'properties', 'units']);
  });
});

describe('Development / Phase retirement — the data they held is preserved', () => {
  it('the archive entities stay mapped to their tables, and Property still maps the nullable phase_id with its relation', () => {
    const tables = getMetadataArgsStorage().tables.map((t) => t.name);
    expect(tables).toEqual(expect.arrayContaining(['developments', 'phases']));

    const phaseRelation = getMetadataArgsStorage().relations.find((r) => r.target === Property && r.propertyName === 'phase');
    expect(phaseRelation).toBeDefined();
    expect(phaseRelation!.options.nullable).toBe(true);
    const join = getMetadataArgsStorage().joinColumns.find((j) => j.target === Property && j.propertyName === 'phase');
    expect(join?.name).toBe('phase_id');
  });

  it('the entity_type ENUM columns keep their original five values in the original order, so a schema sync can never shrink them', () => {
    expect(PERSISTED_ENTITY_TYPES).toEqual(['communities', 'developments', 'phases', 'properties', 'units']);
    const enumColumns = getMetadataArgsStorage().columns.filter((c) => c.options.name === 'entity_type' && c.options.type === 'enum');
    expect(enumColumns.length).toBeGreaterThanOrEqual(2); // entity_source_mappings + sync_record_results
    for (const column of enumColumns) expect(column.options.enum).toBe(PERSISTED_ENTITY_TYPES);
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

function establishedDatabase(): Record<string, Row[]> {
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
    const tables = establishedDatabase();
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
    tables.policy_statements.push({ id: 5, resourceId: 31, actions: ['SOME_OTHER_CODE'], deleted_at: null });
    const { runner } = fakeDatabase(tables);

    await migration.up(runner);

    expect(tables.resources.find((r) => r.code === 'DEVELOPMENT')!.deleted_at).toBeNull(); // still referenced
    expect(tables.resources.find((r) => r.code === 'PHASE')!.deleted_at).toBeTruthy();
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

    expect(tables.sub_modules.every((r) => r.isActive === 1)).toBe(true);
    expect(tables.screens.every((r) => r.isActive === 1)).toBe(true);
    expect(tables.actions.every((r) => r.isActive === 1)).toBe(true);
    expect(tables.resources.every((r) => r.deleted_at === null)).toBe(true);
  });
});
