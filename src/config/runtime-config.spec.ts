import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readEnvFileValues } from './env-file';
import { validateEnv } from './env.validation';
import { describeDatabaseBehaviour, resolveDatabaseBehaviour } from './runtime-config';

const SECRET = 'f3a9c1d27b8e4065a1b2c3d4e5f60718293a4b5c6d7e8f90';

// Schema sync and migrations at start are decided here and nowhere else. A DEV server that crashed on
// "Table 'typeorm_metadata' doesn't exist" while its env file said DB_SYNCHRONIZE=false was running with a sync value of
// true from its process environment — the file was never what decided. These specs pin the rules and make that visible.
describe('resolveDatabaseBehaviour', () => {
  it('turns schema sync ON by default on a developer machine and OFF everywhere else', () => {
    expect(resolveDatabaseBehaviour({ NODE_ENV: 'development' }).synchronize).toBe(true);
    expect(resolveDatabaseBehaviour({ NODE_ENV: 'test' }).synchronize).toBe(false);
    expect(resolveDatabaseBehaviour({ NODE_ENV: 'production' }).synchronize).toBe(false);
    expect(resolveDatabaseBehaviour({}).synchronize).toBe(false);
  });

  it('honours DB_SYNCHRONIZE=false on a developer machine, however it is spelt', () => {
    for (const value of ['false', 'FALSE', ' false ', '0', 'no', 'off']) {
      expect(resolveDatabaseBehaviour({ NODE_ENV: 'development', DB_SYNCHRONIZE: value }).synchronize).toBe(false);
    }
    expect(resolveDatabaseBehaviour({ NODE_ENV: 'development', DB_SYNCHRONIZE: 'true' }).synchronize).toBe(true);
    expect(resolveDatabaseBehaviour({ NODE_ENV: 'development', DB_SYNCHRONIZE: '   ' }).synchronize).toBe(true);
  });

  it('refuses DB_SYNCHRONIZE=true outside a developer machine instead of syncing', () => {
    expect(() => resolveDatabaseBehaviour({ NODE_ENV: 'production', DB_SYNCHRONIZE: 'true' })).toThrow('DB_SYNCHRONIZE');
    expect(() => resolveDatabaseBehaviour({ NODE_ENV: 'uat', DB_SYNCHRONIZE: '1' })).toThrow('DB_SYNCHRONIZE');
    expect(resolveDatabaseBehaviour({ NODE_ENV: 'production', DB_SYNCHRONIZE: 'false' }).synchronize).toBe(false);
  });

  it('applies pending migrations at start unless DB_MIGRATIONS_RUN says otherwise, independently of schema sync', () => {
    expect(resolveDatabaseBehaviour({ NODE_ENV: 'development', DB_SYNCHRONIZE: 'false' })).toMatchObject({ synchronize: false, migrationsRun: true });
    expect(resolveDatabaseBehaviour({ NODE_ENV: 'development', DB_MIGRATIONS_RUN: 'false' })).toMatchObject({ synchronize: true, migrationsRun: false });
    expect(resolveDatabaseBehaviour({ NODE_ENV: 'production' }).migrationsRun).toBe(true);
  });
});

describe('describeDatabaseBehaviour (the boot-log line)', () => {
  const behaviour = (synchronize: boolean, migrationsRun = true) => ({ synchronize, logging: false, migrationsRun });
  const dev = { NODE_ENV: 'development', DB_HOST: '192.168.217.110', DB_DATABASE: 'ccb_dev' };

  it('says a value came from the env file when the file and the process agree', () => {
    const { summary, warnings } = describeDatabaseBehaviour(
      { ...dev, DB_SYNCHRONIZE: 'false' },
      { NODE_ENV: 'development', DB_SYNCHRONIZE: 'false' },
      '.env.dev',
      behaviour(false),
    );
    expect(summary).toContain('env file .env.dev');
    expect(summary).toContain('database 192.168.217.110/ccb_dev');
    expect(summary).toContain('NODE_ENV=development [from .env.dev]');
    expect(summary).toContain('DB_SYNCHRONIZE=false [from .env.dev] => schema sync OFF');
    expect(summary).toContain('DB_MIGRATIONS_RUN=(unset) [not set, the default applies] => migrations at start ON');
    expect(warnings).toEqual([]);
  });

  it('says so when the process environment overrides the env file, and warns that sync is ON', () => {
    const { summary, warnings } = describeDatabaseBehaviour(
      { ...dev, DB_SYNCHRONIZE: 'true' },
      { DB_SYNCHRONIZE: 'false' },
      '.env.dev',
      behaviour(true),
    );
    expect(summary).toContain('DB_SYNCHRONIZE=true [from the process environment, overriding "false" in .env.dev] => schema sync ON');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('NON-LOCAL database 192.168.217.110/ccb_dev');
    expect(warnings[0]).toContain('process environment');
  });

  it('flags a developer default (nothing sets DB_SYNCHRONIZE) and tells a local database from a remote one', () => {
    const local = describeDatabaseBehaviour({ NODE_ENV: 'development', DB_HOST: 'localhost', DB_DATABASE: 'ccb' }, {}, '.env', behaviour(true));
    expect(local.summary).toContain('DB_SYNCHRONIZE=(unset) [not set, the default applies] => schema sync ON');
    expect(local.warnings[0]).toContain('the local database localhost/ccb');
    const remote = describeDatabaseBehaviour(dev, {}, '.env.dev', behaviour(true));
    expect(remote.warnings[0]).toContain('NON-LOCAL database');
  });

  it('reports a value that only the process environment carries', () => {
    const { summary } = describeDatabaseBehaviour({ ...dev, DB_MIGRATIONS_RUN: 'false' }, {}, '.env.dev', behaviour(false, false));
    expect(summary).toContain('DB_MIGRATIONS_RUN=false [from the process environment] => migrations at start OFF');
  });

  it('never puts a credential on the line, even when the effective environment holds one', () => {
    const { summary, warnings } = describeDatabaseBehaviour(
      { ...dev, DB_SYNCHRONIZE: 'true', DB_PASSWORD: 'hunter2-db-pass', JWT_SECRET: SECRET, DB_USERNAME: 'ccb_app' },
      { DB_PASSWORD: 'hunter2-db-pass' },
      '.env.dev',
      behaviour(true),
    );
    for (const line of [summary, ...warnings]) {
      expect(line).not.toContain('hunter2-db-pass');
      expect(line).not.toContain(SECRET);
      expect(line).not.toContain('ccb_app');
    }
  });
});

// The real wiring (app.module.ts: ConfigModule.forRoot({ isGlobal, envFilePath, validate: validateEnv })): ConfigService merges
// `{ ...envFile, ...process.env }`, so the process wins. This is the precedence the incident turned on.
describe('DB_SYNCHRONIZE through the real ConfigModule', () => {
  const KEYS = ['NODE_ENV', 'JWT_SECRET', 'DB_SYNCHRONIZE', 'DB_MIGRATIONS_RUN'];
  const saved: Record<string, string | undefined> = {};
  let dir: string;

  beforeEach(() => {
    for (const key of KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    process.env.NODE_ENV = 'development'; // jest sets "test"; the env file and the real server say development
    dir = mkdtempSync(join(tmpdir(), 'ccb-env-spec-'));
  });

  afterEach(() => {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const load = async (fileBody: string) => {
    const file = join(dir, '.env.dev');
    writeFileSync(file, fileBody);
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, envFilePath: file, validate: validateEnv })],
    }).compile();
    const config = moduleRef.get(ConfigService);
    const effective = {
      NODE_ENV: config.get<string>('NODE_ENV'),
      DB_SYNCHRONIZE: config.get<string>('DB_SYNCHRONIZE'),
      DB_MIGRATIONS_RUN: config.get<string>('DB_MIGRATIONS_RUN'),
    };
    const resolved = resolveDatabaseBehaviour(effective);
    return { effective, resolved, report: describeDatabaseBehaviour(effective, readEnvFileValues(file), '.env.dev', resolved) };
  };

  const FILE = `NODE_ENV=development\nJWT_SECRET=${SECRET}\nDB_SYNCHRONIZE=false\n`;

  it('turns schema sync OFF when the env file says false and the process environment is silent', async () => {
    const { resolved, report } = await load(FILE);
    expect(resolved).toMatchObject({ synchronize: false, migrationsRun: true });
    expect(report.summary).toContain('DB_SYNCHRONIZE=false [from .env.dev] => schema sync OFF');
    expect(report.warnings).toEqual([]);
  });

  it('keeps schema sync ON when the process environment says true, whatever the env file says', async () => {
    process.env.DB_SYNCHRONIZE = 'true';
    const { effective, resolved, report } = await load(FILE);
    expect(effective.DB_SYNCHRONIZE).toBe('true');
    expect(resolved.synchronize).toBe(true);
    expect(report.summary).toContain('DB_SYNCHRONIZE=true [from the process environment, overriding "false" in .env.dev] => schema sync ON');
    expect(report.warnings).toHaveLength(1);
  });

  it('defaults schema sync to ON on a developer machine when neither the file nor the process sets it', async () => {
    const { resolved, report } = await load(`NODE_ENV=development\nJWT_SECRET=${SECRET}\n`);
    expect(resolved.synchronize).toBe(true);
    expect(report.summary).toContain('DB_SYNCHRONIZE=(unset) [not set, the default applies] => schema sync ON');
  });
});
