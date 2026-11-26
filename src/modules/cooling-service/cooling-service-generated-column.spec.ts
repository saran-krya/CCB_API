import * as fs from 'fs';
import * as path from 'path';
import { getMetadataArgsStorage } from 'typeorm';
import { RegisterCoolingServiceGeneratedColumn1798600000000 as RegisterMigration } from '../../migrations/1798600000000-RegisterCoolingServiceGeneratedColumn';
import { CoolingServiceAgreementHistory } from './entities/cooling-service-agreement-history.entity';
import { ACTIVE_UNIT_KEY_EXPRESSION, CoolingServiceAgreement } from './entities/cooling-service-agreement.entity';

/**
 * `cooling_service_agreements.active_unit_key` is a generated column created by raw SQL. TypeORM's schema sync (ON by default on a developer machine,
 * and run after the migrations at every start) fails to load a table whose generated column no entity declares ("Table 'typeorm_metadata'
 * doesn't exist") and would drop an unmapped column with its unique index. These specs keep the entity, the table migration and the registration
 * migration saying the same thing, and pin what the registration migration does to the database.
 *
 * (Specs must not live in `src/migrations`: TypeORM loads every file there as a migration.)
 */
describe('cooling_service_agreements.active_unit_key', () => {
  const storage = getMetadataArgsStorage();

  describe('the entity maps what the table migration created', () => {
    it('declares a VIRTUAL generated column with the migration expression that the application never selects, inserts or updates', () => {
      const column = storage.columns.find((c) => c.target === CoolingServiceAgreement && c.propertyName === 'activeUnitKey');
      expect(column).toBeDefined();
      expect(column?.options).toMatchObject({
        name: 'active_unit_key',
        type: 'int',
        nullable: true,
        generatedType: 'VIRTUAL',
        asExpression: ACTIVE_UNIT_KEY_EXPRESSION,
        select: false,
        insert: false,
        update: false,
      });
    });

    it('keeps the unique index the migration created (the guard: one non-terminated agreement per unit)', () => {
      const index = storage.indices.find((i) => i.target === CoolingServiceAgreement && i.name === 'UQ_csa_active_unit');
      expect(index?.unique).toBe(true);
      expect(index?.columns).toEqual(['activeUnitKey']);
    });

    it('names its foreign keys and keeps ON DELETE CASCADE exactly as the migration made them, so sync does not rename or loosen them', () => {
      const unit = storage.relations.find((r) => r.target === CoolingServiceAgreement && r.propertyName === 'unit');
      expect(unit?.options.onDelete).toBe('CASCADE');
      expect(storage.joinColumns.find((j) => j.target === CoolingServiceAgreement && j.propertyName === 'unit')?.foreignKeyConstraintName).toBe('FK_csa_unit');

      const agreement = storage.relations.find((r) => r.target === CoolingServiceAgreementHistory && r.propertyName === 'agreement');
      expect(agreement?.options.onDelete).toBe('CASCADE');
      expect(storage.joinColumns.find((j) => j.target === CoolingServiceAgreementHistory && j.propertyName === 'agreement')?.foreignKeyConstraintName).toBe('FK_csah_agreement');
    });
  });

  it('the entity, the table migration and the registration migration carry the identical expression', () => {
    expect(RegisterMigration.ACTIVE_UNIT_KEY_EXPRESSION).toBe(ACTIVE_UNIT_KEY_EXPRESSION);
    // the table migration writes it inside a template literal, with the backticks escaped
    const tableMigration = fs
      .readFileSync(path.join(__dirname, '../../migrations/1798500000000-CreateCoolingServiceAgreements.ts'), 'utf8')
      .replace(/\r\n/g, '\n')
      .replace(/\\`/g, '`');
    expect(tableMigration).toContain(`GENERATED ALWAYS AS (${ACTIVE_UNIT_KEY_EXPRESSION}) VIRTUAL`);
    expect(tableMigration).toContain('UNIQUE INDEX `UQ_csa_active_unit` (`active_unit_key`)');
  });

  // The class of bug, not just this column: a migration that creates a generated column by raw SQL leaves TypeORM unable to read it back
  // (it keeps the expression in `typeorm_metadata`, which only exists once an entity maps a generated column or a migration registers one),
  // so schema sync fails on every start — or, with the table present but the column unmapped, drops the column and its unique index.
  // If this list changes, give the new column the same two things first: an entity mapping (generatedType + asExpression + its index) and a
  // registration migration like 1798600000000, each covered by a spec like this one — then add the file here.
  it('creates raw-SQL generated columns only in the migrations that map and register them', () => {
    const dir = path.join(__dirname, '../../migrations');
    const creatingGeneratedColumns = fs
      .readdirSync(dir)
      .filter((file) => file.endsWith('.ts'))
      .filter((file) => /GENERATED\s+ALWAYS\s+AS/i.test(fs.readFileSync(path.join(dir, file), 'utf8')));
    // 1798800000000 creates meter_assignments' two generated keys (open_unit_key, open_sub_meter_key) and meets the conditions above: the entity maps both
    // (generatedType + asExpression + its unique index), the migration registers them in `typeorm_metadata` itself, and
    // modules/meter/meter-assignment-schema.spec.ts pins the mapping, the identical expressions, the registration and the "sync stays idle" re-run.
    expect(creatingGeneratedColumns).toEqual(['1798500000000-CreateCoolingServiceAgreements.ts', '1798800000000-CreateMeterAssignments.ts']);
  });

  describe('the registration migration', () => {
    interface State {
      metadataTable: boolean;
      column: boolean;
      row: boolean;
      rowsInMetadata?: number;
    }

    /** Answers the migration's existence checks from `state` and records every statement that would change the database. */
    function fakeRunner(state: State) {
      const writes: Array<{ sql: string; params: unknown[] }> = [];
      const runner = {
        query: async (sql: string, params: unknown[] = []): Promise<Array<Record<string, number>>> => {
          const text = sql.replace(/\s+/g, ' ').trim();
          if (text.includes('FROM information_schema.TABLES')) return [{ cnt: params[0] === 'typeorm_metadata' ? Number(state.metadataTable) : 1 }];
          if (text.includes('FROM information_schema.COLUMNS')) return [{ cnt: Number(state.column) }];
          if (text.startsWith('SELECT COUNT(*) AS cnt FROM `typeorm_metadata` WHERE')) return [{ cnt: Number(state.row) }];
          if (text === 'SELECT COUNT(*) AS cnt FROM `typeorm_metadata`') return [{ cnt: state.rowsInMetadata ?? 0 }];
          writes.push({ sql: text, params });
          return [];
        },
      };
      return { runner: runner as never, writes };
    }
    const migration = new RegisterMigration();

    it('creates TypeORM\'s metadata table and registers the column when neither exists (the broken state)', async () => {
      const { runner, writes } = fakeRunner({ metadataTable: false, column: true, row: false });
      await migration.up(runner);
      expect(writes).toHaveLength(2);
      expect(writes[0].sql).toMatch(/^CREATE TABLE `typeorm_metadata` \(`type` varchar\(255\) NOT NULL, `database` varchar\(255\) NULL, `schema` varchar\(255\) NULL, `table` varchar\(255\) NULL, `name` varchar\(255\) NULL, `value` text NULL\)/);
      expect(writes[1].sql).toMatch(/^INSERT INTO `typeorm_metadata`/);
      expect(writes[1].params).toEqual(['GENERATED_COLUMN', 'cooling_service_agreements', 'active_unit_key', ACTIVE_UNIT_KEY_EXPRESSION]);
    });

    it('only adds the row when TypeORM already created the table', async () => {
      const { runner, writes } = fakeRunner({ metadataTable: true, column: true, row: false });
      await migration.up(runner);
      expect(writes.map((w) => w.sql.split(' ')[0])).toEqual(['INSERT']);
    });

    it('does nothing when the column is already registered (a re-run, or TypeORM got there first)', async () => {
      const { runner, writes } = fakeRunner({ metadataTable: true, column: true, row: true });
      await migration.up(runner);
      expect(writes).toEqual([]);
    });

    it('does nothing when the column does not exist', async () => {
      const { runner, writes } = fakeRunner({ metadataTable: false, column: false, row: false });
      await migration.up(runner);
      expect(writes).toEqual([]);
    });

    it('down removes its row and drops the metadata table only when nothing else is in it', async () => {
      const emptied = fakeRunner({ metadataTable: true, column: true, row: true, rowsInMetadata: 0 });
      await migration.down(emptied.runner);
      expect(emptied.writes.map((w) => w.sql.split(' ')[0])).toEqual(['DELETE', 'DROP']);

      const shared = fakeRunner({ metadataTable: true, column: true, row: true, rowsInMetadata: 2 });
      await migration.down(shared.runner);
      expect(shared.writes.map((w) => w.sql.split(' ')[0])).toEqual(['DELETE']);

      const absent = fakeRunner({ metadataTable: false, column: true, row: false });
      await migration.down(absent.runner);
      expect(absent.writes).toEqual([]);
    });
  });
});
