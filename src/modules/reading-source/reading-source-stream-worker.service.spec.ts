import { PausedReason, RunStatus, RunTrigger, ScheduleType, SourceHealth } from '../reading-ingestion/reading-source.constants';
import { AdapterError, BatchHandler, StreamHooks } from './adapters/reading-source-adapter.interface';
import { ReadingSourceStreamWorker, sessionVersion } from './reading-source-stream-worker.service';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const BATCH = { batchKey: 'mqtt x', content: Buffer.from('[]'), contentType: 'application/json', fileName: null, receivedAt: new Date() };
const result = (over: Record<string, unknown> = {}) => ({ kind: 'processed', payloadId: 1, rowsReceived: 4, readingsInserted: 3, readingsDuplicate: 1, readingsConflict: 0, readingsAnomaly: 0, rowsRejected: 0, ...over });

describe('ReadingSourceStreamWorker (D7: MQTT sessions in the separate worker — one per source, reconciled with the registry)', () => {
  let eligible: Array<Record<string, unknown>>;
  let sourceUpdates: Array<Record<string, unknown>>;
  let runSaves: Array<Record<string, unknown>>;
  let runDeletes: number[];
  let staleCleanups: number;
  let started: Array<{ ctx: { source: { code: string }; config: Record<string, unknown> }; handle: BatchHandler; hooks: StreamHooks; stop: jest.Mock }>;
  let startStream: jest.Mock;
  let processBatch: jest.Mock;
  let lockHeld: boolean;
  let released: number;
  let lostCallbacks: Array<() => void>;
  let worker: ReadingSourceStreamWorker;

  const source = (over: Record<string, unknown> = {}) => ({
    id: 8, code: 'mqtt-1', name: 'MQTT', adapterKey: 'mqtt', isLegacy: false, enabled: true, paused: false, pausedReason: null, config: { brokerUrl: 'mqtts://b:8883', topics: ['t/#'] }, authConfigEncrypted: null, webhookSecretEncrypted: null,
    mapping: null, scheduleType: ScheduleType.STREAM, scheduleValue: null, timezone: 'Asia/Dubai', retryPolicy: null, breakerThreshold: 3, expectation: null, networkAllowlist: null, checkpoint: null,
    healthStatus: SourceHealth.IDLE, lastAttemptAt: null, lastSuccessAt: null, lastFailureAt: null, lastError: null, lastMessageAt: null, consecutiveFailures: 0, nextRunAt: null, ...over,
  });

  beforeEach(() => {
    eligible = [source()];
    sourceUpdates = [];
    runSaves = [];
    runDeletes = [];
    staleCleanups = 0;
    started = [];
    lockHeld = false;
    released = 0;
    lostCallbacks = [];
    processBatch = jest.fn(async () => result());
    startStream = jest.fn(async (ctx, handle, hooks) => {
      const stop = jest.fn(async () => undefined);
      started.push({ ctx, handle, hooks, stop });
      return { stop };
    });
    const sourcesRepo = {
      createQueryBuilder: () => ({ addSelect: () => ({ where: () => ({ getMany: async () => eligible }) }) }),
      // the current row, as a copy (the recorder applies the health rules to it)
      findOne: jest.fn(async ({ where }: { where: { id: number } }) => {
        const row = eligible.find((s) => s.id === where.id);
        return row ? { ...row } : null;
      }),
      update: jest.fn(async (_criteria: unknown, patch: Record<string, unknown>) => void sourceUpdates.push(patch)),
    };
    let runId = 100;
    const runsRepo = {
      create: (v: Record<string, unknown>) => ({ id: ++runId, batchesReceived: 0, batchesDuplicate: 0, batchesFailed: 0, readingsReceived: 0, readingsInserted: 0, readingsDuplicate: 0, readingsConflict: 0, readingsAnomaly: 0, rowsRejected: 0, attempts: 1, ...v }),
      save: jest.fn(async (r: Record<string, unknown>) => { runSaves.push({ ...r }); return r; }),
      delete: jest.fn(async (id: number) => void runDeletes.push(id)),
      createQueryBuilder: () => ({ update: () => ({ set: () => ({ where: () => ({ execute: async () => void (staleCleanups += 1) }) }) }) }),
    };
    const registry = { has: (k: string) => k === 'mqtt', get: () => ({ mode: 'stream', startStream }) };
    const locks = { acquire: jest.fn(async () => (lockHeld ? null : { release: async () => void (released += 1), onLost: (cb: () => void) => void lostCallbacks.push(cb) })) };
    worker = new ReadingSourceStreamWorker(sourcesRepo as never, runsRepo as never, registry as never, { processBatch } as never, locks as never, { get: () => undefined } as never);
  });

  afterEach(async () => {
    await worker.stop();
  });

  const lastUpdate = () => sourceUpdates[sourceUpdates.length - 1];
  const lastRun = () => runSaves[runSaves.length - 1];

  it('starts ONE session per eligible stream source: takes the stream lock, opens a stream run, subscribes through the adapter', async () => {
    await worker.reconcile();
    expect(startStream).toHaveBeenCalledTimes(1);
    expect(started[0].ctx.source.code).toBe('mqtt-1');
    expect(started[0].ctx.config).toMatchObject({ topics: ['t/#'] });
    expect(runSaves[0]).toMatchObject({ trigger: RunTrigger.STREAM, status: RunStatus.RUNNING });
    expect(staleCleanups).toBe(1); // a session left running by a worker that died is closed before the new one opens
    expect(worker.activeSources).toEqual([8]);
    await worker.reconcile();
    expect(startStream).toHaveBeenCalledTimes(1); // not twice
  });

  it('a lock lost while a session runs (the database connection that held it dropped) closes the session as failed; the next check reopens it', async () => {
    await worker.reconcile();
    expect(lostCallbacks).toHaveLength(1);
    lostCallbacks[0]();
    await flush();
    await flush();
    expect(started[0].stop).toHaveBeenCalledTimes(1);
    expect(lastRun()).toMatchObject({ status: RunStatus.FAILED, errorKind: 'transient' });
    expect(worker.activeSources).toEqual([]);
    expect(released).toBe(1);
    await worker.reconcile();
    expect(startStream).toHaveBeenCalledTimes(2); // the source is still enabled: a new session, a new lock
  });

  it('a source another worker holds (lock taken) gets no session and no run record', async () => {
    lockHeld = true;
    await worker.reconcile();
    expect(startStream).not.toHaveBeenCalled();
    expect(runSaves).toEqual([]);
    expect(worker.activeSources).toEqual([]);
  });

  it('every batch goes through the shared pipeline with the session\'s run, adds to the run, and is the source\'s heartbeat', async () => {
    await worker.reconcile();
    expect(await started[0].handle(BATCH)).toEqual({ status: 'processed' });
    expect(processBatch.mock.calls[0][1]).toMatchObject({ trigger: RunTrigger.STREAM });
    expect(lastRun()).toMatchObject({ batchesReceived: 1, readingsReceived: 4, readingsInserted: 3, readingsDuplicate: 1 });
    expect(lastUpdate()).toMatchObject({ consecutiveFailures: 0, healthStatus: SourceHealth.HEALTHY });
    expect(lastUpdate().lastMessageAt).toBeInstanceOf(Date);
    processBatch.mockResolvedValueOnce(result({ kind: 'duplicate' }));
    expect((await started[0].handle(BATCH)).status).toBe('duplicate');
    processBatch.mockResolvedValueOnce(result({ kind: 'failed', message: 'bad payload' }));
    expect(await started[0].handle(BATCH)).toEqual({ status: 'failed', message: 'bad payload' });
    expect(lastRun()).toMatchObject({ batchesDuplicate: 1, batchesFailed: 1 });
  });

  it('stops a session whose source was disabled, paused or deleted: stream closed, run closed, lock released', async () => {
    await worker.reconcile();
    eligible = [];
    await worker.reconcile();
    expect(started[0].stop).toHaveBeenCalledTimes(1);
    expect(lastRun()).toMatchObject({ status: RunStatus.SUCCEEDED });
    expect(lastRun().finishedAt).toBeInstanceOf(Date);
    expect(released).toBe(1);
    expect(worker.activeSources).toEqual([]);
  });

  it('restarts a session with the new settings when what it depends on changed (and not for a mere health update)', async () => {
    await worker.reconcile();
    eligible = [source({ lastMessageAt: new Date(), consecutiveFailures: 2, healthStatus: SourceHealth.DEGRADED })];
    await worker.reconcile();
    expect(startStream).toHaveBeenCalledTimes(1); // health fields are not part of a session's settings
    eligible = [source({ config: { brokerUrl: 'mqtts://other:8883', topics: ['t/#'] } })];
    await worker.reconcile();
    expect(started[0].stop).toHaveBeenCalledTimes(1);
    expect(startStream).toHaveBeenCalledTimes(2);
    expect(started[1].ctx.config).toMatchObject({ brokerUrl: 'mqtts://other:8883' });
  });

  it('a refused credential pauses the source (never retried — it can lock the account) and closes the session as auth_failed', async () => {
    await worker.reconcile();
    started[0].hooks.onError(new AdapterError('auth', 'MQTT broker: the broker refused the credentials.'));
    await flush();
    await flush();
    expect(sourceUpdates.some((u) => u.paused === true && u.pausedReason === PausedReason.AUTH_FAILURE)).toBe(true);
    expect(lastRun()).toMatchObject({ status: RunStatus.AUTH_FAILED, errorKind: 'auth' });
    expect(released).toBe(1);
    expect(worker.activeSources).toEqual([]);
    // the next reconcile sees the source paused (not eligible) and does not reconnect
    eligible = [];
    await worker.reconcile();
    expect(startStream).toHaveBeenCalledTimes(1);
  });

  it('an unreachable broker only DEGRADES the source (the client reconnects by itself); the same error is written once a minute; a reconnect clears it', async () => {
    await worker.reconcile();
    const down = new AdapterError('transient', 'MQTT broker: ECONNREFUSED');
    started[0].hooks.onError(down);
    await flush();
    expect(lastUpdate()).toMatchObject({ consecutiveFailures: 1, healthStatus: SourceHealth.DEGRADED, lastError: 'MQTT broker: ECONNREFUSED' });
    const writes = sourceUpdates.length;
    for (let i = 0; i < 5; i += 1) started[0].hooks.onError(down);
    await flush();
    expect(sourceUpdates.length).toBe(writes); // the repeated reconnect errors are not written again
    expect(sourceUpdates.some((u) => u.paused === true)).toBe(false);
    expect(worker.activeSources).toEqual([8]);
    started[0].hooks.onConnected();
    await flush();
    expect(lastUpdate()).toMatchObject({ consecutiveFailures: 0, lastError: null });
  });

  it('batches that keep failing open the circuit: the source is paused and the session closed (the messages stay with the broker)', async () => {
    eligible = [source({ breakerThreshold: 2 })];
    await worker.reconcile();
    processBatch.mockResolvedValue(result({ kind: 'failed', message: 'unmappable' }));
    await started[0].handle(BATCH);
    expect(worker.activeSources).toEqual([8]);
    await started[0].handle(BATCH);
    await flush();
    await flush();
    expect(sourceUpdates.some((u) => u.paused === true && u.pausedReason === PausedReason.CIRCUIT_BREAKER)).toBe(true);
    expect(lastRun()).toMatchObject({ status: RunStatus.FAILED, errorKind: 'permanent' });
    expect(worker.activeSources).toEqual([]);
  });

  it('a good batch resets the unprocessable streak', async () => {
    eligible = [source({ breakerThreshold: 2 })];
    await worker.reconcile();
    processBatch.mockResolvedValueOnce(result({ kind: 'failed' })).mockResolvedValueOnce(result()).mockResolvedValueOnce(result({ kind: 'failed' }));
    await started[0].handle(BATCH);
    await started[0].handle(BATCH);
    await started[0].handle(BATCH);
    await flush();
    expect(worker.activeSources).toEqual([8]); // never two in a row
  });

  describe('a session that cannot be opened at all (DNS, a refused address, an unusable stored secret)', () => {
    it('leaves no session record behind, releases the lock and fails the attempt on the source\'s health — it does not pause yet', async () => {
      startStream.mockRejectedValueOnce(new AdapterError('transient', 'The host "broker" could not be resolved.'));
      await worker.reconcile();
      expect(runDeletes).toHaveLength(1);
      expect(released).toBe(1);
      expect(worker.activeSources).toEqual([]);
      expect(sourceUpdates.some((u) => u.paused === true)).toBe(false);
      expect(lastUpdate()).toMatchObject({ consecutiveFailures: 1, healthStatus: SourceHealth.DEGRADED, lastError: 'The host "broker" could not be resolved.' });
    });

    it('opens the circuit after the source\'s threshold of failed starts', async () => {
      eligible = [source({ breakerThreshold: 1 })];
      startStream.mockRejectedValueOnce(new AdapterError('config', '"10.0.0.9:8883" is not reachable from here.'));
      await worker.reconcile();
      expect(lastUpdate()).toMatchObject({ paused: true, pausedReason: PausedReason.CIRCUIT_BREAKER });
    });

    it('pauses at once on an authentication failure while starting', async () => {
      startStream.mockRejectedValueOnce(new AdapterError('auth', 'refused'));
      await worker.reconcile();
      expect(lastUpdate()).toMatchObject({ paused: true, pausedReason: PausedReason.AUTH_FAILURE });
    });

    it('a stored secret that cannot be decrypted is a config failure, and takes no lock', async () => {
      eligible = [source({ webhookSecretEncrypted: 'corrupt' })];
      await worker.reconcile();
      expect(startStream).not.toHaveBeenCalled();
      expect(runSaves).toEqual([]);
      expect(lastUpdate()).toMatchObject({ consecutiveFailures: 1 });
    });
  });

  it('shutdown closes every session in order', async () => {
    eligible = [source(), source({ id: 9, code: 'mqtt-2' })];
    await worker.reconcile();
    expect(worker.activeSources.sort()).toEqual([8, 9]);
    await worker.stop();
    expect(started.map((s) => s.stop.mock.calls.length)).toEqual([1, 1]);
    expect(released).toBe(2);
    expect(worker.activeSources).toEqual([]);
    await worker.reconcile(); // a stopped worker never starts again
    expect(startStream).toHaveBeenCalledTimes(2);
  });

  it('writes the last message time at most every 15 seconds, not per message', async () => {
    jest.useFakeTimers();
    try {
      await worker.reconcile();
      const before = sourceUpdates.length;
      for (let i = 0; i < 50; i += 1) started[0].hooks.onMessage();
      expect(sourceUpdates.length).toBe(before);
      await jest.advanceTimersByTimeAsync(15_000);
      expect(sourceUpdates.length).toBe(before + 1);
      expect(lastUpdate().lastMessageAt).toBeInstanceOf(Date);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('sessionVersion (what makes a running session restart)', () => {
  const base = { adapterKey: 'mqtt', config: { a: 1 }, mapping: { m: 1 }, networkAllowlist: null, authConfigEncrypted: 'enc', timezone: 'Asia/Dubai' };
  it('changes with the settings a session depends on and with nothing else', () => {
    const v = sessionVersion(base as never);
    expect(sessionVersion({ ...base } as never)).toBe(v);
    for (const change of [{ adapterKey: 'x' }, { config: { a: 2 } }, { mapping: { m: 2 } }, { networkAllowlist: [{ host: 'h' }] }, { authConfigEncrypted: 'other' }, { timezone: 'UTC' }]) {
      expect(sessionVersion({ ...base, ...change } as never)).not.toBe(v);
    }
  });
});
