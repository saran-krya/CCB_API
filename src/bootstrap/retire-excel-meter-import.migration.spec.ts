import { readFileSync } from 'fs';
import { join } from 'path';
import { QueryRunner } from 'typeorm';
import { ACTIONS, SCREENS, SUB_MODULES } from './seed-data';
import { ACTION_CODES } from '../common/constants/action-codes.constants';
import { RESOURCES } from '../modules/iam/resource-catalog';
import * as meterDto from '../modules/meter/dto/meter.dto';
import { MeterService } from '../modules/meter/meter.service';
import {
  RETIRED_EXCEL_IMPORT_ACTION_CODES,
  RETIRED_EXCEL_IMPORT_RESOURCE_CODES,
  RETIRED_EXCEL_IMPORT_SCREEN_CODES,
  RETIRED_EXCEL_IMPORT_SUB_MODULE_CODES,
  RetireExcelMeterImport1799920000000,
} from '../migrations-pending/1799920000000-RetireExcelMeterImport';

// The Excel meter import (bulk upload of Master Meters and Sub Meters from an .xlsx file, its templates, reports and history, and the Import Center that was meant to show it) was removed.
// These tests keep it gone, keep what it stood next to (the Excel EXPORT, Register meter, and the External Meter Import that maps a reading provider's meter ids) in place, and keep the staged
// migration that retires its permission rows honest: non-destructive, idempotent and self-verifying.

const SRC_ROOT = join(__dirname, '..');
const read = (relative: string) => readFileSync(join(SRC_ROOT, relative), 'utf8');

describe('Excel meter import — nothing offers it any more', () => {
  it('the seed has no action, screen or sub-module for it (a fresh install never creates them)', () => {
    for (const code of RETIRED_EXCEL_IMPORT_ACTION_CODES) expect(ACTIONS.some((a) => a.code === code)).toBe(false);
    for (const code of RETIRED_EXCEL_IMPORT_SCREEN_CODES) {
      expect(SCREENS.some((s) => s.code === code)).toBe(false);
      expect(ACTIONS.some((a) => a.screenCode === code)).toBe(false);
    }
    for (const code of RETIRED_EXCEL_IMPORT_SUB_MODULE_CODES) expect(SUB_MODULES.some((s) => s.code === code)).toBe(false);
  });

  it('no resource or action code of it remains in the IAM catalogue or ACTION_CODES — and the neighbouring ones are still there', () => {
    for (const code of RETIRED_EXCEL_IMPORT_RESOURCE_CODES) expect(RESOURCES.some((r) => r.code === code)).toBe(false);
    const catalogueCodes = new Set(RESOURCES.flatMap((r) => r.actionCodes));
    const knownCodes = new Set(Object.values(ACTION_CODES));
    for (const code of RETIRED_EXCEL_IMPORT_ACTION_CODES) {
      expect(catalogueCodes.has(code)).toBe(false);
      expect(knownCodes.has(code)).toBe(false);
    }
    // registering and exporting meters, and the External Meter Import's own permissions, are untouched
    for (const code of [ACTION_CODES.METER_CREATE, ACTION_CODES.METER_EXPORT, ACTION_CODES.METER_INVENTORY_CREATE, ACTION_CODES.METER_INVENTORY_EXPORT, ACTION_CODES.READING_SOURCE_METER_IMPORT, ACTION_CODES.READING_SOURCE_METER_RESOLVE]) {
      expect(knownCodes.has(code)).toBe(true);
      expect(catalogueCodes.has(code)).toBe(true);
    }
  });

  it('the meter API has no import, template, report or import-history route any more — but still registers and exports meters', () => {
    const controller = read('modules/meter/meter.controller.ts');
    expect(controller).not.toMatch(/import-template|\/import|import-history|error-report|success-report|FileInterceptor|UploadedFile/);
    for (const route of ["'master-meters/export'", "'sub-meters/export'", "'master-meters'", "'sub-meters'", "'duplicate-check'"]) expect(controller).toContain(route);
  });

  it('MeterService and its DTOs carry none of it', () => {
    const removedMethods = ['importMeters', 'getImportTemplate', 'buildImportErrorReport', 'buildImportSuccessReport', 'getImportHistory', 'getImportHistoryPage', 'getImportHistoryMetaFilters'];
    expect(removedMethods.filter((method) => method in MeterService.prototype)).toEqual([]);
    const keptMethods = ['exportMeters', 'createMasterMeter', 'createSubMeter'];
    expect(keptMethods.filter((method) => !(method in MeterService.prototype))).toEqual([]);
    const removedDtoExports = ['ImportHistoryQueryDto', 'DownloadErrorReportDto', 'DownloadSuccessReportDto', 'ImportFailedRecordDto', 'IMPORT_HISTORY_SORT_FIELDS'];
    expect(removedDtoExports.filter((name) => name in meterDto)).toEqual([]);
  });

  it('the External Meter Import (a reading provider\'s meter ids) is still served, under its own permissions', () => {
    const controller = read('modules/meter-master-import/meter-master-import.controller.ts');
    for (const route of ["@Controller({ path: 'meter-master'", "@Post('imports')", "@Post('imports/records')", "@Get('records')", "@Post('records/:id/resolve')"]) expect(controller).toContain(route);
    expect(controller).toContain('ACTION_CODES.READING_SOURCE_METER_IMPORT');
    expect(controller).toContain('ACTION_CODES.READING_SOURCE_METER_RESOLVE');
  });
});

// ── The staged migration, against a small in-memory stand-in for the database ───────────────────────────────────────────────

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
          row.deleted_at = new Date('2026-11-29T00:00:00Z');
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
          row.deleted_at = new Date('2026-11-29T00:00:00Z');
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
    sub_modules: [
      { code: 'IMPORT_CENTER', isActive: 1 },
      { code: 'METER_LIST', isActive: 1 },
    ],
    screens: [
      { code: 'IMPORT_CENTER', isActive: 1 },
      { code: 'METER_LIST', isActive: 1 },
    ],
    actions: [
      { code: 'METER_IMPORT', isActive: 1 },
      { code: 'IMPORT_CENTER_VIEW', isActive: 1 },
      { code: 'METER_CREATE', isActive: 1 },
      { code: 'READING_SOURCE_METER_IMPORT', isActive: 1 }, // the External Meter Import's own code: never retired by this migration
    ],
    resources: [
      { id: 19, code: 'IMPORT_CENTER', deleted_at: null },
      { id: 16, code: 'METER', deleted_at: null },
    ],
    policy_statements: [
      { id: 50, resourceId: 19, actions: ['IMPORT_CENTER_VIEW'], deleted_at: null }, // nothing else: emptied, then soft-deleted
      { id: 51, resourceId: 16, actions: ['METER_VIEW', 'METER_CREATE', 'METER_IMPORT'], deleted_at: null }, // mixed: only METER_IMPORT goes
      { id: 52, resourceId: 16, actions: ['METER_VIEW'], deleted_at: null }, // untouched
    ],
    role_inline_policy_statements: [{ id: 10, resourceId: 16, actions: '["METER_IMPORT","METER_EXPORT"]', deleted_at: null }], // JSON text, as some drivers return
    user_inline_policy_statements: [],
  };
}

describe('RetireExcelMeterImport1799920000000', () => {
  const migration = new RetireExcelMeterImport1799920000000();

  it('retires the catalogue rows, strips the codes and soft-deletes what is left empty — without deleting anything', async () => {
    const tables = establishedDatabase();
    const { runner, issued } = fakeDatabase(tables);

    await migration.up(runner);

    expect(tables.actions.filter((r) => RETIRED_EXCEL_IMPORT_ACTION_CODES.includes(r.code)).every((r) => r.isActive === 0)).toBe(true);
    expect(tables.actions.filter((r) => !RETIRED_EXCEL_IMPORT_ACTION_CODES.includes(r.code)).every((r) => r.isActive === 1)).toBe(true); // METER_CREATE and READING_SOURCE_METER_IMPORT stay
    expect(tables.screens.find((r) => r.code === 'IMPORT_CENTER')!.isActive).toBe(0);
    expect(tables.screens.find((r) => r.code === 'METER_LIST')!.isActive).toBe(1);
    expect(tables.sub_modules.find((r) => r.code === 'IMPORT_CENTER')!.isActive).toBe(0);
    expect(tables.sub_modules.find((r) => r.code === 'METER_LIST')!.isActive).toBe(1);

    const [importCenter, mixed, untouched] = tables.policy_statements;
    expect(importCenter).toMatchObject({ actions: '[]' });
    expect(importCenter.deleted_at).toBeTruthy();
    expect(JSON.parse(mixed.actions as unknown as string)).toEqual(['METER_VIEW', 'METER_CREATE']);
    expect(mixed.deleted_at).toBeNull();
    expect(untouched.actions).toEqual(['METER_VIEW']); // never rewritten (still the original array)
    expect(JSON.parse(tables.role_inline_policy_statements[0].actions)).toEqual(['METER_EXPORT']);
    expect(tables.role_inline_policy_statements[0].deleted_at).toBeNull();

    expect(tables.resources.find((r) => r.code === 'IMPORT_CENTER')!.deleted_at).toBeTruthy();
    expect(tables.resources.find((r) => r.code === 'METER')!.deleted_at).toBeNull();

    // Non-destructive by construction: only reads and UPDATEs, never DELETE / DROP / TRUNCATE / ALTER / INSERT — and never the meter tables, the attributes or the audit trail.
    expect(issued.every((sql) => /^(SELECT|UPDATE) /.test(sql))).toBe(true);
    expect(issued.some((sql) => /\b(DELETE|DROP|TRUNCATE|ALTER|INSERT)\b/i.test(sql))).toBe(false);
    expect(issued.some((sql) => /\b(master_meters|sub_meters|meter_assignments|meter_external_ids|meter_master_imports|meter_master_records|attributes|audit_logs)\b/i.test(sql))).toBe(false);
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

  it('leaves the resource alone while a live statement still points at it', async () => {
    const tables = establishedDatabase();
    tables.policy_statements.push({ id: 53, resourceId: 19, actions: ['SOME_OTHER_CODE'], deleted_at: null });
    const { runner } = fakeDatabase(tables);

    await migration.up(runner);

    expect(tables.resources.find((r) => r.code === 'IMPORT_CENTER')!.deleted_at).toBeNull(); // still referenced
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

  it('down() re-activates the two actions and un-deletes the resource — it leaves the reserved Import Center screen and sub-module off and does not put the codes back into policies', async () => {
    const tables = establishedDatabase();
    const { runner } = fakeDatabase(tables);
    await migration.up(runner);

    await migration.down(runner);

    expect(tables.sub_modules.find((r) => r.code === 'IMPORT_CENTER')!.isActive).toBe(0);
    expect(tables.screens.find((r) => r.code === 'IMPORT_CENTER')!.isActive).toBe(0);
    expect(tables.sub_modules.find((r) => r.code === 'METER_LIST')!.isActive).toBe(1);
    expect(tables.screens.find((r) => r.code === 'METER_LIST')!.isActive).toBe(1);
    expect(tables.actions.every((r) => r.isActive === 1)).toBe(true);
    expect(tables.resources.every((r) => r.deleted_at === null)).toBe(true);
    expect(JSON.parse(tables.policy_statements[1].actions as unknown as string)).toEqual(['METER_VIEW', 'METER_CREATE']);
  });
});
