import { Logger } from '@nestjs/common';
import { Repository } from 'typeorm';
import { TaskRunLogService } from '../../../task-run-log/task-run-log.service';
import { IntegrationSource, IntegrationSourceType } from '../entities/integration-source.entity';
import { SyncTriggerType, SyncType } from '../entities/sync-execution.entity';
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
  let orchestrator: { runSync: jest.Mock };
  let taskRunLog: { record: jest.Mock };
  let scheduler: SyncSchedulerService;

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);

    sourcesRepo = { find: jest.fn().mockResolvedValue([]) };
    orchestrator = { runSync: jest.fn().mockResolvedValue(undefined) };
    // A pass-through stand-in: it runs `fn` immediately and resolves/rejects with whatever `fn` does, so
    // every assertion below observes tick()'s/runTick()'s real, unwrapped behavior -- same convention as
    // SessionRetentionScheduler's own spec (src/auth/session-retention.scheduler.spec.ts).
    taskRunLog = { record: jest.fn((_name: string, fn: () => Promise<unknown>) => fn()) };

    scheduler = new SyncSchedulerService(
      sourcesRepo as unknown as Repository<IntegrationSource>,
      orchestrator as unknown as SyncOrchestratorService,
      taskRunLog as unknown as TaskRunLogService,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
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
});
