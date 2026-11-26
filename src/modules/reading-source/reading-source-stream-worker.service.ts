import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'crypto';
import * as os from 'os';
import { Repository } from 'typeorm';
import { ReadingSource } from '../reading-ingestion/entities/reading-source.entity';
import { ReadingSourceRun } from '../reading-ingestion/entities/reading-source-run.entity';
import { RawBatch } from '../reading-ingestion/raw-payload.service';
import { PausedReason, RunStatus, RunTrigger } from '../reading-ingestion/reading-source.constants';
import { applyConnectionFailure, applyMessageOutcome, evaluateHealth } from '../reading-ingestion/source-health';
import { AdapterError, BatchOutcome, StreamHandle, StreamHooks } from './adapters/reading-source-adapter.interface';
import { ReadingSourceAdapterRegistry } from './adapters/reading-source-adapter.registry';
import { recordRunOutcome } from './source-run-outcome';
import { ReadingSourcePipelineService } from './reading-source-pipeline.service';
import { SourceLock, SourceLockService } from './source-lock.service';
import { buildContext } from './source-context';

type StopReason = 'shutdown' | 'reconfigured' | 'ineligible' | 'auth' | 'circuit' | 'lost';

interface Session {
  source: ReadingSource;
  run: ReadingSourceRun;
  lock: SourceLock;
  abort: AbortController;
  version: string;
  handle: StreamHandle | null;
  stopping: boolean;
  lastMessageAt: Date | null;
  messageDirty: boolean;
  messageTimer: NodeJS.Timeout | null;
  lastErrorKey: string | null;
  lastErrorAt: number;
  /** Batches / permanent errors in a row that could not be processed — the circuit opens at the source's threshold. Reset by a good batch. */
  unprocessable: number;
  failure: AdapterError | null;
}

const MESSAGE_FLUSH_MS = 15_000;
const ERROR_REPEAT_MS = 60_000;

/** Only what a session depends on: when one of these changes the session is restarted with the new settings. */
export function sessionVersion(source: Pick<ReadingSource, 'adapterKey' | 'config' | 'mapping' | 'networkAllowlist' | 'authConfigEncrypted' | 'timezone'>): string {
  return createHash('sha256')
    .update(JSON.stringify([source.adapterKey, source.config, source.mapping, source.networkAllowlist, source.authConfigEncrypted ?? null, source.timezone]))
    .digest('hex');
}

const asAdapterError = (err: unknown): AdapterError => (err instanceof AdapterError ? err : new AdapterError('transient', err instanceof Error ? err.message : String(err)));

/**
 * Runs the STREAM sources (MQTT) — in the separate worker process only (decision D7), never in the HTTP API. It keeps one session per enabled, un-paused
 * stream source: takes the source's `stream` lock (so two workers never subscribe the same source), opens a run record for the session, lets the adapter subscribe
 * and hands every batch it assembles to the same pipeline every other source uses.
 *
 * It reconciles with the registry every few seconds: a source that is disabled, paused or deleted is stopped, one whose settings changed is restarted with the new
 * ones, a new one is started. A refused credential pauses the source (never retried — it can lock the account); a stream that keeps producing batches that cannot
 * be processed opens the circuit. A broker that is merely unreachable is NOT a reason to pause: the client reconnects by itself, the source shows "degraded", and it
 * is healthy again as soon as it reconnects — QoS 1 messages published meanwhile are delivered from the broker's persistent session.
 */
@Injectable()
export class ReadingSourceStreamWorker implements OnApplicationShutdown {
  private readonly logger = new Logger(ReadingSourceStreamWorker.name);
  private readonly sessions = new Map<number, Session>();
  private timer: NodeJS.Timeout | null = null;
  private reconciling = false;
  private stopped = false;

  constructor(
    @InjectRepository(ReadingSource) private readonly sources: Repository<ReadingSource>,
    @InjectRepository(ReadingSourceRun) private readonly runs: Repository<ReadingSourceRun>,
    private readonly registry: ReadingSourceAdapterRegistry,
    private readonly pipeline: ReadingSourcePipelineService,
    private readonly locks: SourceLockService,
    private readonly config: ConfigService,
  ) {}

  /** Starts the reconcile loop (the worker entry calls this once the application is up). */
  start(): void {
    if (this.timer) return;
    const seconds = Math.max(5, Number(this.config.get('READING_STREAM_RECONCILE_SECONDS') ?? 30) || 30);
    void this.reconcile();
    this.timer = setInterval(() => void this.reconcile(), seconds * 1000);
    this.logger.log(`Stream worker started (reconciling every ${seconds}s).`);
  }

  /** The sources this worker holds a session for right now. */
  get activeSources(): number[] {
    return [...this.sessions.keys()];
  }

  async onApplicationShutdown(): Promise<void> {
    await this.stop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await Promise.all([...this.sessions.values()].map((s) => this.stopSession(s, 'shutdown')));
  }

  // ── reconcile ───────────────────────────────────────────────────────────────────────────────────────────────────
  private async loadEligible(): Promise<ReadingSource[]> {
    const rows = await this.sources
      .createQueryBuilder('s')
      .addSelect(['s.authConfigEncrypted', 's.webhookSecretEncrypted'])
      .where('s.enabled = :on AND s.paused = :off AND s.is_legacy = :off', { on: true, off: false })
      .getMany();
    return rows.filter((s) => this.registry.has(s.adapterKey) && this.registry.get(s.adapterKey).mode === 'stream');
  }

  async reconcile(): Promise<void> {
    if (this.reconciling || this.stopped) return;
    this.reconciling = true;
    try {
      const eligible = await this.loadEligible();
      const byId = new Map(eligible.map((s) => [s.id, s]));
      for (const session of [...this.sessions.values()]) {
        const current = byId.get(session.source.id);
        if (!current) await this.stopSession(session, 'ineligible');
        else if (sessionVersion(current) !== session.version) await this.stopSession(session, 'reconfigured');
      }
      for (const source of eligible) {
        if (this.stopped) break;
        if (!this.sessions.has(source.id)) await this.startSession(source);
      }
    } catch (err) {
      this.logger.error(`Reconcile failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.reconciling = false;
    }
  }

  // ── a session ───────────────────────────────────────────────────────────────────────────────────────────────────
  private async startSession(source: ReadingSource): Promise<void> {
    const adapter = this.registry.get(source.adapterKey);
    if (!adapter.startStream) return;

    let ctx;
    try {
      ctx = buildContext(source);
    } catch (err) {
      await this.recordStartFailure(source, new AdapterError('config', err instanceof Error ? err.message : 'The source could not be prepared.'));
      return;
    }
    const lock = await this.locks.acquire('stream', source.id);
    if (!lock) return; // another worker owns this source

    let run: ReadingSourceRun | null = null;
    try {
      // we hold the lock, so no other worker has this source: any session still marked running was left behind by a worker that died
      await this.runs
        .createQueryBuilder()
        .update()
        .set({ status: RunStatus.FAILED, finishedAt: new Date(), errorKind: 'transient', errorSummary: 'The worker stopped without closing this session.' } as never)
        .where('source_id = :id AND `trigger` = :trigger AND status = :running', { id: source.id, trigger: RunTrigger.STREAM, running: RunStatus.RUNNING })
        .execute();
      run = await this.runs.save(this.runs.create({ source, trigger: RunTrigger.STREAM, status: RunStatus.RUNNING, startedAt: new Date(), processingNode: os.hostname().slice(0, 100) }));
      const session: Session = {
        source,
        run,
        lock,
        abort: new AbortController(),
        version: sessionVersion(source),
        handle: null,
        stopping: false,
        lastMessageAt: null,
        messageDirty: false,
        messageTimer: null,
        lastErrorKey: null,
        lastErrorAt: 0,
        unprocessable: 0,
        failure: null,
      };
      this.sessions.set(source.id, session);
      // The lock lives on its own database connection. If that drops, another worker may take this source — so this session stops (the next check reopens it).
      lock.onLost?.(() => {
        this.logger.warn(`${source.code}: the lock on this source was lost (its database connection dropped) — closing the session.`);
        void this.stopSession(session, 'lost');
      });
      session.handle = await adapter.startStream(ctx, (batch) => this.handleBatch(session, batch), this.hooks(session), session.abort.signal);
      this.logger.log(`${source.code}: stream session opened (run #${run.id}).`);
    } catch (err) {
      // the subscription could not even be opened (DNS, an address the allow-list refuses, a bad certificate …): nothing happened, so the session record is dropped
      // rather than left as one more failed row every reconcile; the failure is on the source's health, and the circuit opens after repeated start failures
      this.sessions.delete(source.id);
      if (run) await this.runs.delete(run.id).catch(() => undefined);
      await lock.release();
      await this.recordStartFailure(source, asAdapterError(err));
    }
  }

  private hooks(session: Session): StreamHooks {
    return {
      onConnected: () => {
        void this.persistHealth(session.source, (s) => {
          s.consecutiveFailures = 0;
          s.lastError = null;
          s.lastAttemptAt = new Date();
        });
        this.logger.log(`${session.source.code}: connected.`);
      },
      onMessage: () => {
        session.lastMessageAt = new Date();
        session.messageDirty = true;
        if (!session.messageTimer) {
          session.messageTimer = setTimeout(() => {
            session.messageTimer = null;
            void this.flushMessageTime(session);
          }, MESSAGE_FLUSH_MS);
        }
      },
      onError: (error) => void this.handleError(session, error),
    };
  }

  private async handleBatch(session: Session, batch: RawBatch): Promise<BatchOutcome> {
    const result = await this.pipeline.processBatch(session.source, session.run, batch);
    const run = session.run;
    run.batchesReceived += 1;
    run.readingsReceived += result.rowsReceived;
    run.readingsInserted += result.readingsInserted;
    run.readingsDuplicate += result.readingsDuplicate;
    run.readingsConflict += result.readingsConflict;
    run.readingsAnomaly += result.readingsAnomaly;
    run.rowsRejected += result.rowsRejected;
    if (result.kind === 'duplicate') run.batchesDuplicate += 1;
    if (result.kind === 'failed') run.batchesFailed += 1;
    await this.runs.save(run).catch((err) => this.logger.warn(`${session.source.code}: could not update the session record: ${err instanceof Error ? err.message : String(err)}`));

    const ok = result.kind !== 'failed';
    await this.persistHealth(session.source, (s) => applyMessageOutcome(s, { ok, error: result.message ?? null, at: new Date() }));
    session.unprocessable = ok ? 0 : session.unprocessable + 1;
    if (!ok && session.unprocessable >= session.source.breakerThreshold) {
      // many unprocessable batches in a row: stop consuming — the messages stay at the broker for the persistent session
      session.failure = new AdapterError('permanent', `${session.unprocessable} batches in a row could not be processed: ${result.message ?? 'see the batch list'}`);
      setImmediate(() => void this.stopSession(session, 'circuit'));
    }
    if (result.kind === 'duplicate') return { status: 'duplicate', message: result.message };
    if (result.kind === 'failed') return { status: 'failed', message: result.message };
    return { status: 'processed' };
  }

  private async handleError(session: Session, error: AdapterError): Promise<void> {
    // an unreachable broker reports the same error on every reconnect attempt: each distinct problem is written once a minute
    const key = `${error.kind}:${error.message}`;
    const now = Date.now();
    if (session.lastErrorKey === key && now - session.lastErrorAt < ERROR_REPEAT_MS) return;
    session.lastErrorKey = key;
    session.lastErrorAt = now;
    this.logger.warn(`${session.source.code}: ${error.kind} — ${error.message}`);

    if (error.kind === 'auth') {
      session.failure = error;
      await this.stopSession(session, 'auth');
      return;
    }
    await this.persistHealth(session.source, (s) => applyConnectionFailure(s, { error: error.message, at: new Date() }));
    if (error.kind === 'permanent' || error.kind === 'config') {
      session.unprocessable += 1;
      if (session.unprocessable >= session.source.breakerThreshold) {
        session.failure = error;
        await this.stopSession(session, 'circuit');
      }
    }
  }

  private async flushMessageTime(session: Session): Promise<void> {
    if (!session.messageDirty || !session.lastMessageAt) return;
    session.messageDirty = false;
    const at = session.lastMessageAt;
    session.source.lastMessageAt = at;
    await this.sources.update(session.source.id, { lastMessageAt: at } as never).catch(() => undefined);
  }

  private async stopSession(session: Session, reason: StopReason): Promise<void> {
    if (session.stopping) return;
    session.stopping = true;
    if (session.messageTimer) clearTimeout(session.messageTimer);
    session.messageTimer = null;
    try {
      await session.handle?.stop().catch((err) => this.logger.warn(`${session.source.code}: stopping the stream failed: ${err instanceof Error ? err.message : String(err)}`));
      session.abort.abort();
      await this.flushMessageTime(session);

      if (reason === 'auth' && session.failure) {
        await this.pause(session.source, PausedReason.AUTH_FAILURE, session.failure.message);
        await this.closeRun(session.run, RunStatus.AUTH_FAILED, session.failure);
      } else if (reason === 'circuit') {
        await this.pause(session.source, PausedReason.CIRCUIT_BREAKER, session.failure?.message ?? 'The stream was stopped after repeated failures.');
        await this.closeRun(session.run, RunStatus.FAILED, session.failure);
      } else if (reason === 'lost') {
        await this.closeRun(session.run, RunStatus.FAILED, new AdapterError('transient', 'The worker lost its lock on this source (the database connection that held it dropped). The session is reopened by the next check.'));
      } else {
        await this.closeRun(session.run, session.run.batchesFailed > 0 ? RunStatus.PARTIALLY_FAILED : RunStatus.SUCCEEDED, null);
      }
      this.logger.log(`${session.source.code}: stream session closed (${reason}) — ${session.run.batchesReceived} batch(es), ${session.run.readingsInserted} reading(s) inserted.`);
    } finally {
      this.sessions.delete(session.source.id);
      await session.lock.release();
    }
  }

  // ── records ─────────────────────────────────────────────────────────────────────────────────────────────────────
  private async closeRun(run: ReadingSourceRun, status: RunStatus, failure: AdapterError | null): Promise<void> {
    run.status = status;
    run.finishedAt = new Date();
    run.errorKind = failure?.kind ?? null;
    run.errorSummary = failure ? failure.message.slice(0, 500) : null;
    await this.runs.save(run).catch((err) => this.logger.warn(`Could not close run #${run.id}: ${err instanceof Error ? err.message : String(err)}`));
  }

  private async pause(source: ReadingSource, reason: PausedReason, message: string): Promise<void> {
    source.paused = true;
    source.pausedReason = reason;
    source.lastError = message.slice(0, 500);
    source.lastFailureAt = new Date();
    source.nextRunAt = null;
    source.healthStatus = evaluateHealth(source, new Date());
    try {
      await this.sources.update(source.id, { lastError: source.lastError, lastFailureAt: source.lastFailureAt, healthStatus: source.healthStatus } as never);
      // only a source that is not paused yet: one an administrator paused meanwhile keeps its own reason
      await this.sources.update({ id: source.id, paused: false } as never, { paused: true, pausedReason: reason, nextRunAt: null } as never);
    } catch (err) {
      this.logger.error(`${source.code}: could not pause the source: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.logger.warn(`${source.code}: paused (${reason}) — ${message}`);
  }

  /** The session could not be opened at all: a failed attempt exactly like a failed pulled run (an authentication failure pauses at once; repeated failures open the circuit). */
  private async recordStartFailure(source: ReadingSource, failure: AdapterError): Promise<void> {
    const status = failure.kind === 'auth' ? RunStatus.AUTH_FAILED : failure.kind === 'transient' ? RunStatus.UNREACHABLE : RunStatus.FAILED;
    try {
      const current = await recordRunOutcome(this.sources, source, { status, error: failure.message, finishedAt: new Date() });
      this.logger.warn(`${source.code}: the stream could not be started — ${failure.kind}: ${failure.message}${current.paused ? ` (source paused: ${current.pausedReason})` : ''}`);
    } catch (err) {
      this.logger.warn(`${source.code}: could not record the failed start: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async persistHealth(source: ReadingSource, change: (s: ReadingSource) => void): Promise<void> {
    try {
      change(source);
      source.healthStatus = evaluateHealth(source, new Date());
      await this.sources.update(source.id, {
        healthStatus: source.healthStatus,
        lastAttemptAt: source.lastAttemptAt,
        lastMessageAt: source.lastMessageAt,
        lastSuccessAt: source.lastSuccessAt,
        lastFailureAt: source.lastFailureAt,
        lastError: source.lastError,
        consecutiveFailures: source.consecutiveFailures,
      } as never);
    } catch (err) {
      this.logger.warn(`${source.code}: could not record health: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
