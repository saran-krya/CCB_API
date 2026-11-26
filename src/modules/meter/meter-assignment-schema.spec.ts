import * as fs from 'fs';
import * as path from 'path';
import { getMetadataArgsStorage } from 'typeorm';
import { CreateMeterAssignments1798800000000 as Migration } from '../../migrations/1798800000000-CreateMeterAssignments';
import { MeterAssignment } from './entities/meter-assignment.entity';
import { OPEN_SUB_METER_KEY_EXPRESSION, OPEN_UNIT_KEY_EXPRESSION } from './meter-assignment.constants';

/**
 * `meter_assignments` carries the "no overlapping active assignments" rule in two generated columns + unique indexes. TypeORM's schema sync (ON by
 * default on a developer machine, run after the migrations at every start) drops an unmapped generated column together with its index, and
 * fails to load a table whose generated column it cannot find in `typeorm_metadata` — the trap that crash-looped the API for the cooling agreements.
 * These specs keep the entity, the migration and the registered text saying the same thing, and pin what the migration does to a database.
 *
 * (Specs must not live in `src/migrations`: TypeORM loads every file there as a migration.)
 */
describe('meter_assignments schema', () => {
  const storage = getMetadataArgsStorage();

  describe('the entity maps what the migration creates', () => {
    it.each([
      ['openUnitKey', 'open_unit_key', OPEN_UNIT_KEY_EXPRESSION],
      ['openSubMeterKey', 'open_sub_meter_key', OPEN_SUB_METER_KEY_EXPRESSION],
    ])('%s is a VIRTUAL generated column the application never selects, inserts or updates', (property, name, expression) => {
      const column = storage.columns.find((c) => c.target === MeterAssignment && c.propertyName === property);
      expect(column?.options).toMatchObject({
        name,
        type: 'int',
        nullable: true,
        generatedType: 'VIRTUAL',
        asExpression: expression,
        select: false,
        insert: false,
        update: false,
      });
    });

    it('keeps both unique indexes: one open assignment per unit, one open assignment per meter', () => {
      const unit = storage.indices.find((i) => i.target === MeterAssignment && i.name === 'UQ_ma_open_unit');
      const meter = storage.indices.find((i) => i.target === MeterAssignment && i.name === 'UQ_ma_open_sub_meter');
      expect(unit?.unique).toBe(true);
      expect(unit?.columns).toEqual(['openUnitKey']);
      expect(meter?.unique).toBe(true);
      expect(meter?.columns).toEqual(['openSubMeterKey']);
    });

    it('names its foreign keys as the migration does (no ON DELETE action: nothing a history row points at may be deleted)', () => {
      const names = new Map(
        storage.joinColumns.filter((j) => j.target === MeterAssignment).map((j) => [j.propertyName, j.foreignKeyConstraintName]),
      );
      expect(names.get('subMeter')).toBe('FK_ma_sub_meter');
      expect(names.get('unit')).toBe('FK_ma_unit');
      expect(names.get('assignedByUser')).toBe('FK_ma_assigned_by');
      expect(names.get('endedByUser')).toBe('FK_ma_ended_by');
      for (const relation of storage.relations.filter((r) => r.target === MeterAssignment)) expect(relation.options.onDelete).toBeUndefined();
    });
  });

  it('the entity constants and the migration carry identical expressions, and the migration writes them into the table', () => {
    expect(Migration.OPEN_UNIT_KEY_EXPRESSION).toBe(OPEN_UNIT_KEY_EXPRESSION);
    expect(Migration.OPEN_SUB_METER_KEY_EXPRESSION).toBe(OPEN_SUB_METER_KEY_EXPRESSION);
    const source = fs
      .readFileSync(path.join(__dirname, '../../migrations/1798800000000-CreateMeterAssignments.ts'), 'utf8')
      .replace(/\r\n/g, '\n')
      .replace(/\\`/g, '`');
    expect(source).toContain('`open_unit_key` int GENERATED ALWAYS AS (${CreateMeterAssignments1798800000000.OPEN_UNIT_KEY_EXPRESSION}) VIRTUAL');
    expect(source).toContain('`open_sub_meter_key` int GENERATED ALWAYS AS (${CreateMeterAssignments1798800000000.OPEN_SUB_METER_KEY_EXPRESSION}) VIRTUAL');
    expect(source).toContain('UNIQUE INDEX `UQ_ma_open_unit` (`open_unit_key`)');
    expect(source).toContain('UNIQUE INDEX `UQ_ma_open_sub_meter` (`open_sub_meter_key`)');
  });

  describe('the migration', () => {
    interface State {
      tables: string[];
      foreignKeyColumns: string[];
      registered: string[];
      rows?: number;
    }

    /** Answers the migration's existence checks from `state` and records every statement that would change the database. */
    function fakeRunner(state: State) {
      const writes: Array<{ sql: string; params: unknown[] }> = [];
      const runner = {
        query: async (sql: string, params: unknown[] = []): Promise<Array<Record<string, number>>> => {
          const text = sql.replace(/\s+/g, ' ').trim();
          if (text.includes('FROM information_schema.TABLES')) return [{ cnt: Number(state.tables.includes(String(params[0]))) }];
          if (text.includes('FROM information_schema.KEY_COLUMN_USAGE')) return [{ cnt: Number(state.foreignKeyColumns.includes(String(params[1]))) }];
          if (text.startsWith('SELECT COUNT(*) AS cnt FROM `typeorm_metadata` WHERE')) return [{ cnt: Number(state.registered.includes(String(params[2]))) }];
          if (text.startsWith('SELECT COUNT(*) AS row_count FROM `meter_assignments`')) return [{ row_count: state.rows ?? 0 }];
          writes.push({ sql: text, params });
          return [];
        },
      };
      return { runner: runner as never, writes };
    }
    const migration = new Migration();
    const kinds = (writes: Array<{ sql: string }>) => writes.map((w) => w.sql.split(' ').slice(0, 2).join(' '));

    it('on a real database: creates the table, registers both generated columns, adds four foreign keys and back-fills', async () => {
      const { runner, writes } = fakeRunner({ tables: ['sub_meters', 'units', 'typeorm_metadata'], foreignKeyColumns: [], registered: [] });
      await migration.up(runner);

      expect(kinds(writes)).toEqual([
        'CREATE TABLE',
        'INSERT INTO',
        'INSERT INTO',
        'ALTER TABLE',
        'ALTER TABLE',
        'ALTER TABLE',
        'ALTER TABLE',
        'INSERT INTO',
      ]);
      expect(writes[1].params).toEqual(['GENERATED_COLUMN', 'meter_assignments', 'open_unit_key', OPEN_UNIT_KEY_EXPRESSION]);
      expect(writes[2].params).toEqual(['GENERATED_COLUMN', 'meter_assignments', 'open_sub_meter_key', OPEN_SUB_METER_KEY_EXPRESSION]);
      expect(writes.slice(3, 7).map((w) => /ADD CONSTRAINT `(FK_ma_\w+)` FOREIGN KEY \(`(\w+)`\) REFERENCES `(\w+)`/.exec(w.sql)?.slice(1))).toEqual([
        ['FK_ma_sub_meter', 'sub_meter_id', 'sub_meters'],
        ['FK_ma_unit', 'unit_id', 'units'],
        ['FK_ma_assigned_by', 'assigned_by_id', 'users'],
        ['FK_ma_ended_by', 'ended_by_id', 'users'],
      ]);
    });

    it('the back-fill maps only live, mapped meters, starts no later than today, never doubles up, and leaves every other table alone', async () => {
      const { runner, writes } = fakeRunner({ tables: ['sub_meters', 'units', 'typeorm_metadata'], foreignKeyColumns: [], registered: [] });
      await migration.up(runner);
      const backfill = writes[writes.length - 1].sql;

      expect(backfill).toMatch(/^INSERT INTO `meter_assignments`/);
      expect(backfill).toContain('FROM sub_meters s WHERE s.unit_id IS NOT NULL AND s.deleted_at IS NULL');
      expect(backfill).toContain('NOT EXISTS (SELECT 1 FROM meter_assignments a WHERE a.sub_meter_id = s.id)');
      expect(backfill).toContain('COALESCE(s.installation_date, DATE(s.created_at))');
      expect(backfill).toContain('MIN(r.reading_date)'); // every reading already on file falls inside its window
      expect(backfill).toContain('CURDATE()'); // a mistyped future installation date must not hide today's readings
      // additive: the only table written to is meter_assignments (+ TypeORM's own metadata table)
      for (const w of writes) expect(w.sql).toMatch(/meter_assignments|typeorm_metadata/);
    });

    it('is a no-op on a re-run: the table, the registrations and the foreign keys are there, so only the guarded back-fill runs', async () => {
      const { runner, writes } = fakeRunner({
        tables: ['meter_assignments', 'sub_meters', 'units', 'typeorm_metadata'],
        foreignKeyColumns: ['sub_meter_id', 'unit_id', 'assigned_by_id', 'ended_by_id'],
        registered: ['open_unit_key', 'open_sub_meter_key'],
      });
      await migration.up(runner);

      expect(kinds(writes)).toEqual(['INSERT INTO']);
      expect(writes[0].sql).toContain('NOT EXISTS');
    });

    it('also tolerates a developer database where schema sync already created the table from the entity', async () => {
      const { runner, writes } = fakeRunner({
        tables: ['meter_assignments', 'sub_meters', 'units', 'typeorm_metadata'],
        foreignKeyColumns: ['sub_meter_id', 'unit_id', 'assigned_by_id', 'ended_by_id'],
        registered: [],
      });
      await migration.up(runner);

      expect(kinds(writes)).toEqual(['INSERT INTO', 'INSERT INTO', 'INSERT INTO']); // the two registrations, then the back-fill
    });

    it('on a brand-new empty database creates the table and registers the columns but skips the foreign keys and the back-fill', async () => {
      const { runner, writes } = fakeRunner({ tables: [], foreignKeyColumns: [], registered: [] });
      await migration.up(runner);

      expect(kinds(writes)).toEqual(['CREATE TABLE', 'CREATE TABLE', 'INSERT INTO', 'INSERT INTO']); // table, TypeORM's metadata table, 2 rows
    });

    it('down refuses to drop the table once it holds history', async () => {
      const { runner, writes } = fakeRunner({ tables: ['meter_assignments', 'typeorm_metadata'], foreignKeyColumns: [], registered: [], rows: 3 });
      await expect(migration.down(runner)).rejects.toThrow(/Refusing to drop meter_assignments: 3 row\(s\) exist/);
      expect(writes).toEqual([]);
    });

    it('down drops an empty table and its registrations', async () => {
      const { runner, writes } = fakeRunner({ tables: ['meter_assignments', 'typeorm_metadata'], foreignKeyColumns: [], registered: [], rows: 0 });
      await migration.down(runner);
      expect(kinds(writes)).toEqual(['DROP TABLE', 'DELETE FROM']);
    });
  });
});
