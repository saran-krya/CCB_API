import { QueryRunner } from 'typeorm';

/**
 * The migration is staged in src/migrations-pending until it is approved and moved to src/migrations (see its header); this spec finds it in
 * either place, so it keeps working after the move. Nothing here touches a database: a fake QueryRunner records what the migration would run.
 */
function loadMigration(): { new (): { up(q: QueryRunner): Promise<void>; down(q: QueryRunner): Promise<void> }; INITIAL_BINDINGS: ReadonlyArray<readonly [string, string]> } {
  for (const folder of ['migrations-pending', 'migrations']) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      return require(`../../${folder}/1799100000000-AddEmailEventBindings`).AddEmailEventBindings1799100000000;
    } catch {
      // try the other folder
    }
  }
  throw new Error('the migration 1799100000000-AddEmailEventBindings was found in neither src/migrations-pending nor src/migrations');
}

interface FakeState {
  tables: Set<string>;
  columns: Set<string>;
  indexes: Set<string>;
  /** Rows an administrator has changed (`updated_by IS NOT NULL`). */
  changedBindings?: number;
  /** task_run_logs rows holding a value in the new columns. */
  usedLogRows?: number;
}

function fakeRunner(state: FakeState) {
  const statements: Array<{ sql: string; params?: unknown[] }> = [];
  const runner = {
    statements,
    hasTable: jest.fn(async (name: string) => state.tables.has(name)),
    hasColumn: jest.fn(async (table: string, column: string) => state.columns.has(`${table}.${column}`)),
    query: jest.fn(async (rawSql: string, params?: unknown[]) => {
      const sql = rawSql.replace(/\s+/g, ' ').trim();
      statements.push({ sql, params });
      if (/^CREATE TABLE `email_event_bindings`/.test(sql)) state.tables.add('email_event_bindings');
      if (/^ALTER TABLE `task_run_logs` ADD `(\w+)`/.test(sql)) state.columns.add(`task_run_logs.${/ADD `(\w+)`/.exec(sql)![1]}`);
      if (/^CREATE INDEX `(\w+)`/.test(sql)) state.indexes.add(/CREATE INDEX `(\w+)`/.exec(sql)![1]);
      if (/^ALTER TABLE `task_run_logs` DROP COLUMN `(\w+)`/.test(sql)) state.columns.delete(`task_run_logs.${/DROP COLUMN `(\w+)`/.exec(sql)![1]}`);
      if (/^DROP INDEX `(\w+)`/.test(sql)) state.indexes.delete(/DROP INDEX `(\w+)`/.exec(sql)![1]);
      if (/^DROP TABLE `email_event_bindings`/.test(sql)) state.tables.delete('email_event_bindings');
      if (/information_schema\.STATISTICS/.test(sql)) return state.indexes.has(String(params?.[1])) ? [{ INDEX_NAME: params?.[1] }] : [];
      if (/AS changed/.test(sql)) return [{ changed: state.changedBindings ?? 0 }];
      if (/AS used/.test(sql)) return [{ used: state.usedLogRows ?? 0 }];
      return [];
    }),
  };
  return runner;
}

const COLUMNS = ['task_run_logs.event_code', 'task_run_logs.template_key', 'task_run_logs.outcome'];
const INDEX = 'IDX_task_run_logs_event_code_started_at';
const run = (runner: ReturnType<typeof fakeRunner>) => runner as unknown as QueryRunner;
const sqlOf = (runner: ReturnType<typeof fakeRunner>) => runner.statements.map((entry) => entry.sql);

describe('migration 1799100000000 — AddEmailEventBindings', () => {
  const Migration = loadMigration();

  it('names the class and the file with the same timestamp, and seeds one row per event that sends today', () => {
    expect(new Migration().constructor.name).toBe('AddEmailEventBindings1799100000000');
    expect(Migration.INITIAL_BINDINGS).toHaveLength(11);
    expect(new Set(Migration.INITIAL_BINDINGS.map(([code]) => code)).size).toBe(11);
  });

  describe('up()', () => {
    it('on an existing installation: creates the table, seeds the identity rows (INSERT IGNORE, switched on), adds the three columns and the index', async () => {
      const state: FakeState = { tables: new Set(['email_templates', 'task_run_logs']), columns: new Set(), indexes: new Set() };
      const runner = fakeRunner(state);
      await new Migration().up(run(runner));

      const sql = sqlOf(runner);
      expect(sql.filter((entry) => /^CREATE TABLE `email_event_bindings`/.test(entry))).toHaveLength(1);
      expect(sql.find((entry) => /CREATE TABLE/.test(entry))).toContain('UNIQUE INDEX `UQ_email_event_bindings_event_code` (`event_code`)');

      const inserts = runner.statements.filter((entry) => /^INSERT IGNORE INTO `email_event_bindings`/.test(entry.sql));
      expect(inserts.map((entry) => entry.params)).toEqual(Migration.INITIAL_BINDINGS.map(([code, key]) => [code, key]));
      expect(inserts.every((entry) => /VALUES \(\?, \?, 1\)$/.test(entry.sql))).toBe(true);

      expect(sql.filter((entry) => /^ALTER TABLE `task_run_logs` ADD/.test(entry))).toEqual([
        'ALTER TABLE `task_run_logs` ADD `event_code` varchar(80) NULL',
        'ALTER TABLE `task_run_logs` ADD `template_key` varchar(60) NULL',
        'ALTER TABLE `task_run_logs` ADD `outcome` varchar(20) NULL',
      ]);
      expect(sql.filter((entry) => /^CREATE INDEX/.test(entry))).toEqual([`CREATE INDEX \`${INDEX}\` ON \`task_run_logs\` (\`event_code\`, \`started_at\`)`]);
    });

    it('is idempotent: run again, it creates and alters nothing (and the seed rows are never overwritten)', async () => {
      const state: FakeState = { tables: new Set(['email_templates', 'task_run_logs', 'email_event_bindings']), columns: new Set(COLUMNS), indexes: new Set([INDEX]) };
      const runner = fakeRunner(state);
      await new Migration().up(run(runner));
      const sql = sqlOf(runner);
      expect(sql.some((entry) => /^(CREATE|ALTER|DROP)/.test(entry))).toBe(false);
      expect(sql.every((entry) => !/UPDATE|DELETE|REPLACE/.test(entry))).toBe(true);
    });

    it('on a fresh database (no task_run_logs yet) it only creates its own table: schema sync creates the rest, columns included', async () => {
      const state: FakeState = { tables: new Set(), columns: new Set(), indexes: new Set() };
      const runner = fakeRunner(state);
      await new Migration().up(run(runner));
      expect(sqlOf(runner).some((entry) => /task_run_logs/.test(entry))).toBe(false);
      expect(state.tables.has('email_event_bindings')).toBe(true);
    });

    it('adds only what is missing', async () => {
      const state: FakeState = { tables: new Set(['task_run_logs']), columns: new Set(['task_run_logs.event_code']), indexes: new Set() };
      const runner = fakeRunner(state);
      await new Migration().up(run(runner));
      expect(sqlOf(runner).filter((entry) => /ADD `/.test(entry))).toEqual(['ALTER TABLE `task_run_logs` ADD `template_key` varchar(60) NULL', 'ALTER TABLE `task_run_logs` ADD `outcome` varchar(20) NULL']);
    });

    it('never touches the e-mail template tables or any other table', async () => {
      const state: FakeState = { tables: new Set(['email_templates', 'email_template_versions', 'task_run_logs', 'audit_logs']), columns: new Set(), indexes: new Set() };
      const runner = fakeRunner(state);
      await new Migration().up(run(runner));
      for (const sql of sqlOf(runner)) {
        expect(sql).not.toMatch(/email_templates|email_template_versions|audit_logs|account_invitations/);
      }
    });
  });

  describe('down()', () => {
    const installed = (): FakeState => ({ tables: new Set(['task_run_logs', 'email_event_bindings']), columns: new Set(COLUMNS), indexes: new Set([INDEX]) });

    it('removes the index, the columns and the table when nothing an administrator did would be lost', async () => {
      const state = installed();
      const runner = fakeRunner(state);
      await new Migration().down(run(runner));
      expect(state.tables.has('email_event_bindings')).toBe(false);
      expect(state.columns.size).toBe(0);
      expect(state.indexes.size).toBe(0);
    });

    it('refuses to drop the assignments while an administrator has changed one', async () => {
      const state = { ...installed(), changedBindings: 2 };
      const runner = fakeRunner(state);
      await expect(new Migration().down(run(runner))).rejects.toThrow(/Refusing to drop `email_event_bindings`: an administrator has changed 2 assignment/);
      expect(sqlOf(runner).some((entry) => /^(DROP|ALTER)/.test(entry))).toBe(false);
    });

    it('refuses to drop the task run log columns while rows hold a value in them', async () => {
      const state = { ...installed(), usedLogRows: 41 };
      const runner = fakeRunner(state);
      await expect(new Migration().down(run(runner))).rejects.toThrow(/Refusing to drop the task_run_logs columns event_code, template_key, outcome: 41 row/);
      expect(state.tables.has('email_event_bindings')).toBe(true);
      expect(sqlOf(runner).some((entry) => /^(DROP|ALTER)/.test(entry))).toBe(false);
    });

    it('does nothing when it was never applied', async () => {
      const runner = fakeRunner({ tables: new Set(), columns: new Set(), indexes: new Set() });
      await new Migration().down(run(runner));
      expect(sqlOf(runner)).toEqual([]);
    });
  });
});
