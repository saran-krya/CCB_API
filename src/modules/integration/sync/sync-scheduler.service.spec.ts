import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import { Repository } from 'typeorm';
import { TaskRunLogService } from '../../../task-run-log/task-run-log.service';
import { IntegrationSource, IntegrationSourceType } from '../entities/integration-source.entity';
import { SyncTriggerType, SyncType } from '../entities/sync-execution.entity';
import { ProviderProfileRegistry } from '../provider-profile/provider-profile.registry';
import { SyncOrchestratorService } from './sync-orchestrator.service';
import { SyncSchedulerService } from './sync-scheduler.service';

const NOW = new Date('2026-11-15T09:00:00.000Z');

function makeSource(overrides: Partial<IntegrationSource> = {}): IntegrationSource {
  return {
    id: 1,
    sourceType: IntegrationSourceType.CLIENT,
    ...overrides,
  } as unknown as IntegrationSource;
}

describe('SyncSchedulerService', () => {
  let sourcesRepo: { find: jest.Mock };
  let orchestrator: { runSync: jest.Mock; noteScheduledStartFailure: jest.Mock };
  let taskRunLog: { record: jest.Mock };
  let scheduler: SyncSchedulerService;

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);

    sourcesRepo = { find: jest.fn().mockResolvedValue([]) };
    orchestrator = { runSync: jest.fn().mockResolvedValue(undefined), noteScheduledStartFailure: jest.fn().mockResolvedValue(undefined) };
    // A pass-through stand-in: it runs `fn` immediately and resolves/rejects with whatever `fn` does, so
    // every assertion below observes tick()'s/runTick()'s real, unwrapped behavior -- same convention as
    // SessionRetentionScheduler's own spec (src/auth/session-retention.scheduler.spec.ts).
    taskRunLog = { record: jest.fn((_name: string, fn: () => Promise<unknown>) => fn()) };

    scheduler = new SyncSchedulerService(
      sourcesRepo as unknown as Repository<IntegrationSource>,
      orchestrator as unknown as SyncOrchestratorService,
      taskRunLog as unknown as TaskRunLogService,
      new ProviderProfileRegistry(),
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('provider profiles — a due source whose provider cannot run is never started', () => {
    const runTick = (): Promise<string> => (scheduler as unknown as { runTick(): Promise<string> }).runTick();

    it.each([
      ['a planned provider', 'salesforce_crm', null],
      ['an unknown provider', 'acme_pms', null],
      ['a profile version the registry does not hold', 'custom_pms', 9],
    ])('skips a due source of %s and still starts the others in the same tick', async (_label, providerKey, profileVersion) => {
      sourcesRepo.find.mockResolvedValue([makeSource({ id: 1 }), makeSource({ id: 2, providerKey, profileVersion } as Partial<IntegrationSource>), makeSource({ id: 3 })]);

      const summary = await runTick();

      expect(orchestrator.runSync).toHaveBeenCalledTimes(2);
      expect(orchestrator.runSync).toHaveBeenCalledWith(1, { syncType: SyncType.INCREMENTAL, triggerType: SyncTriggerType.SCHEDULED });
      expect(orchestrator.runSync).toHaveBeenCalledWith(3, { syncType: SyncType.INCREMENTAL, triggerType: SyncTriggerType.SCHEDULED });
      expect(orchestrator.runSync).not.toHaveBeenCalledWith(2, expect.anything());
      expect(summary).toBe('2/3 due source(s) started, 1 skipped (their provider profile cannot run)');
    });

    it('starts a source of a system-category provider, of the default provider and of a pinned version', async () => {
      sourcesRepo.find.mockResolvedValue([
        makeSource({ id: 1, providerKey: 'custom_pms', profileVersion: 1 } as Partial<IntegrationSource>),
        makeSource({ id: 2, providerKey: 'generic_rest_api', profileVersion: null } as Partial<IntegrationSource>),
        makeSource({ id: 3, providerKey: null, profileVersion: null } as Partial<IntegrationSource>),
      ]);

      const summary = await runTick();

      expect(orchestrator.runSync).toHaveBeenCalledTimes(3);
      expect(summary).toBe('3/3 due source(s) started');
    });

    it('does not mention skipped sources when none were skipped', async () => {
      sourcesRepo.find.mockResolvedValue([makeSource({ id: 1 })]);
      expect(await runTick()).toBe('1/1 due source(s) started');
    });
  });

  it('wraps the tick in TaskRunLogService.record under the exact "sync-scheduler:tick" task name', async () => {
    await scheduler.tick();

    expect(taskRunLog.record).toHaveBeenCalledTimes(1);
    expect(taskRunLog.record).toHaveBeenCalledWith('sync-scheduler:tick', expect.any(Function));
  });

  it('asks the repository for enabled sources whose nextScheduledSyncAt is due, as of now', async () => {
    await scheduler.tick();

    expect(sourcesRepo.find).toHaveBeenCalledTimes(1);
    const { where } = sourcesRepo.find.mock.calls[0][0];
    expect(where.enabled).toBe(true);
    expect(where.nextScheduledSyncAt.type).toBe('lessThanOrEqual');
    expect(new Date(where.nextScheduledSyncAt.value).getTime()).toBe(NOW.getTime());
  });

  it('calls orchestrator.runSync for every due source sourcesRepo.find() returns', async () => {
    const due = [makeSource({ id: 10 }), makeSource({ id: 11 }), makeSource({ id: 12 })];
    sourcesRepo.find.mockResolvedValue(due);

    await scheduler.tick();

    expect(orchestrator.runSync).toHaveBeenCalledTimes(3);
    for (const id of [10, 11, 12]) {
      expect(orchestrator.runSync).toHaveBeenCalledWith(id, { syncType: SyncType.INCREMENTAL, triggerType: SyncTriggerType.SCHEDULED });
    }
  });

  it('never calls orchestrator.runSync when no source is due', async () => {
    sourcesRepo.find.mockResolvedValue([]);

    await scheduler.tick();

    expect(orchestrator.runSync).not.toHaveBeenCalled();
  });

  it('skips a due source whose sourceType is INTERNAL_MANUAL, even though it was returned in the due list', async () => {
    const due = [
      makeSource({ id: 1, sourceType: IntegrationSourceType.CLIENT }),
      makeSource({ id: 2, sourceType: IntegrationSourceType.INTERNAL_MANUAL }),
      makeSource({ id: 3, sourceType: IntegrationSourceType.CLIENT }),
    ];
    sourcesRepo.find.mockResolvedValue(due);

    await scheduler.tick();

    expect(orchestrator.runSync).toHaveBeenCalledTimes(2);
    expect(orchestrator.runSync).toHaveBeenCalledWith(1, { syncType: SyncType.INCREMENTAL, triggerType: SyncTriggerType.SCHEDULED });
    expect(orchestrator.runSync).toHaveBeenCalledWith(3, { syncType: SyncType.INCREMENTAL, triggerType: SyncTriggerType.SCHEDULED });
    expect(orchestrator.runSync).not.toHaveBeenCalledWith(2, expect.anything());
  });

  it('never calls orchestrator.runSync when every due source is INTERNAL_MANUAL', async () => {
    const due = [
      makeSource({ id: 1, sourceType: IntegrationSourceType.INTERNAL_MANUAL }),
      makeSource({ id: 2, sourceType: IntegrationSourceType.INTERNAL_MANUAL }),
    ];
    sourcesRepo.find.mockResolvedValue(due);

    await scheduler.tick();

    expect(orchestrator.runSync).not.toHaveBeenCalled();
  });

  it('still attempts every other due source in the same tick when orchestrator.runSync rejects for one of them', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const due = [makeSource({ id: 1 }), makeSource({ id: 2 }), makeSource({ id: 3 })];
    sourcesRepo.find.mockResolvedValue(due);
    orchestrator.runSync.mockImplementation(async (sourceId: number) => {
      if (sourceId === 2) throw new Error('source 2 boom');
      return undefined;
    });

    await expect(scheduler.tick()).resolves.toBeUndefined();

    expect(orchestrator.runSync).toHaveBeenCalledTimes(3);
    for (const id of [1, 2, 3]) {
      expect(orchestrator.runSync).toHaveBeenCalledWith(id, { syncType: SyncType.INCREMENTAL, triggerType: SyncTriggerType.SCHEDULED });
    }
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('source 2'));
  });

  describe('a scheduled run that cannot even start is counted against the source, so it backs off instead of being retried every minute', () => {
    it('records the failure of the source that could not start — and only that one', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      sourcesRepo.find.mockResolvedValue([makeSource({ id: 1 }), makeSource({ id: 2 })]);
      orchestrator.runSync.mockImplementation(async (sourceId: number) => {
        if (sourceId === 2) throw new BadRequestException('This source has no supported entities configured to sync.');
        return undefined;
      });

      await scheduler.tick();

      expect(orchestrator.noteScheduledStartFailure).toHaveBeenCalledTimes(1);
      expect(orchestrator.noteScheduledStartFailure).toHaveBeenCalledWith(2, 'This source has no supported entities configured to sync.');
    });

    it('does NOT count "already running" (a slow previous run still holds the source) as a failure of the source', async () => {
      const debugSpy = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      debugSpy.mockClear();
      warnSpy.mockClear(); // the spy outlives the test that created it: forget what earlier tests logged
      sourcesRepo.find.mockResolvedValue([makeSource({ id: 1 })]);
      orchestrator.runSync.mockRejectedValue(new ConflictException('A sync is already running for this source.'));

      await scheduler.tick();

      expect(orchestrator.noteScheduledStartFailure).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('could not start'));
      expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('already running'));
    });

    it('survives a failure to record the failure — the tick still completes and the other sources still run', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      sourcesRepo.find.mockResolvedValue([makeSource({ id: 1 }), makeSource({ id: 2 })]);
      orchestrator.runSync.mockImplementation(async (sourceId: number) => {
        if (sourceId === 1) throw new Error('boom');
        return undefined;
      });
      orchestrator.noteScheduledStartFailure.mockRejectedValue(new Error('database unavailable'));

      await expect(scheduler.tick()).resolves.toBeUndefined();
      expect(orchestrator.runSync).toHaveBeenCalledTimes(2);
    });
  });
  describe('independent sources', () => {
    const runTick = (): Promise<string> => (scheduler as unknown as { runTick(): Promise<string> }).runTick();

    it('starts every due source on its own, in the order found — no source waits for another', async () => {
      sourcesRepo.find.mockResolvedValue([makeSource({ id: 8 }), makeSource({ id: 4 })]);

      await expect(runTick()).resolves.toContain('2/2 due source(s) started');
      expect(orchestrator.runSync.mock.calls.map((call) => call[0])).toEqual([8, 4]);
    });

    it('never starts a source that is fed by uploaded files, even if one were somehow due', async () => {
      sourcesRepo.find.mockResolvedValue([makeSource({ id: 3, ingestionMethod: 'file' } as never), makeSource({ id: 4 })]);

      await expect(runTick()).resolves.toContain('1/2 due source(s) started');
      expect(orchestrator.runSync.mock.calls.map((call) => call[0])).toEqual([4]);
    });
  });
});
