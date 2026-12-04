import { ConflictException } from '@nestjs/common';
import { SyncExecutionStatus } from '../entities/sync-execution.entity';
import { HEARTBEAT_INTERVAL_MS, STALE_HEARTBEAT_MS, STALE_LOCK_MS, SyncLockService } from './sync-lock.service';
import { fakeExecutionsRepo, fakeSourceLocksRepo } from './testing/sync-test-doubles';

describe('SyncLockService — one synchronization per source, kept alive by a heartbeat, freed by its absence', () => {
  let locks: ReturnType<typeof fakeSourceLocksRepo>;
  let executions: ReturnType<typeof fakeExecutionsRepo>;
  let service: SyncLockService;

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-29T10:00:00.000Z'));
    locks = fakeSourceLocksRepo();
    executions = fakeExecutionsRepo(locks._rows);
    service = new SyncLockService(locks as never, executions as never);
  });
  afterEach(() => jest.useRealTimers());

  it('claims a free source, stamping when, by whom and with a first heartbeat', async () => {
    await service.claim(7);

    expect(locks._rows).toHaveLength(1);
    expect(locks._rows[0]).toMatchObject({ sourceId: 7, executionId: null });
    expect(locks._rows[0].heartbeatAt).toEqual(locks._rows[0].lockedAt);
    expect(locks._rows[0].owner).toMatch(/:\d+$/);
  });

  it('refuses a second claim while the holder is alive', async () => {
    await service.claim(7);
    await expect(service.claim(7)).rejects.toThrow(ConflictException);
    await expect(service.claim(7)).rejects.toThrow('A sync is already running for this source.');
  });

  it('does not take a lock whose heartbeat is recent, however old the lock itself is', async () => {
    const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
    await locks.insert({ sourceId: 7, lockedAt: old, heartbeatAt: new Date(Date.now() - 60_000) });
    await expect(service.claim(7)).rejects.toThrow(ConflictException);
  });

  it('takes over a lock whose heartbeat stopped, after minutes — not after an hour — and marks the run it held as failed', async () => {
    await locks.insert({ sourceId: 7, lockedAt: new Date(Date.now() - 30 * 60 * 1000), heartbeatAt: new Date(Date.now() - STALE_HEARTBEAT_MS - 1000) });
    executions._rows.push({ id: 1, source: { id: 7 }, status: SyncExecutionStatus.RUNNING });
    executions._rows.push({ id: 2, source: { id: 8 }, status: SyncExecutionStatus.RUNNING }); // another source: untouched

    await expect(service.claim(7)).resolves.toBeUndefined();

    expect(executions._rows[0]).toMatchObject({ status: SyncExecutionStatus.FAILED, errorSummary: expect.stringContaining('interrupted') });
    expect(executions._rows[0].finishedAt).toBeInstanceOf(Date);
    expect(executions._rows[1].status).toBe(SyncExecutionStatus.RUNNING);
    expect(locks._rows[0].heartbeatAt!.getTime()).toBe(Date.now());
  });

  it('judges a lock written before heartbeats existed by its claim time, generously (an hour)', async () => {
    await locks.insert({ sourceId: 7, lockedAt: new Date(Date.now() - 20 * 60 * 1000) });
    await expect(service.claim(7)).rejects.toThrow(ConflictException);
    locks._rows[0].lockedAt = new Date(Date.now() - STALE_LOCK_MS - 1000);
    await expect(service.claim(7)).resolves.toBeUndefined();
  });

  it('lets exactly one of two contenders win the takeover of a stale lock', async () => {
    const stale = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await locks.insert({ sourceId: 7, lockedAt: stale, heartbeatAt: stale });
    const results = await Promise.allSettled([service.claim(7), service.claim(7)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
  });

  it('keeps the heartbeat fresh while a run is alive, and stops when told to', async () => {
    await service.claim(7);
    const claimedAt = locks._rows[0].heartbeatAt!.getTime();
    const stop = service.startHeartbeat(7);

    jest.advanceTimersByTime(HEARTBEAT_INTERVAL_MS * 2 + 10);
    await Promise.resolve();
    expect(locks.update).toHaveBeenCalledTimes(2);
    expect(locks._rows[0].heartbeatAt!.getTime()).toBeGreaterThan(claimedAt);

    stop();
    jest.advanceTimersByTime(HEARTBEAT_INTERVAL_MS * 3);
    expect(locks.update).toHaveBeenCalledTimes(2);
  });

  it('a heartbeat that fails is logged and never thrown — the next beat tries again', async () => {
    await service.claim(7);
    locks.update.mockRejectedValueOnce(new Error('database away'));
    const stop = service.startHeartbeat(7);
    jest.advanceTimersByTime(HEARTBEAT_INTERVAL_MS + 10);
    await Promise.resolve();
    await Promise.resolve();
    stop();
    expect(locks.update).toHaveBeenCalledTimes(1);
  });

  it('records which execution holds the lock, and frees it on release', async () => {
    await service.claim(7);
    await service.attachExecution(7, 42);
    expect(locks._rows[0].executionId).toBe(42);
    await service.release(7);
    expect(locks._rows).toHaveLength(0);
    await expect(service.claim(7)).resolves.toBeUndefined();
  });

  describe('the start-up sweep', () => {
    it('removes a lock nobody has kept alive and marks a run that says "running" but has no lock as failed', async () => {
      await locks.insert({ sourceId: 1, lockedAt: new Date(Date.now() - 2 * 60 * 60 * 1000), heartbeatAt: new Date(Date.now() - 2 * 60 * 60 * 1000) }); // stale
      await locks.insert({ sourceId: 2, lockedAt: new Date(), heartbeatAt: new Date() }); // alive: another instance's run
      executions._rows.push({ id: 1, source: { id: 3 }, status: SyncExecutionStatus.RUNNING }); // no lock row at all: cut off by a stop
      executions._rows.push({ id: 2, source: { id: 2 }, status: SyncExecutionStatus.RUNNING }); // its lock is alive: another instance is running it

      await service.onApplicationBootstrap();

      expect(locks._rows.map((r) => r.sourceId)).toEqual([2]);
      expect(executions._rows[0].status).toBe(SyncExecutionStatus.FAILED);
      expect(executions._rows[1].status).toBe(SyncExecutionStatus.RUNNING);
    });

    it('never blocks the start of the application, whatever goes wrong', async () => {
      locks.find.mockRejectedValueOnce(new Error('no database'));
      await expect(service.onApplicationBootstrap()).resolves.toBeUndefined();
    });
  });
});
