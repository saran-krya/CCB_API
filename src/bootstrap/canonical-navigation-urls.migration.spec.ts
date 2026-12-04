import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryRunner } from 'typeorm';
import { CanonicalNavigationUrls1799500000000, NAV_URL_CHANGES, NavTable } from '../migrations-pending/1799500000000-CanonicalNavigationUrls';
import { PMODULES, SCREENS, SUB_MODULES } from './seed-data';

// "Frontend route = database navigation URL = seed URL". The STAGED migration (src/migrations-pending, never run at API start) rewrites the stored url of 74 catalogue rows to the canonical address; seed-data.ts
// seeds the same addresses for fresh installations; the plain SQL scripts in docs/navigation-urls say the same thing for a manual run. This spec keeps the four in step and proves the migration touches nothing
// but those urls — against a small in-memory stand-in for the three tables that answers exactly the statements the migration issues and fails on any other.

type Row = { code: string; url: string | null };
type Tables = Record<NavTable, Row[]>;

const key = (c: { table: NavTable | string; code: string }) => `${c.table}:${c.code}`;
const CANONICAL = /^\/(system|business)\//;
const LEGACY = /^\/(platform|system-admin|meters|communities|properties|units|customers|billing|finance|admin|business-dashboard)(\/|$)/;
/** An old address (the entry URL `/` counts: it was the dashboard's address). */
const OLD = new RegExp(`${LEGACY.source}|^\\/$`);

function fakeDatabase(tables: Tables, withUrlColumns = true) {
  const issued: string[] = [];
  let rowsChanged = 0;
  const normalize = (sql: string) => sql.replace(/`/g, '').replace(/\s+/g, ' ').trim();
  const runner = {
    connection: { options: { database: 'ccb' } },
    query: async (sql: string, params: unknown[] = []): Promise<any> => {
      const text = normalize(sql);
      issued.push(text);
      if (text.startsWith('SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?')) {
        return withUrlColumns && String(params[1]) in tables ? [{ COLUMN_NAME: 'url' }] : [];
      }
      const update = text.match(/^UPDATE (modules|sub_modules|screens) SET url = \? WHERE code = \? AND url <=> \?$/);
      if (update) {
        const [next, code, current] = params as [string, string, string | null];
        let affectedRows = 0;
        for (const row of tables[update[1] as NavTable]) {
          // NULL-safe equality: the row is touched only while it still holds the expected value
          if (row.code === code && row.url === current) {
            row.url = next;
            affectedRows++;
          }
        }
        rowsChanged += affectedRows;
        return { affectedRows };
      }
      throw new Error(`unexpected statement: ${text}`);
    },
  };
  return { runner: runner as unknown as QueryRunner, issued, changed: () => rowsChanged };
}

/** The three tables as the live catalogue holds them BEFORE the migration: every listed row at its old value (`from`), plus rows the migration must leave alone. */
function catalogueBefore(): Tables {
  const tables: Tables = { modules: [], sub_modules: [], screens: [] };
  for (const change of NAV_URL_CHANGES) tables[change.table].push({ code: change.code, url: change.from });
  tables.modules.push({ code: 'PROVIDER_MANAGEMENT', url: '/providers' }, { code: 'SYSTEM_ADMIN', url: null });
  tables.sub_modules.push({ code: 'SETTINGS_PROFILE', url: '/settings/profile' }, { code: 'DEVELOPMENT', url: '/developments' }, { code: 'USER_MANAGEMENT', url: null });
  tables.screens.push({ code: 'SETTINGS_PROFILE', url: '/settings/profile' }, { code: 'PROVIDER', url: '/providers' });
  return tables;
}

const snapshot = (tables: Tables) => JSON.stringify(tables);

describe('the canonical navigation URL mapping', () => {
  it('lists 74 distinct rows (table + code), each once', () => {
    expect(NAV_URL_CHANGES).toHaveLength(74);
    const keys = NAV_URL_CHANGES.map(key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(NAV_URL_CHANGES.filter((c) => !['modules', 'sub_modules', 'screens'].includes(c.table))).toEqual([]);
  });

  it('sends every row to a CANONICAL address — /system/** or /business/** — never to /platform, /system-admin or an old business address', () => {
    expect(NAV_URL_CHANGES.find((c) => c.code === 'DASHBOARD')?.to).toBe('/business/dashboard');
    const offenders = NAV_URL_CHANGES.filter((c) => !CANONICAL.test(c.to) || OLD.test(c.to)).map(key);
    expect(offenders).toEqual([]);
  });

  it('rewrites only OLD addresses (or fills a missing one): no row goes from one canonical address to another', () => {
    const offenders = NAV_URL_CHANGES.filter((c) => c.from !== null && (!OLD.test(c.from) || CANONICAL.test(c.from))).map(key);
    expect(offenders).toEqual([]);
    // the two rows that stored no url at all (Property and Unit hang directly off the Community Management module)
    expect(NAV_URL_CHANGES.filter((c) => c.from === null).map(key).sort()).toEqual(['screens:PROPERTY', 'screens:UNIT']);
  });

  it('leaves the personal /settings/** pages, the structural rows and the retired / inactive rows alone', () => {
    const touched = new Set(NAV_URL_CHANGES.map(key));
    const settings = ['SETTINGS_PROFILE', 'SETTINGS_APPEARANCE', 'SETTINGS_REGIONAL', 'SETTINGS_DISPLAY', 'SETTINGS_NOTIFICATIONS', 'SETTINGS_PASSWORD', 'SETTINGS_SESSIONS', 'SETTINGS_LOGIN_HISTORY'];
    expect(settings.filter((code) => touched.has(`sub_modules:${code}`) || touched.has(`screens:${code}`))).toEqual([]);
    // retired: the Provider Management module and its screens, Development and Phase (a sub-module and a module screen each), the soft-deleted LOV_MASTER module
    const retired = ['modules:PROVIDER_MANAGEMENT', 'modules:LOV_MASTER', 'screens:PROVIDER', 'screens:PROVIDER_ASSIGNMENT', 'sub_modules:DEVELOPMENT', 'sub_modules:PHASE', 'screens:DEVELOPMENT', 'screens:PHASE'];
    expect(retired.filter((k) => touched.has(k))).toEqual([]);
    // structural rows have no url of their own
    const structural = ['modules:SYSTEM_ADMIN', 'modules:BUSINESS_ADMIN', 'sub_modules:USER_MANAGEMENT', 'sub_modules:WORKFLOW', 'sub_modules:TARIFF_APPROVAL'];
    expect(structural.filter((k) => touched.has(k))).toEqual([]);
  });
});

describe('seed-data.ts', () => {
  const seeded: Array<{ table: NavTable; code: string; url: string | undefined }> = [
    ...PMODULES.map((m) => ({ table: 'modules' as const, code: m.code, url: m.url })),
    ...SUB_MODULES.map((s) => ({ table: 'sub_modules' as const, code: s.code, url: s.url })),
    ...SCREENS.map((s) => ({ table: 'screens' as const, code: s.code, url: s.url })),
  ];

  it('seeds only canonical addresses, so a fresh installation (or a later seed run) never brings an old one back', () => {
    const withUrl = seeded.filter((entry) => entry.url);
    expect(withUrl.length).toBeGreaterThan(70);
    const offenders = withUrl.filter((entry) => LEGACY.test(entry.url!) || !/^\/(system|business|settings|profile|administration)\/|^\/$/.test(entry.url!)).map((entry) => `${key(entry)} ${entry.url}`);
    expect(offenders).toEqual([]);
  });

  it('carries, for every row the migration changes and the seed defines, exactly the address the migrated database holds', () => {
    const wanted = new Map(NAV_URL_CHANGES.map((c) => [key(c), c.to]));
    const compared = seeded.filter((entry) => wanted.has(key(entry)));
    // 74 rows, of which the seed defines 64 (the rest exist only in older databases: the platform roles / policies sub-modules, the Community / Property / Unit sub-modules, USER_OVERVIEW, and the Import Center
    // sub-module and screen, which the removal of the Excel meter import took out of the seed)
    expect(compared).toHaveLength(64);
    expect(compared.filter((entry) => entry.url !== wanted.get(key(entry))).map((entry) => `${key(entry)} ${entry.url}`)).toEqual([]);
  });
});

describe('CanonicalNavigationUrls1799500000000', () => {
  it('up(): issues one guarded UPDATE of the url per listed row and nothing else, and every listed row ends up canonical', async () => {
    const tables = catalogueBefore();
    const db = fakeDatabase(tables);
    await new CanonicalNavigationUrls1799500000000().up(db.runner);
    expect(db.issued.filter((q) => q.startsWith('UPDATE'))).toHaveLength(74);
    expect(db.issued.filter((q) => !q.startsWith('UPDATE') && !q.startsWith('SELECT COLUMN_NAME'))).toEqual([]);
    expect(db.changed()).toBe(74);
    expect(NAV_URL_CHANGES.filter((c) => tables[c.table].find((r) => r.code === c.code)?.url !== c.to).map(key)).toEqual([]);
  });

  it('up(): touches no other row — retired, inactive, structural and personal rows keep exactly what they held', async () => {
    const tables = catalogueBefore();
    const untouched = () => JSON.stringify([tables.modules.slice(-2), tables.sub_modules.slice(-3), tables.screens.slice(-2)]);
    const before = untouched();
    await new CanonicalNavigationUrls1799500000000().up(fakeDatabase(tables).runner);
    expect(untouched()).toBe(before);
  });

  it('up() twice: the second run changes nothing (idempotent)', async () => {
    const tables = catalogueBefore();
    const db = fakeDatabase(tables);
    await new CanonicalNavigationUrls1799500000000().up(db.runner);
    const afterFirst = snapshot(tables);
    const changedFirst = db.changed();
    await new CanonicalNavigationUrls1799500000000().up(db.runner);
    expect(snapshot(tables)).toBe(afterFirst);
    expect(db.changed()).toBe(changedFirst);
  });

  it('down(): restores every listed row to its original value, exactly (up then down is the identity), and only where it still holds the canonical one', async () => {
    const tables = catalogueBefore();
    const original = snapshot(tables);
    const db = fakeDatabase(tables);
    const migration = new CanonicalNavigationUrls1799500000000();
    await migration.up(db.runner);
    // a row somebody changed by hand in the meantime is not put back to anything
    const edited = tables.screens.find((r) => r.code === 'USER_LIST')!;
    edited.url = '/somewhere/else';
    await migration.down(db.runner);
    expect(edited.url).toBe('/somewhere/else');
    edited.url = '/system-admin/users';
    expect(snapshot(tables)).toBe(original);
  });

  it('a row that is not in the database (seeded from a newer seed) or already holds another value is simply skipped', async () => {
    const tables: Tables = { modules: [], sub_modules: [{ code: 'METER_LIST', url: '/meters-custom' }], screens: [] };
    const db = fakeDatabase(tables);
    await new CanonicalNavigationUrls1799500000000().up(db.runner);
    expect(db.changed()).toBe(0);
    expect(tables.sub_modules[0].url).toBe('/meters-custom');
  });

  it('a database with no navigation tables yet (cold start, before the baseline migration builds them) is left untouched', async () => {
    const db = fakeDatabase({ modules: [], sub_modules: [], screens: [] }, false);
    await new CanonicalNavigationUrls1799500000000().up(db.runner);
    expect(db.issued.filter((q) => q.startsWith('UPDATE'))).toEqual([]);
  });
});

describe('the plain SQL scripts in docs/navigation-urls', () => {
  const read = (name: string) => readFileSync(join(__dirname, '..', '..', 'docs', 'navigation-urls', name), 'utf8');
  // `SET url = '…'` or `SET url = NULL` (the rollback of a fill), guarded by `url = '…'` or `url IS NULL` (the fill itself)
  const updates = (sql: string) =>
    [...sql.matchAll(/^UPDATE `(\w+)` SET `url` = (?:'([^']*)'|(NULL)) WHERE `code` = '(\w+)' AND `url` (?:= '([^']*)'|IS NULL);/gm)].map((m) => ({ table: m[1], to: m[3] ? null : m[2], code: m[4], current: m[5] ?? null }));

  it("UP contains exactly the migration's UPDATEs: same rows, same expected old value, same canonical address", () => {
    const fromSql = updates(read('canonical-navigation-urls.up.sql')).map((u) => `${u.table}|${u.code}|${u.current}|${u.to}`).sort();
    const fromMigration = NAV_URL_CHANGES.map((c) => `${c.table}|${c.code}|${c.from}|${c.to}`).sort();
    expect(fromSql).toHaveLength(74);
    expect(fromSql).toEqual(fromMigration);
  });

  it('DOWN is its exact inverse', () => {
    const fromSql = updates(read('canonical-navigation-urls.down.sql')).map((u) => `${u.table}|${u.code}|${u.current}|${u.to}`).sort();
    const inverse = NAV_URL_CHANGES.map((c) => `${c.table}|${c.code}|${c.to}|${c.from}`).sort();
    expect(fromSql).toEqual(inverse);
  });

  it('neither script deletes, inserts or alters anything: only UPDATEs of the url column inside a transaction that is left for the reviewer to COMMIT', () => {
    for (const name of ['canonical-navigation-urls.up.sql', 'canonical-navigation-urls.down.sql']) {
      const sql = read(name)
        .split('\n')
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n');
      expect(sql).not.toMatch(/\b(DELETE|INSERT|ALTER|DROP|TRUNCATE|CREATE)\b/i);
      expect(sql).toMatch(/START TRANSACTION;/);
      expect(sql).not.toMatch(/^\s*COMMIT;/m);
    }
  });
});
