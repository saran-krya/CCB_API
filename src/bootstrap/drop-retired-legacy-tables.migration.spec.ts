import { QueryRunner } from 'typeorm';
import { DropRetiredLegacyTables1799910000000 } from '../migrations/1799910000000-DropRetiredLegacyTables';

// 1799910000000 drops the 13 tables nothing uses any more. It is the destructive half of the legacy-table retirement, so these tests pin what keeps it safe: every
// precondition is checked before the first change, the order respects the foreign keys (the stand-in database refuses to drop a table another table still references,
// as MySQL does), nothing is cascaded or force-dropped, a re-run is harmless, and down() brings the structure back. Run against a small in-memory stand-in.

type Row = Record<string, any>;
interface Fk {
  name: string;
  table: string;
  column: string;
  ref: string;
}
interface World {
  tables: Record<string, Row[]>;
  columns: Record<string, string[]>;
  fks: Fk[];
  enums: Record<string, string>;
}

const RETIRED = [
  'user_invitations', 'organizations', 'subscription_plans', 'user_categories', 'user_types',
  'providers', 'provider_roles', 'provider_assignments', 'csp_assignment_settings',
  'cooling_service_agreements', 'cooling_service_agreement_history', 'developments', 'phases',
];
const FIVE = "enum('communities','properties','units','master_meters','sub_meters')";
const SEVEN = "enum('communities','developments','phases','properties','units','master_meters','sub_meters')";
const META = (table: string, name: string) => ({ type: 'GENERATED_COLUMN', table, name });
const CHANGE = /^(ALTER|DROP|DELETE|INSERT|CREATE|UPDATE) /;

function establishedWorld(): World {
  return {
    tables: {
      // what stays
      communities: [{ id: 1 }, { id: 2 }],
      properties: [{ id: 1, phase_id: null }, { id: 2, phase_id: null }],
      units: [{ id: 1 }],
      users: [{ id: 1 }],
      master_meters: [{ id: 1 }],
      sub_meters: [],
      meter_assignments: [],
      entity_source_mappings: [{ id: 1, entity_type: 'units' }],
      sync_record_results: [{ id: 1, entity_type: 'properties' }],
      integration_sources: [{ id: 1, supported_entities: ['communities', 'properties', 'units'] }],
      typeorm_metadata: [META('cooling_service_agreements', 'active_unit_key'), META('meter_assignments', 'open_unit_key'), META('meter_assignments', 'open_sub_meter_key')],
      // what goes
      user_invitations: [],
      organizations: [{ id: 1, code: 'INTERNAL-DEMO' }],
      subscription_plans: [],
      user_categories: [],
      user_types: [],
      providers: [],
      provider_roles: [],
      provider_assignments: [],
      csp_assignment_settings: [{ id: 1, mode: 'SINGLE' }],
      cooling_service_agreements: [],
      cooling_service_agreement_history: [],
      developments: [],
      phases: [],
    },
    columns: { properties: ['id', 'phase_id'], integration_sources: ['id', 'supported_entities'] },
    fks: [
      { name: 'FK_ui_org', table: 'user_invitations', column: 'organization_id', ref: 'organizations' },
      { name: 'FK_ui_user', table: 'user_invitations', column: 'user_id', ref: 'users' },
      { name: 'FK_org_plan', table: 'organizations', column: 'subscription_plan_id', ref: 'subscription_plans' },
      { name: 'FK_pr_provider', table: 'provider_roles', column: 'provider_id', ref: 'providers' },
      { name: 'FK_pa_provider', table: 'provider_assignments', column: 'provider_id', ref: 'providers' },
      { name: 'FK_pa_community', table: 'provider_assignments', column: 'community_id', ref: 'communities' },
      { name: 'FK_dev_community', table: 'developments', column: 'community_id', ref: 'communities' },
      { name: 'FK_phase_dev', table: 'phases', column: 'development_id', ref: 'developments' },
      { name: 'FK_97d2c07529f3813dbac8c10c488', table: 'properties', column: 'phase_id', ref: 'phases' },
      { name: 'FK_csa_unit', table: 'cooling_service_agreements', column: 'unit_id', ref: 'units' },
      { name: 'FK_csah_agreement', table: 'cooling_service_agreement_history', column: 'agreement_id', ref: 'cooling_service_agreements' },
      // live and unrelated
      { name: 'FK_prop_community', table: 'properties', column: 'community_id', ref: 'communities' },
      { name: 'FK_unit_property', table: 'units', column: 'property_id', ref: 'properties' },
    ],
    enums: { entity_source_mappings: SEVEN, sync_record_results: SEVEN },
  };
}

function fakeDatabase(world: World, options: { failOnDrop?: string; ignoreDrop?: string } = {}) {
  const issued: string[] = [];
  const present = (table: string) => table in world.tables;
  const rowsWhere = (table: string, clause: string): Row[] => {
    const rows = world.tables[table] ?? [];
    switch (clause) {
      case '1 = 1':
        return rows;
      case "code = 'INTERNAL-DEMO'":
        return rows.filter((r) => r.code === 'INTERNAL-DEMO');
      case "mode = 'SINGLE'":
        return rows.filter((r) => r.mode === 'SINGLE');
      case 'phase_id IS NOT NULL':
        return rows.filter((r) => r.phase_id != null);
      case "entity_type IN ('developments', 'phases')":
        return rows.filter((r) => ['developments', 'phases'].includes(r.entity_type));
      case `JSON_OVERLAPS(supported_entities, CAST('["developments","phases"]' AS JSON))`:
        return rows.filter((r) => (r.supported_entities ?? []).some((e: string) => ['developments', 'phases'].includes(e)));
      case "`type` = 'GENERATED_COLUMN' AND `table` = 'meter_assignments'":
        return rows.filter((r) => r.type === 'GENERATED_COLUMN' && r.table === 'meter_assignments');
      case "`table` = 'cooling_service_agreements'":
        return rows.filter((r) => r.table === 'cooling_service_agreements');
      default:
        throw new Error(`The stand-in does not know the WHERE clause: ${clause}`);
    }
  };
  const runner = {
    hasTable: async (table: string) => present(table),
    hasColumn: async (table: string, column: string) => (world.columns[table] ?? []).includes(column),
    query: async (sql: string, params: any[] = []): Promise<any> => {
      const text = sql.replace(/\s+/g, ' ').trim();
      issued.push(text);
      let m: RegExpMatchArray | null;

      if ((m = text.match(/^SELECT COUNT\(\*\) AS n FROM `(\w+)` WHERE (.+)$/))) return [{ n: String(rowsWhere(m[1], m[2]).length) }];
      if (text.startsWith('SELECT TABLE_NAME AS child, COLUMN_NAME AS col, REFERENCED_TABLE_NAME AS parent FROM information_schema.KEY_COLUMN_USAGE')) {
        return world.fks.filter((f) => (params[0] as string[]).includes(f.ref)).map((f) => ({ child: f.table, col: f.column, parent: f.ref }));
      }
      if (text.includes('FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND (TABLE_NAME IN (?) OR REFERENCED_TABLE_NAME IN (?))')) {
        return [{ n: String(world.fks.filter((f) => (params[0] as string[]).includes(f.table) || (params[1] as string[]).includes(f.ref)).length) }];
      }
      if (text === 'SELECT COUNT(*) AS n FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()') return [{ n: String(world.fks.length) }];
      if (text.startsWith('SELECT COLUMN_TYPE AS columnType FROM information_schema.COLUMNS')) return params[0] in world.enums ? [{ columnType: world.enums[params[0]] }] : [];
      if ((m = text.match(/^ALTER TABLE `(\w+)` MODIFY COLUMN `entity_type` ENUM\(([^)]*)\) NOT NULL$/))) {
        world.enums[m[1]] = `enum(${m[2]})`;
        return undefined;
      }
      if (text.startsWith("SELECT CONSTRAINT_NAME AS name FROM information_schema.KEY_COLUMN_USAGE") && text.includes("TABLE_NAME = 'properties' AND COLUMN_NAME = 'phase_id'")) {
        return world.fks.filter((f) => f.table === 'properties' && f.column === 'phase_id').map((f) => ({ name: f.name }));
      }
      if ((m = text.match(/^ALTER TABLE `properties` DROP FOREIGN KEY `(\w+)`$/))) {
        world.fks = world.fks.filter((f) => f.name !== m![1]);
        return undefined;
      }
      if (text === 'ALTER TABLE `properties` DROP COLUMN `phase_id`') {
        if (world.fks.some((f) => f.table === 'properties' && f.column === 'phase_id')) throw new Error("Cannot drop column 'phase_id': needed in a foreign key constraint");
        world.columns.properties = world.columns.properties.filter((c) => c !== 'phase_id');
        for (const row of world.tables.properties) delete row.phase_id;
        return undefined;
      }
      if ((m = text.match(/^DROP TABLE `(\w+)`$/))) {
        const table = m[1];
        if (options.failOnDrop === table) throw new Error(`simulated failure while dropping ${table}`);
        if (options.ignoreDrop === table) return undefined; // a table that silently stays
        const referencing = world.fks.find((f) => f.ref === table && f.table !== table && present(f.table));
        if (referencing) throw new Error(`Cannot drop table '${table}' referenced by a foreign key constraint of ${referencing.table}`);
        delete world.tables[table];
        world.fks = world.fks.filter((f) => f.table !== table);
        return undefined;
      }
      if (text === "DELETE FROM `typeorm_metadata` WHERE `type` = 'GENERATED_COLUMN' AND `table` = 'cooling_service_agreements'") {
        world.tables.typeorm_metadata = world.tables.typeorm_metadata.filter((r) => !(r.type === 'GENERATED_COLUMN' && r.table === 'cooling_service_agreements'));
        return undefined;
      }
      if (text.startsWith('SELECT TABLE_NAME AS name FROM information_schema.TABLES')) return (params[0] as string[]).filter(present).map((name) => ({ name }));

      // down(): the structure comes back, parents first (a foreign key to a table that does not exist yet is an error, as in MySQL)
      if ((m = text.match(/^CREATE TABLE `(\w+)` \(/))) {
        const table = m[1];
        for (const key of text.matchAll(/CONSTRAINT `(\w+)` FOREIGN KEY \(`(\w+)`\) REFERENCES `(\w+)`/g)) {
          if (key[3] !== table && !present(key[3])) throw new Error(`Cannot create ${table}: the referenced table ${key[3]} does not exist yet`);
          world.fks.push({ name: key[1], table, column: key[2], ref: key[3] });
        }
        world.tables[table] = [];
        return undefined;
      }
      if ((m = text.match(/^INSERT INTO `(\w+)` SET /))) {
        world.tables[m[1]].push({ id: 1, code: (text.match(/`code` = '([^']*)'/) ?? [])[1], mode: (text.match(/`mode` = '([^']*)'/) ?? [])[1] });
        return undefined;
      }
      if ((m = text.match(/^ALTER TABLE `properties` ADD COLUMN `phase_id` int DEFAULT NULL, ADD CONSTRAINT `(\w+)` FOREIGN KEY \(`phase_id`\) REFERENCES `phases` \(`id`\)$/))) {
        if (!present('phases')) throw new Error('Cannot add the foreign key: phases does not exist yet');
        world.columns.properties.push('phase_id');
        for (const row of world.tables.properties) row.phase_id = null;
        world.fks.push({ name: m[1], table: 'properties', column: 'phase_id', ref: 'phases' });
        return undefined;
      }
      if (text.startsWith('INSERT INTO `typeorm_metadata`')) {
        if (!world.tables.typeorm_metadata.some((r) => r.table === 'cooling_service_agreements')) world.tables.typeorm_metadata.push(META('cooling_service_agreements', 'active_unit_key'));
        return undefined;
      }
      throw new Error(`The migration issued a statement this test does not expect: ${text}`);
    },
  };
  return { runner: runner as unknown as QueryRunner, issued };
}

describe('DropRetiredLegacyTables1799910000000', () => {
  const migration = new DropRetiredLegacyTables1799910000000();

  it('drops the 13 tables children-first, shrinks the ENUMs, drops properties.phase_id before phases, and deletes exactly one metadata row', async () => {
    const world = establishedWorld();
    const { runner, issued } = fakeDatabase(world);

    await migration.up(runner);

    for (const table of RETIRED) expect(table in world.tables).toBe(false);
    expect(world.columns.properties).toEqual(['id']);
    expect(world.enums).toEqual({ entity_source_mappings: FIVE, sync_record_results: FIVE });
    expect(world.tables.typeorm_metadata.map((r) => `${r.table}.${r.name}`)).toEqual(['meter_assignments.open_unit_key', 'meter_assignments.open_sub_meter_key']);
    expect(world.fks.map((f) => f.name)).toEqual(['FK_prop_community', 'FK_unit_property']);
    expect([world.tables.communities.length, world.tables.properties.length, world.tables.units.length, world.tables.master_meters.length]).toEqual([2, 2, 1, 1]);

    // Children first inside every chain (the stand-in would have refused otherwise — this pins the order itself).
    const dropped = issued.filter((sql) => sql.startsWith('DROP TABLE')).map((sql) => sql.match(/`(\w+)`/)![1]);
    expect(dropped).toHaveLength(13);
    const before = (child: string, parent: string) => expect(dropped.indexOf(child)).toBeLessThan(dropped.indexOf(parent));
    before('user_invitations', 'organizations');
    before('organizations', 'subscription_plans');
    before('provider_assignments', 'providers');
    before('provider_roles', 'providers');
    before('cooling_service_agreement_history', 'cooling_service_agreements');
    before('phases', 'developments');
    const position = (needle: string) => issued.findIndex((sql) => sql.includes(needle));
    expect(position('DROP FOREIGN KEY')).toBeLessThan(position('DROP COLUMN `phase_id`'));
    expect(position('DROP COLUMN `phase_id`')).toBeLessThan(position('DROP TABLE `phases`'));

    // Nothing cascaded, nothing forced, nothing truncated; the only DELETE is the one orphaned metadata row.
    expect(issued.some((sql) => /CASCADE|FOREIGN_KEY_CHECKS|TRUNCATE/i.test(sql))).toBe(false);
    expect(issued.filter((sql) => /^DELETE /.test(sql))).toEqual(["DELETE FROM `typeorm_metadata` WHERE `type` = 'GENERATED_COLUMN' AND `table` = 'cooling_service_agreements'"]);
  });

  const refusals: [string, (world: World) => void, RegExp][] = [
    ['a row in providers', (w) => w.tables.providers.push({ id: 1 }), /providers holds rows/],
    ['a row in developments', (w) => w.tables.developments.push({ id: 1 }), /developments holds rows/],
    ['a row in cooling_service_agreements', (w) => w.tables.cooling_service_agreements.push({ id: 1 }), /cooling_service_agreements holds rows/],
    ['an organization other than the demo seed', (w) => (w.tables.organizations[0].code = 'ACME'), /organizations holds something other/],
    ['a changed CSP assignment policy', (w) => (w.tables.csp_assignment_settings[0].mode = 'MULTIPLE'), /csp_assignment_settings holds something other/],
    ['a property that still has a phase', (w) => (w.tables.properties[0].phase_id = 7), /a property still has a phase/],
    ['a sync row of a retired entity type', (w) => (w.tables.entity_source_mappings[0].entity_type = 'phases'), /entity_source_mappings holds 1 developments \/ phases row/],
    ['an integration source that still lists a retired type (the data migration has not run)', (w) => w.tables.integration_sources[0].supported_entities.push('phases'), /has not run/],
    ['a live table with a foreign key into a retired one', (w) => w.fks.push({ name: 'FK_x', table: 'bills', column: 'provider_id', ref: 'providers' }), /bills\.provider_id references providers/],
    ['a missing meter_assignments generated-column row', (w) => (w.tables.typeorm_metadata = w.tables.typeorm_metadata.filter((r) => r.name !== 'open_unit_key')), /expected the 2 meter_assignments generated-column rows/],
  ];
  it.each(refusals)('refuses — and changes nothing — when there is %s', async (_label, arrange, message) => {
    const world = establishedWorld();
    arrange(world);
    const { runner, issued } = fakeDatabase(world);

    await expect(migration.up(runner)).rejects.toThrow(message);
    await expect(migration.up(runner)).rejects.toThrow(/Refusing to drop the retired tables — nothing was changed/);

    expect(issued.filter((sql) => CHANGE.test(sql))).toEqual([]);
    for (const table of RETIRED) expect(table in world.tables).toBe(true);
  });

  it('is idempotent: a second run issues no change statement', async () => {
    const world = establishedWorld();
    const { runner, issued } = fakeDatabase(world);
    await migration.up(runner);

    issued.length = 0;
    await migration.up(runner);

    expect(issued.filter((sql) => CHANGE.test(sql))).toEqual([]);
  });

  it('can be re-run after a failure part-way, and then completes', async () => {
    const world = establishedWorld();
    await expect(migration.up(fakeDatabase(world, { failOnDrop: 'providers' }).runner)).rejects.toThrow(/simulated failure while dropping providers/);
    expect('providers' in world.tables).toBe(true); // the failed step and everything after it never ran
    expect('phases' in world.tables).toBe(false); // what ran before it stays done

    await migration.up(fakeDatabase(world).runner);

    for (const table of RETIRED) expect(table in world.tables).toBe(false);
    expect(world.columns.properties).toEqual(['id']);
  });

  it('throws when the database does not end up as expected (a table that silently stayed)', async () => {
    const world = establishedWorld();
    await expect(migration.up(fakeDatabase(world, { ignoreDrop: 'user_types' }).runner)).rejects.toThrow(/Post-check FAILED: still present: user_types/);
  });

  it('down() recreates the structure parents-first, puts the two default rows back and re-expands the ENUMs — and up() works again from there', async () => {
    const world = establishedWorld();
    const { runner } = fakeDatabase(world);
    await migration.up(runner);

    await migration.down(runner);

    for (const table of RETIRED) expect(table in world.tables).toBe(true);
    expect(world.tables.organizations).toHaveLength(1);
    expect(world.tables.organizations[0].code).toBe('INTERNAL-DEMO');
    expect(world.tables.csp_assignment_settings).toHaveLength(1);
    expect(world.tables.csp_assignment_settings[0].mode).toBe('SINGLE');
    expect(world.columns.properties).toContain('phase_id');
    expect(world.fks.some((f) => f.table === 'properties' && f.column === 'phase_id' && f.ref === 'phases')).toBe(true);
    expect(world.enums).toEqual({ entity_source_mappings: SEVEN, sync_record_results: SEVEN });
    expect(world.tables.typeorm_metadata.filter((r) => r.table === 'cooling_service_agreements')).toHaveLength(1);

    await migration.up(runner);
    for (const table of RETIRED) expect(table in world.tables).toBe(false);
  });
});
