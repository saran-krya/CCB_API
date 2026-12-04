import * as fs from 'fs';
import * as path from 'path';
import { getMetadataArgsStorage } from 'typeorm';
import { MeterInventoryIntegrity1799950000000 as Migration } from '../../migrations-pending/1799950000000-MeterInventoryIntegrity';
import { MasterMeter } from './entities/master-meter.entity';
import { SubMeter } from './entities/sub-meter.entity';
import { EntitySourceMapping } from '../integration/entities/entity-source-mapping.entity';
import { MeterSyncReview } from '../integration/entities/meter-sync-review.entity';
import { SyncFailedRecord } from '../integration/entities/sync-failed-record.entity';
import { SERIAL_KEY_EXPRESSION } from './meter-serial.util';

/**
 * Two guarantees live in the database, not in the code: a serial number is one meter whatever its spelling (a generated `serial_key` with a UNIQUE index on each meter table), and a source's version of a
 * record is kept to the microsecond (`datetime(6)`). TypeORM's schema sync (ON by default on a developer machine) drops an unmapped generated column together with its index, and fails to load a table whose
 * generated column it cannot find in `typeorm_metadata`. These specs keep the entities, the migration and the registered text saying the same thing, and pin what the migration does to a database.
 *
 * (A spec must not live in `src/migrations`: TypeORM loads every file there as a migration. The migration itself is STAGED in `src/migrations-pending` until it is approved for a database.)
 */
describe('meter inventory integrity schema', () => {
  const storage = getMetadataArgsStorage();

  describe('the entities map what the migration creates', () => {
    it.each([
      [MasterMeter, 'master_meters', 'UQ_master_meters_serial_key', 'UQ_master_meters_serial_number'],
      [SubMeter, 'sub_meters', 'UQ_sub_meters_serial_key', 'UQ_sub_meters_serial_number'],
    ])('%p: serial_key is a VIRTUAL generated column the application never selects, inserts or updates, with a UNIQUE index — and the plain unique index on the serial number stays', (entity, _table, keyIndex, plainIndex) => {
      const column = storage.columns.find((c) => c.target === entity && c.propertyName === 'serialKey');
      expect(column?.options).toMatchObject({
        name: 'serial_key',
        type: 'varchar',
        length: 100,
        nullable: true,
        generatedType: 'VIRTUAL',
        asExpression: SERIAL_KEY_EXPRESSION,
        select: false,
        insert: false,
        update: false,
      });
      const guard = storage.indices.find((i) => i.target === entity && i.name === keyIndex);
      expect(guard?.unique).toBe(true);
      expect(guard?.columns).toEqual(['serialKey']);
      // nothing is weakened: the original unique index on the serial number itself is still declared
      const plain = storage.indices.find((i) => i.target === entity && i.name === plainIndex);
      expect(plain?.unique).toBe(true);
      expect(plain?.columns).toEqual(['serialNumber']);
    });

    it.each([
      [EntitySourceMapping, 'entity_source_mappings'],
      [MeterSyncReview, 'meter_sync_reviews'],
      [SyncFailedRecord, 'sync_failed_records'],
    ])('%p keeps a source version to the microsecond', (entity, table) => {
      const column = storage.columns.find((c) => c.target === entity && c.propertyName === 'externalUpdatedAt');
      expect(column?.options).toMatchObject({ name: 'external_updated_at', type: 'datetime', precision: 6, nullable: true });
      expect(Migration.VERSION_COLUMNS).toContainEqual([table, 'external_updated_at']);
    });
  });

  it('the entity constant and the migration carry identical expressions, and the migration writes them into the table', () => {
    expect(Migration.SERIAL_KEY_EXPRESSION).toBe(SERIAL_KEY_EXPRESSION);
    const source = fs
      .readFileSync(path.join(__dirname, '../../migrations-pending/1799950000000-MeterInventoryIntegrity.ts'), 'utf8')
      .replace(/\r\n/g, '\n')
      .replace(/\\`/g, '`');
    expect(source).toContain('ADD COLUMN `serial_key` varchar(100) GENERATED ALWAYS AS (${MeterInventoryIntegrity1799950000000.SERIAL_KEY_EXPRESSION}) VIRTUAL');
    expect(source).toContain('CREATE UNIQUE INDEX `${index}` ON `${table}` (`serial_key`)');
    expect(Migration.GUARDED_TABLES).toEqual([
      ['master_meters', 'UQ_master_meters_serial_key'],
      ['sub_meters', 'UQ_sub_meters_serial_key'],
    ]);
  });

  describe('the migration', () => {
    interface State {
      tables: string[];
      columns: string[]; // `table.column`
      indexes: string[]; // `table.index`
      registered: string[]; // table names whose serial_key is in typeorm_metadata
      versionTypes?: Record<string, string>; // `table.column` -> COLUMN_TYPE
      duplicates?: Record<string, Array<{ serial_key: string; n: number; ids: string }>>;
      crossKind?: Array<{ master_id: number; sub_id: number; serial_number: string }>;
    }
    const ALL_NARROW = { 'entity_source_mappings.external_updated_at': 'datetime', 'meter_sync_reviews.external_updated_at': 'datetime', 'sync_failed_records.external_updated_at': 'datetime' };
    const VERSION_TABLES = ['entity_source_mappings', 'meter_sync_reviews', 'sync_failed_records'];

    /** Answers the migration's existence and data checks from `state` and records every statement that would change the database. */
    function fakeRunner(state: State) {
      const writes: Array<{ sql: string; params: unknown[] }> = [];
      const runner = {
        query: async (sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> => {
          const text = sql.replace(/\s+/g, ' ').trim();
          if (text.startsWith('SELECT COUNT(*) AS cnt FROM information_schema.TABLES')) return [{ cnt: Number(state.tables.includes(String(params[0]))) }];
          if (text.startsWith('SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS')) return [{ cnt: Number(state.columns.includes(`${params[0]}.${params[1]}`)) }];
          if (text.startsWith('SELECT COUNT(*) AS cnt FROM information_schema.STATISTICS')) return [{ cnt: Number(state.indexes.includes(`${params[0]}.${params[1]}`)) }];
          if (text.startsWith('SELECT COUNT(*) AS cnt FROM `typeorm_metadata` WHERE')) return [{ cnt: Number(state.registered.includes(String(params[1]))) }];
          if (text.startsWith('SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS')) return [{ t: (state.versionTypes ?? {})[`${params[0]}.${params[1]}`] ?? 'datetime(6)' }];
          if (text.startsWith('SELECT t.k AS serial_key')) {
            const table = /FROM `(\w+)`\) t/.exec(text)?.[1] ?? '';
            return (state.duplicates ?? {})[table] ?? [];
          }
          if (text.startsWith('SELECT m.id AS master_id')) return state.crossKind ?? [];
          writes.push({ sql: text, params });
          return [];
        },
      };
      return { runner: runner as never, writes };
    }
    const migration = new Migration();
    const kinds = (writes: Array<{ sql: string }>) => writes.map((w) => w.sql.split(' ').slice(0, 2).join(' '));
    const bare = (): State => ({ tables: ['master_meters', 'sub_meters', 'typeorm_metadata', ...VERSION_TABLES], columns: VERSION_TABLES.map((t) => `${t}.external_updated_at`), indexes: [], registered: [], versionTypes: ALL_NARROW });

    it('on a database without the guards: adds, per meter table, the generated column, its unique index and its registration — then widens the three source-version columns', async () => {
      const { runner, writes } = fakeRunner(bare());
      await migration.up(runner);

      expect(kinds(writes)).toEqual([
        'ALTER TABLE', 'CREATE UNIQUE', 'INSERT INTO', // master_meters
        'ALTER TABLE', 'CREATE UNIQUE', 'INSERT INTO', // sub_meters
        'ALTER TABLE', 'ALTER TABLE', 'ALTER TABLE', // the three external_updated_at columns
      ]);
      expect(writes[0].sql).toBe(`ALTER TABLE \`master_meters\` ADD COLUMN \`serial_key\` varchar(100) GENERATED ALWAYS AS (${SERIAL_KEY_EXPRESSION}) VIRTUAL`);
      expect(writes[1].sql).toBe('CREATE UNIQUE INDEX `UQ_master_meters_serial_key` ON `master_meters` (`serial_key`)');
      expect(writes[2].params).toEqual(['GENERATED_COLUMN', 'master_meters', 'serial_key', SERIAL_KEY_EXPRESSION]);
      expect(writes[3].sql).toBe(`ALTER TABLE \`sub_meters\` ADD COLUMN \`serial_key\` varchar(100) GENERATED ALWAYS AS (${SERIAL_KEY_EXPRESSION}) VIRTUAL`);
      expect(writes[4].sql).toBe('CREATE UNIQUE INDEX `UQ_sub_meters_serial_key` ON `sub_meters` (`serial_key`)');
      expect(writes[5].params).toEqual(['GENERATED_COLUMN', 'sub_meters', 'serial_key', SERIAL_KEY_EXPRESSION]);
      expect(writes.slice(6).map((w) => w.sql)).toEqual(VERSION_TABLES.map((t) => `ALTER TABLE \`${t}\` MODIFY COLUMN \`external_updated_at\` datetime(6) NULL`));
    });

    it('stops with NOTHING changed when a meter table already holds two meters whose serial numbers are one key — the other table is not touched either', async () => {
      const state = bare();
      state.duplicates = { sub_meters: [{ serial_key: 'SN 001', n: 2, ids: '4,9' }] };
      const { runner, writes } = fakeRunner(state);

      await expect(migration.up(runner)).rejects.toThrow(/Refusing to add the unique serial-number guard on sub_meters: 1 serial number\(s\).*"SN 001" x2 \(ids 4,9\).*nothing has been changed/);
      expect(writes).toEqual([]);
    });

    it('only warns about a serial number held by a master meter AND a sub meter: it is reported, never blocking, and everything else is still done', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const state = bare();
        state.crossKind = [{ master_id: 3, sub_id: 8, serial_number: 'SN-9' }];
        const { runner, writes } = fakeRunner(state);

        await migration.up(runner);

        expect(warn).toHaveBeenCalledWith(expect.stringContaining('"SN-9" (master meter 3, sub meter 8)'));
        expect(kinds(writes)).toHaveLength(9);
      } finally {
        warn.mockRestore();
      }
    });

    it('is a no-op on a re-run: the columns, indexes, registrations and wide timestamps are all there', async () => {
      const { runner, writes } = fakeRunner({
        tables: ['master_meters', 'sub_meters', 'typeorm_metadata', ...VERSION_TABLES],
        columns: ['master_meters.serial_key', 'sub_meters.serial_key', ...VERSION_TABLES.map((t) => `${t}.external_updated_at`)],
        indexes: ['master_meters.UQ_master_meters_serial_key', 'sub_meters.UQ_sub_meters_serial_key'],
        registered: ['master_meters', 'sub_meters'],
      });

      await migration.up(runner);

      expect(writes).toEqual([]);
    });

    it('also tolerates a developer database where schema sync already created everything from the entities: only the two registrations are written when they are missing', async () => {
      const { runner, writes } = fakeRunner({
        tables: ['master_meters', 'sub_meters', 'typeorm_metadata', ...VERSION_TABLES],
        columns: ['master_meters.serial_key', 'sub_meters.serial_key', ...VERSION_TABLES.map((t) => `${t}.external_updated_at`)],
        indexes: ['master_meters.UQ_master_meters_serial_key', 'sub_meters.UQ_sub_meters_serial_key'],
        registered: [],
      });

      await migration.up(runner);

      expect(kinds(writes)).toEqual(['INSERT INTO', 'INSERT INTO']);
    });

    it('does not widen a column that is already datetime(6), and widens only the narrow one', async () => {
      const state = bare();
      state.versionTypes = { ...ALL_NARROW, 'entity_source_mappings.external_updated_at': 'datetime(6)', 'sync_failed_records.external_updated_at': 'datetime(6)' };
      const { runner, writes } = fakeRunner(state);

      await migration.up(runner);

      expect(writes.filter((w) => w.sql.includes('MODIFY COLUMN')).map((w) => w.sql)).toEqual(['ALTER TABLE `meter_sync_reviews` MODIFY COLUMN `external_updated_at` datetime(6) NULL']);
    });

    it('on a brand-new empty database changes nothing at all', async () => {
      const { runner, writes } = fakeRunner({ tables: [], columns: [], indexes: [], registered: [] });

      await migration.up(runner);

      expect(writes).toEqual([]);
    });

    it('down removes both guards and their registrations, and leaves the timestamps alone', async () => {
      const { runner, writes } = fakeRunner({
        tables: ['master_meters', 'sub_meters', 'typeorm_metadata', ...VERSION_TABLES],
        columns: ['master_meters.serial_key', 'sub_meters.serial_key'],
        indexes: ['master_meters.UQ_master_meters_serial_key', 'sub_meters.UQ_sub_meters_serial_key'],
        registered: ['master_meters', 'sub_meters'],
      });

      await migration.down(runner);

      expect(kinds(writes)).toEqual(['DROP INDEX', 'ALTER TABLE', 'DELETE FROM', 'DROP INDEX', 'ALTER TABLE', 'DELETE FROM']);
      expect(writes.some((w) => w.sql.includes('external_updated_at'))).toBe(false);
    });
  });
});
