import { ConflictException } from '@nestjs/common';
import { FindOperator } from 'typeorm';
import { PausedReason, RunStatus, RunTrigger, ScheduleType, SourceHealth } from '../reading-ingestion/reading-source.constants';
import { AdapterError, BatchHandler, PollResult, ReadingSourceAdapter } from './adapters/reading-source-adapter.interface';
import { ReadingSourceRunnerService } from './reading-source-runner.service';

const BATCH = { batchKey: 'b', content: Buffer.from('x'), contentType: 'text/csv', receivedAt: new Date() };

describe('ReadingSourceRunnerService (retries, backoff, circuit breaker, authentication failures)', () => {
  /** The source row as the database holds it. The runner is handed a COPY (what it read when the run started) and writes back through `update`. */
  let source: Record<string, unknown>;
  let runs: Array<Record<string, unknown>>;
  let updates: Array<{ criteria: unknown; patch: Record<string, unknown> }>;
  let poll: jest.Mock<Promise<PollResult>, [unknown, BatchHandler]>;
  let adapter: Partial<ReadingSourceAdapter> & { mode: 'pull' | 'push' };
  let lockHeld: boolean;
  let released: number;
  let pipelineResult: Record<string, unknown>;
  let waits: number[];
  let runner: ReadingSourceRunnerService;
  let sweep: { set: unknown; where: unknown; params: unknown; affected: number };

  /** Does the row satisfy a typeorm criteria object (equality, and `IsNull()`)? A number is the row id. */
  const matches = (criteria: unknown): boolean => {
    if (typeof criteria === 'number') return criteria === source.id;
    return Object.entries(criteria as Record<string, unknown>).every(([key, wanted]) => (wanted instanceof FindOperator ? wanted.type === 'isNull' && source[key] === null : source[key] === wanted));
  };

  beforeEach(() => {
    source = {
      id: 3, code: 'rest-1', name: 'REST', adapterKey: 'rest_pull', isLegacy: false, enabled: true, paused: false, pausedReason: null, config: {}, authConfigEncrypted: null, webhookSecretEncrypted: null,
      mapping: null, scheduleType: ScheduleType.INTERVAL, scheduleValue: '60', timezone: 'Asia/Dubai', retryPolicy: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 8000 }, breakerThreshold: 3, expectation: null,
      networkAllowlist: null, checkpoint: null, healthStatus: SourceHealth.IDLE, lastAttemptAt: null, lastSuccessAt: null, lastFailureAt: null, lastError: null, lastMessageAt: null, consecutiveFailures: 0, nextRunAt: null,
    };
    runs = [];
    updates = [];
    lockHeld = false;
    released = 0;
    waits = [];
    pipelineResult = { kind: 'processed', payloadId: 1, rowsReceived: 4, readingsInserted: 3, readingsDuplicate: 1, readingsConflict: 0, readingsAnomaly: 1, rowsRejected: 0 };
    poll = jest.fn(async (_ctx, handle) => {
      await handle(BATCH);
      return { checkpoint: { since: '2026-11-19T10:00:00.000Z' } };
    });
    adapter = { key: 'rest_pull', mode: 'pull', poll };
    const sourcesRepo = {
      createQueryBuilder: () => ({ addSelect: () => ({ where: () => ({ getOne: async () => ({ ...source }) }) }) }),
      findOne: jest.fn(async () => ({ ...source })),
      update: jest.fn(async (criteria: unknown, patch: Record<string, unknown>) => {
        updates.push({ criteria, patch });
        if (matches(criteria)) Object.assign(source, patch);
      }),
    };
    sweep = { set: null, where: null, params: null, affected: 0 };
    const sweepBuilder = {
      update: () => sweepBuilder,
      set: (v: unknown) => ((sweep.set = v), sweepBuilder),
      where: (w: unknown, p: unknown) => ((sweep.where = w), (sweep.params = p), sweepBuilder),
      execute: async () => ({ affected: sweep.affected }),
    };
    const runsRepo = { createQueryBuilder: () => sweepBuilder, create: (v: Record<string, unknown>) => ({ id: 70, batchesReceived: 0, batchesDuplicate: 0, batchesFailed: 0, readingsReceived: 0, readingsInserted: 0, readingsDuplicate: 0, readingsConflict: 0, readingsAnomaly: 0, rowsRejected: 0, attempts: 1, ...v }), save: jest.fn(async (r: Record<string, unknown>) => { runs.push({ ...r }); return r; }) };
    const registry = { get: () => adapter };
    const pipeline = { processBatch: jest.fn(async () => pipelineResult) };
    const locks = { acquire: jest.fn(async () => (lockHeld ? null : { release: async () => void (released += 1) })) };
    runner = new ReadingSourceRunnerService(sourcesRepo as never, runsRepo as never, registry as never, pipeline as never, locks as never);
    runner.delay = async (ms) => void waits.push(ms);
  });

  const run = () => runner.run(3, { trigger: RunTrigger.MANUAL, userId: 5 });
  const failedBatch = (over: Record<string, unknown> = {}) => ({ kind: 'failed', payloadId: 1, rowsReceived: 0, readingsInserted: 0, readingsDuplicate: 0, readingsConflict: 0, readingsAnomaly: 0, rowsRejected: 0, message: 'bad payload', ...over });

  it('a clean run adds up the batches, records the success and schedules the next run with the new checkpoint', async () => {
    const report = await run();
    expect(report.busy).toBe(false);
    expect(report.run).toMatchObject({ status: RunStatus.SUCCEEDED, batchesReceived: 1, readingsReceived: 4, readingsInserted: 3, readingsDuplicate: 1, readingsAnomaly: 1, attempts: 1, triggeredBy: 5 });
    expect(source).toMatchObject({ healthStatus: SourceHealth.HEALTHY, consecutiveFailures: 0, paused: false, checkpoint: { since: '2026-11-19T10:00:00.000Z' } });
    expect(source.nextRunAt).toBeInstanceOf(Date);
    expect(released).toBe(1);
  });

  it('counts duplicate batches; a batch that failed next to one that worked is a PARTIALLY failed run — not a failure of the source — that holds the checkpoint', async () => {
    const results = [{ ...pipelineResult }, failedBatch()];
    poll.mockImplementationOnce(async (_ctx, handle) => {
      for (const r of results) {
        pipelineResult = r;
        await handle(BATCH);
      }
      return { checkpoint: { since: '2026-11-19T11:00:00.000Z' } };
    });
    const partial = await run();
    expect(partial.run).toMatchObject({ status: RunStatus.PARTIALLY_FAILED, batchesReceived: 2, batchesFailed: 1, checkpoint: null, errorSummary: '1 of 2 batch(es) could not be processed: bad payload' });
    expect(source).toMatchObject({ consecutiveFailures: 0, checkpoint: null }); // one good batch: the source works; the failed one is fetched again, so the checkpoint stays
    pipelineResult = { kind: 'duplicate', payloadId: 1, rowsReceived: 0, readingsInserted: 0, readingsDuplicate: 0, readingsConflict: 0, readingsAnomaly: 0, rowsRejected: 0 };
    expect((await run()).run).toMatchObject({ status: RunStatus.SUCCEEDED, batchesDuplicate: 1 });
    expect(source.checkpoint).toEqual({ since: '2026-11-19T10:00:00.000Z' });
  });

  describe('a run in which EVERY batch failed', () => {
    it('is a FAILED run: it counts toward the circuit breaker, names the reason, and does not advance the checkpoint', async () => {
      pipelineResult = failedBatch({ message: 'Every one of the 12 row(s) was rejected — nothing was stored' });
      const report = await run();
      expect(report.run).toMatchObject({ status: RunStatus.FAILED, errorKind: 'permanent', batchesFailed: 1, checkpoint: null });
      expect(report.run?.errorSummary).toBe('The batch of this run could not be processed: Every one of the 12 row(s) was rejected — nothing was stored');
      expect(source).toMatchObject({ consecutiveFailures: 1, checkpoint: null, healthStatus: SourceHealth.DEGRADED });
      expect(source.lastError).toMatch(/could not be processed/);
    });

    it('opens the circuit after the threshold — a source that only ever delivers unusable data stops being polled', async () => {
      pipelineResult = failedBatch();
      for (let i = 0; i < 3; i += 1) await run();
      expect(source).toMatchObject({ consecutiveFailures: 3, paused: true, pausedReason: PausedReason.CIRCUIT_BREAKER, nextRunAt: null, healthStatus: SourceHealth.DOWN });
    });

    it('is not declared when the only "failures" are batches that another process is handling right now (try again shortly)', async () => {
      pipelineResult = failedBatch({ retryable: true, message: 'This batch is being processed' });
      const report = await run();
      expect(report.run).toMatchObject({ status: RunStatus.PARTIALLY_FAILED });
      expect(source.consecutiveFailures).toBe(0);
    });
  });

  describe('an administrator acts while the run is in flight — the run must not undo it', () => {
    it('a source paused by hand during the run stays paused with its own reason, and is not rescheduled', async () => {
      poll.mockImplementationOnce(async (_ctx, handle) => {
        await handle(BATCH);
        Object.assign(source, { paused: true, pausedReason: PausedReason.MANUAL, nextRunAt: null }); // the administrator clicks Pause
        return { checkpoint: { since: '2026-11-19T10:00:00.000Z' } };
      });
      await run();
      expect(source).toMatchObject({ paused: true, pausedReason: PausedReason.MANUAL, nextRunAt: null, healthStatus: SourceHealth.PAUSED });
      expect(updates.some((u) => 'paused' in u.patch || 'nextRunAt' in u.patch)).toBe(false); // nothing of the pause / schedule was written by the run
    });

    it('a failing run does not replace a manual pause with the circuit-breaker reason', async () => {
      Object.assign(source, { consecutiveFailures: 2 });
      poll.mockImplementationOnce(async () => {
        Object.assign(source, { paused: true, pausedReason: PausedReason.MANUAL, nextRunAt: null });
        throw new AdapterError('permanent', 'HTTP 500');
      });
      await run();
      expect(source).toMatchObject({ paused: true, pausedReason: PausedReason.MANUAL, consecutiveFailures: 3 });
    });

    it('a source disabled during the run is not put back in the scheduler\'s queue', async () => {
      poll.mockImplementationOnce(async (_ctx, handle) => {
        await handle(BATCH);
        Object.assign(source, { enabled: false, nextRunAt: null });
        return {};
      });
      await run();
      expect(source).toMatchObject({ enabled: false, nextRunAt: null });
    });

    it('the pause an authentication failure opens is written only while the source is not paused — and the next start only for the schedule it has now', async () => {
      poll.mockRejectedValue(new AdapterError('auth', 'refused'));
      await run();
      const pause = updates.find((u) => u.patch.paused === true);
      expect(pause?.criteria).toEqual({ id: 3, paused: false });
      expect(pause?.patch).toEqual({ paused: true, pausedReason: PausedReason.AUTH_FAILURE, nextRunAt: null });
      poll.mockReset();
      poll.mockImplementation(async (_ctx, handle) => {
        await handle(BATCH);
        return {};
      });
      Object.assign(source, { paused: false, pausedReason: null, consecutiveFailures: 0 });
      updates = [];
      await run();
      const next = updates.find((u) => 'nextRunAt' in u.patch);
      expect(next?.criteria).toEqual({ id: 3, enabled: true, paused: false, scheduleType: ScheduleType.INTERVAL, scheduleValue: '60', timezone: 'Asia/Dubai' });
    });

    it('the health fields are written on their own: no pause, schedule or enabled flag travels with them', async () => {
      await run();
      const health = updates[0].patch;
      expect(Object.keys(health).sort()).toEqual(['checkpoint', 'consecutiveFailures', 'healthStatus', 'lastAttemptAt', 'lastError', 'lastFailureAt', 'lastSuccessAt']);
    });
  });

  describe('failAbandonedRuns (a pulled run whose process died stays RUNNING for ever)', () => {
    it('closes runs that have been running far longer than any run can take — never a stream session — and reports how many', async () => {
      sweep.affected = 2;
      const now = new Date('2026-11-20T12:00:00.000Z');
      expect(await runner.failAbandonedRuns(now)).toBe(2);
      expect(sweep.set).toMatchObject({ status: RunStatus.FAILED, finishedAt: now, errorKind: 'permanent', errorSummary: expect.stringContaining('did not finish') });
      expect(sweep.where).toMatch(/status = :running/);
      expect(sweep.where).toMatch(/<> :stream/); // the stream worker owns its sessions
      expect(sweep.params).toMatchObject({ running: RunStatus.RUNNING, stream: RunTrigger.STREAM, cutoff: new Date('2026-11-20T10:00:00.000Z') });
    });

    it('says 0 when there is nothing to close, and touches no source', async () => {
      expect(await runner.failAbandonedRuns()).toBe(0);
      expect(updates).toEqual([]);
    });
  });

  it('retries a TRANSIENT failure with exponential backoff and jitter, and succeeds on the third attempt', async () => {
    poll.mockRejectedValueOnce(new AdapterError('transient', 'ECONNREFUSED')).mockRejectedValueOnce(new AdapterError('transient', 'ECONNREFUSED'));
    const report = await run();
    expect(poll).toHaveBeenCalledTimes(3);
    expect(report.run).toMatchObject({ status: RunStatus.SUCCEEDED, attempts: 3 });
    expect(waits).toHaveLength(2);
    expect(waits[0]).toBeGreaterThanOrEqual(500);
    expect(waits[0]).toBeLessThanOrEqual(1000);
    expect(waits[1]).toBeGreaterThanOrEqual(1000);
    expect(waits[1]).toBeLessThanOrEqual(2000);
  });

  it('waits at least as long as the source asked (Retry-After) before retrying a rate-limited request — never sooner than our own backoff either', async () => {
    poll.mockRejectedValueOnce(new AdapterError('transient', 'The API answered HTTP 429 (it is limiting requests).', 45_000)).mockRejectedValueOnce(new AdapterError('transient', 'The API answered HTTP 503.', 100));
    const report = await run();
    expect(report.run).toMatchObject({ status: RunStatus.SUCCEEDED, attempts: 3 });
    expect(waits[0]).toBe(45_000);
    expect(waits[1]).toBeGreaterThanOrEqual(1000); // a tiny Retry-After never shortens the backoff
  });

  it('gives up after the allowed attempts: the run is UNREACHABLE and the source retries soon (growing pause), still unpaused', async () => {
    poll.mockRejectedValue(new AdapterError('transient', 'ETIMEDOUT'));
    const report = await run();
    expect(poll).toHaveBeenCalledTimes(3);
    expect(report.run).toMatchObject({ status: RunStatus.UNREACHABLE, attempts: 3, errorKind: 'transient', errorSummary: 'ETIMEDOUT' });
    expect(source).toMatchObject({ consecutiveFailures: 1, paused: false, healthStatus: SourceHealth.DEGRADED, lastError: 'ETIMEDOUT' });
    expect((source.nextRunAt as Date).getTime() - Date.now()).toBeLessThan(2 * 60_000);
  });

  it('an AUTHENTICATION failure is never retried: one attempt, the source is paused for an administrator, no next run', async () => {
    poll.mockRejectedValue(new AdapterError('auth', 'the server refused the credentials'));
    const report = await run();
    expect(poll).toHaveBeenCalledTimes(1);
    expect(waits).toEqual([]);
    expect(report.run).toMatchObject({ status: RunStatus.AUTH_FAILED, attempts: 1, errorKind: 'auth' });
    expect(source).toMatchObject({ paused: true, pausedReason: PausedReason.AUTH_FAILURE, nextRunAt: null, healthStatus: SourceHealth.NEEDS_ATTENTION });
    // and a paused source cannot be run again until it is resumed
    await expect(run()).rejects.toThrow(ConflictException);
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it('permanent and configuration errors are not retried either', async () => {
    poll.mockRejectedValue(new AdapterError('permanent', 'HTTP 404'));
    expect((await run()).run).toMatchObject({ status: RunStatus.FAILED, attempts: 1 });
    expect(poll).toHaveBeenCalledTimes(1);
    poll.mockRejectedValue(new Error('something unexpected'));
    expect((await run()).run).toMatchObject({ status: RunStatus.FAILED, errorKind: 'permanent', errorSummary: expect.stringContaining('Unexpected error') });
  });

  it('opens the circuit breaker after the threshold of failed runs in a row and stops scheduling', async () => {
    poll.mockRejectedValue(new AdapterError('permanent', 'HTTP 500 loop'));
    for (let i = 0; i < 3; i++) await run();
    expect(source).toMatchObject({ consecutiveFailures: 3, paused: true, pausedReason: PausedReason.CIRCUIT_BREAKER, nextRunAt: null, healthStatus: SourceHealth.DOWN });
    await expect(run()).rejects.toThrow(/paused/);
  });

  it('reports "busy" without starting anything when another run holds the source lock', async () => {
    lockHeld = true;
    expect(await run()).toEqual({ busy: true, run: null });
    expect(runs).toHaveLength(0);
    expect(poll).not.toHaveBeenCalled();
  });

  it('refuses a disabled source, the legacy source (the nightly job runs it) and a push source (it is not polled)', async () => {
    source.enabled = false;
    await expect(run()).rejects.toThrow(/disabled/);
    source.enabled = true;
    source.isLegacy = true;
    await expect(run()).rejects.toThrow(/nightly SFTP job/);
    source.isLegacy = false;
    adapter = { key: 'webhook', mode: 'push' };
    await expect(run()).rejects.toThrow(/receives its readings/);
  });
});
