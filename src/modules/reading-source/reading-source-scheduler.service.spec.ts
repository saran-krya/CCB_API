import { ScheduleType } from '../reading-ingestion/reading-source.constants';
import { ReadingSourceSchedulerService } from './reading-source-scheduler.service';

const src = (id: number, over: Record<string, unknown> = {}) => ({ id, code: `s-${id}`, adapterKey: 'rest_pull', scheduleType: ScheduleType.INTERVAL, enabled: true, paused: false, isLegacy: false, nextRunAt: new Date(0), ...over });

describe('ReadingSourceSchedulerService (which sources are due, one at a time, never twice, never in a way that stops the others)', () => {
  let rows: Array<ReturnType<typeof src>>;
  let findArgs: unknown[];
  let runner: { run: jest.Mock; failAbandonedRuns: jest.Mock };
  let recorded: Array<{ name: string; summary: string | null | undefined }>;
  let purge: jest.Mock;
  let failAbandoned: jest.Mock;
  let env: Record<string, string | undefined>;
  let scheduler: ReadingSourceSchedulerService;
  const modes: Record<string, 'pull' | 'push' | 'stream'> = { rest_pull: 'pull', sftp: 'pull', webhook: 'push', mqtt: 'stream' };

  beforeEach(() => {
    rows = [];
    findArgs = [];
    env = {};
    recorded = [];
    runner = { run: jest.fn(async () => ({ busy: false, run: { id: 1 } })), failAbandonedRuns: jest.fn(async () => 0) };
    purge = jest.fn(async () => ({ purged: 2, failed: 0 }));
    failAbandoned = jest.fn(async () => 1);
    const sources = { find: jest.fn(async (args: unknown) => { findArgs.push(args); return rows; }) };
    const registry = { has: (k: string) => k in modes, get: (k: string) => ({ mode: modes[k] }) };
    const taskRunLog = {
      record: jest.fn(async (name: string, fn: () => Promise<unknown>, opts?: { summarize?: (r: never) => string }) => {
        const result = await fn();
        recorded.push({ name, summary: opts?.summarize?.(result as never) });
        return result;
      }),
    };
    scheduler = new ReadingSourceSchedulerService(sources as never, runner as never, registry as never, { purgeExpired: purge, failAbandoned } as never, taskRunLog as never, { get: (k: string) => env[k] } as never);
  });

  it('asks only for enabled, un-paused, non-legacy sources whose time has come, oldest first', async () => {
    await scheduler.findDue(new Date('2026-11-19T10:00:00Z'));
    const where = (findArgs[0] as { where: Record<string, unknown>; order: Record<string, string> }).where;
    expect(where).toMatchObject({ enabled: true, paused: false, isLegacy: false });
    expect(where.nextRunAt).toBeDefined();
    expect((findArgs[0] as { order: Record<string, string> }).order).toEqual({ nextRunAt: 'ASC' });
  });

  it('runs only interval / cron sources of PULL adapters — never a webhook, an MQTT stream, a manual source or a source of an unknown type', async () => {
    rows = [src(1), src(2, { adapterKey: 'webhook' }), src(3, { adapterKey: 'mqtt' }), src(4, { scheduleType: ScheduleType.MANUAL }), src(5, { adapterKey: 'gone' }), src(6, { scheduleType: ScheduleType.CRON, adapterKey: 'sftp' })];
    const due = await scheduler.findDue(new Date());
    expect(due.map((s) => s.id)).toEqual([1, 6]);
  });

  it('runs each due source with the SCHEDULED trigger, one after the other', async () => {
    const order: number[] = [];
    runner.run.mockImplementation(async (id: number) => {
      order.push(id);
      await new Promise((r) => setTimeout(r, 5));
      order.push(-id);
      return { busy: false, run: { id } };
    });
    const result = await scheduler.runDue([src(1), src(2)] as never);
    expect(order).toEqual([1, -1, 2, -2]); // never two at once
    expect(runner.run).toHaveBeenCalledWith(1, { trigger: 'scheduled' });
    expect(result).toEqual({ due: 2, started: 2, busy: 0, failedToStart: 0 });
  });

  it('a source another node is running (lock held) is counted as busy, not as started', async () => {
    runner.run.mockResolvedValueOnce({ busy: true, run: null });
    expect(await scheduler.runDue([src(1), src(2)] as never)).toEqual({ due: 2, started: 1, busy: 1, failedToStart: 0 });
  });

  it('one source that cannot even start never stops the others in the same tick', async () => {
    runner.run.mockRejectedValueOnce(new Error('This source is paused')).mockResolvedValueOnce({ busy: false, run: { id: 2 } });
    expect(await scheduler.runDue([src(1), src(2)] as never)).toEqual({ due: 2, started: 1, busy: 0, failedToStart: 1 });
  });

  it('the same source is never started twice by overlapping ticks of this node', async () => {
    let release: () => void = () => undefined;
    runner.run.mockImplementationOnce(() => new Promise((r) => { release = () => r({ busy: false, run: { id: 1 } }); }));
    const first = scheduler.runDue([src(1)] as never);
    const second = await scheduler.runDue([src(1)] as never);
    expect(second).toEqual({ due: 1, started: 0, busy: 1, failedToStart: 0 });
    release();
    await first;
    expect(runner.run).toHaveBeenCalledTimes(1);
  });

  describe('the cron tick', () => {
    it('leaves no trace when nothing is due (no Background Jobs row once a minute)', async () => {
      await scheduler.tick();
      expect(recorded).toEqual([]);
      expect(runner.run).not.toHaveBeenCalled();
    });

    it('records one Background Jobs entry, with a summary, when it ran something', async () => {
      rows = [src(1), src(2)];
      await scheduler.tick();
      expect(recorded).toEqual([{ name: 'reading-sources:scheduled-runs', summary: '2/2 due source(s) run' }]);
    });

    it('does nothing at all when READING_SOURCES_SCHEDULER=false (e.g. an API-only node)', async () => {
      env.READING_SOURCES_SCHEDULER = 'false';
      rows = [src(1)];
      await scheduler.tick();
      await scheduler.purgeRawPayloads();
      expect(runner.run).not.toHaveBeenCalled();
      expect(purge).not.toHaveBeenCalled();
    });

    it('never throws into the cron runner', async () => {
      const broken = new ReadingSourceSchedulerService({ find: async () => { throw new Error('db down'); } } as never, runner as never, { has: () => true, get: () => ({ mode: 'pull' }) } as never, { purgeExpired: async () => { throw new Error('disk gone'); } } as never, { record: async (_n: string, fn: () => Promise<unknown>) => fn() } as never, { get: () => undefined } as never);
      await expect(broken.tick()).resolves.toBeUndefined();
      await expect(broken.purgeRawPayloads()).resolves.toBeUndefined();
    });
  });

  it('every ten minutes batches left unfinished by a stopped server are marked failed (so they are visible and retried on re-delivery) — silently, with no Background Jobs row', async () => {
    await scheduler.failAbandonedBatches();
    expect(failAbandoned).toHaveBeenCalledTimes(1);
    expect(runner.failAbandonedRuns).toHaveBeenCalledTimes(1); // the same job closes pulled runs whose process died
    expect(recorded).toEqual([]);
    env.READING_SOURCES_SCHEDULER = 'false';
    await scheduler.failAbandonedBatches();
    expect(failAbandoned).toHaveBeenCalledTimes(1); // off on this node
    expect(runner.failAbandonedRuns).toHaveBeenCalledTimes(1);
    env.READING_SOURCES_SCHEDULER = undefined;
    failAbandoned.mockRejectedValueOnce(new Error('db down'));
    await expect(scheduler.failAbandonedBatches()).resolves.toBeUndefined(); // never throws into the cron runner
    expect(runner.failAbandonedRuns).toHaveBeenCalledTimes(2); // one sweep failing does not skip the other
    runner.failAbandonedRuns.mockRejectedValueOnce(new Error('db down'));
    await expect(scheduler.failAbandonedBatches()).resolves.toBeUndefined();
  });

  it('the nightly retention job asks the raw store to purge expired payloads (it deletes only what carries a retention date) and records the counts', async () => {
    await scheduler.purgeRawPayloads();
    expect(purge).toHaveBeenCalledWith();
    expect(recorded).toEqual([{ name: 'reading-sources:raw-retention', summary: '2 purged, 0 failed' }]);
  });
});
