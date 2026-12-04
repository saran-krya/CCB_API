import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { IntegrationModule } from './integration.module';
import { SyncOrchestratorService } from './sync/sync-orchestrator.service';
import { MeterSyncReviewService } from './sync/meter-sync-review.service';
import { MasterMeterSyncHandler, SubMeterSyncHandler } from '../meter/meter-sync.handlers';
import { MeterAssignmentService } from '../meter/meter-assignment.service';

/**
 * PRODUCTION-WIRING GUARD for one rule: a provider's meter synchronization imports meter INVENTORY only. It never assigns, installs, commissions or replaces a meter — those are the Meter Lifecycle
 * workflows, run by a person. These checks look at what the running application is actually built from (the classes Nest injects, the module's providers, the source files of the sync), not at a mock
 * of it, so a future change that quietly wires the sync back to the assignment workflow fails here instead of in a customer's meter history.
 */
const MODULES = path.resolve(__dirname, '..');

function sourceFilesUnder(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'testing' ? [] : sourceFilesUnder(full);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') ? [full] : [];
  });
}
const relative = (file: string) => path.relative(MODULES, file).split(path.sep).join('/');
const providerName = (provider: unknown): string => {
  if (typeof provider === 'function') return provider.name;
  const token = (provider as { provide?: unknown }).provide;
  return typeof token === 'function' ? token.name : String(token);
};

/** Everything that makes up a provider's meter synchronization: the integration module, the monitor, and the meter-side pieces the sync calls. */
const SYNC_FILES = [
  ...sourceFilesUnder(path.join(MODULES, 'integration')),
  ...sourceFilesUnder(path.join(MODULES, 'integration-monitoring')),
  ...['meter-sync.handlers.ts', 'meter-duplicate.service.ts', 'meter-source-mapping.ts', 'meter-origin.constants.ts', 'meter-serial.util.ts'].map((name) => path.join(MODULES, 'meter', name)),
];

/** A comment explaining that something is NOT done must not trip the guard: only code is scanned. */
const code = (file: string): string =>
  fs
    .readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

describe("a provider's meter synchronization imports inventory only — it is not wired to anything that assigns, installs or commissions a meter", () => {
  it('scans the real folders (a guard against checking nothing)', () => {
    expect(SYNC_FILES.length).toBeGreaterThan(40);
    expect(SYNC_FILES.map(relative)).toEqual(expect.arrayContaining(['integration/sync/sync-orchestrator.service.ts', 'meter/meter-sync.handlers.ts']));
  });

  for (const target of [SyncOrchestratorService, MeterSyncReviewService, MasterMeterSyncHandler, SubMeterSyncHandler]) {
    it(`${target.name} is not given the assignment workflow to call`, () => {
      const injected = (Reflect.getMetadata('design:paramtypes', target) ?? []) as unknown[];
      expect(injected.length).toBeGreaterThan(0);
      expect(injected).not.toContain(MeterAssignmentService);
    });
  }

  it('the integration module registers no assignment, commissioning or installation provider', () => {
    const providers = (Reflect.getMetadata('providers', IntegrationModule) ?? []) as unknown[];
    const names = providers.map(providerName);
    expect(names.length).toBeGreaterThan(5);
    expect(names.filter((name) => /Assign|Commission|Install/i.test(name))).toEqual([]);
    expect(names).toEqual(expect.arrayContaining(['SyncOrchestratorService', 'MeterSyncReviewService']));
  });

  it('no file of the synchronization uses the assignment workflow', () => {
    const offenders = SYNC_FILES.filter((file) => /MeterAssignmentService|meter-assignment\.service|MeterAutoAssignment|meter-auto-assignment/.test(code(file))).map(relative);
    expect(offenders).toEqual([]);
  });

  it('no file of the synchronization writes the assignment tables', () => {
    const writes = [
      /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|REPLACE\s+INTO)\s+`?meter_assignments`?/i,
      /\b(?:getRepository|save|insert|update|delete|remove|softRemove|create)\(\s*MeterAssignment\b/,
    ];
    const offenders = SYNC_FILES.filter((file) => writes.some((pattern) => pattern.test(code(file)))).map(relative);
    expect(offenders).toEqual([]);
  });

  it('the retired assignment-review table is history: only its entity and the module registration still mention it', () => {
    const users = SYNC_FILES.filter((file) => /\bMeterAssignmentReview\b/.test(code(file))).map(relative).sort();
    expect(users).toEqual(['integration/entities/meter-assignment-review.entity.ts', 'integration/integration.module.ts']);
  });
});
