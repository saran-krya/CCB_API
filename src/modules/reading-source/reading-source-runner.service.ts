import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import * as os from 'os';
import { Repository } from 'typeorm';
import { ReadingSource } from '../reading-ingestion/entities/reading-source.entity';
import { ReadingSourceRun } from '../reading-ingestion/entities/reading-source-run.entity';
import { DEFAULT_RETRY_POLICY, RunStatus, RunTrigger } from '../reading-ingestion/reading-source.constants';
import { backoffDelayMs } from '../reading-ingestion/source-health';
import { ReadingSourceAdapterRegistry } from './adapters/reading-source-adapter.registry';
import { AdapterError, BatchHandler, BatchOutcome, PollResult, SourceContext } from './adapters/reading-source-adapter.interface';
import { RawBatch } from '../reading-ingestion/raw-payload.service';
import { ReadingSourcePipelineService } from './reading-source-pipeline.service';
import { SourceLockService } from './source-lock.service';
import { buildContext } from './source-context';
import { recordRunOutcome } from './source-run-outcome';

export interface RunRequest {
  trigger: RunTrigger;
  userId?: number | null;
}

export interface RunReport {
  /** Another run of this source held the lock: nothing was started. */
  busy: boolean;
  run: ReadingSourceRun | null;
}

/** No pulled run lasts anywhere near this long (attempts, backoff and a page limit are all bounded): one that still says RUNNING is a run whose process died. */
const ABANDONED_RUN_AFTER_MS = 2 * 60 * 60_000;
export const ABANDONED_RUN_MESSAGE = 'The run did not finish: the process that was running it stopped. It was closed as failed after two hours.';

const toAdapterError = (err: unknown): AdapterError => (err instanceof AdapterError ? err : new AdapterError('permanent', `Unexpected error: ${err instanceof Error ? err.message : String(err)}`));

/** What the batches of one run told the runner beyond the counters on the run record. */
interface BatchTally {
  /** The message of the last batch that failed. */
  lastFailure: string | null;
  /** Failed batches that are only "being processed elsewhere, try again" — not a verdict on the data. */
  retryable: number;
}

/**
 * Executes one run of a PULL source: takes the per-source lock, opens a run record, lets the adapter poll (every batch it hands over goes through the
 * pipeline), retries a TRANSIENT failure with exponential backoff and jitter, never retries an authentication failure (it can lock the account — the source is
 * paused instead), and finally records the outcome on the run and on the source's health, where the circuit breaker lives.
 */
@Injectable()
export class ReadingSourceRunnerService {
  private readonly logger = new Logger(ReadingSourceRunnerService.name);

  /** Overridable so tests do not really wait. */
  delay: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  constructor(
    @InjectRepository(ReadingSource) private readonly sources: Repository<ReadingSource>,
    @InjectRepository(ReadingSourceRun) private readonly runs: Repository<ReadingSourceRun>,
    private readonly registry: ReadingSourceAdapterRegistry,
    private readonly pipeline: ReadingSourcePipelineService,
    private readonly locks: SourceLockService,
  ) {}

  /**
   * A pulled run whose process died (a restart, a crash) stays RUNNING for ever — nothing else closes it, and the run list would show it as in progress. A run that
   * has been "running" for far longer than any run can take is closed as FAILED. This only corrects the history: it never touches the health or the pause of the
   * source (the next real run does). Stream sessions are closed by the stream worker; a push delivery has no run. Returns how many runs were closed.
   */
  async failAbandonedRuns(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - ABANDONED_RUN_AFTER_MS);
    const result = await this.runs
      .createQueryBuilder()
      .update(ReadingSourceRun)
      .set({ status: RunStatus.FAILED, finishedAt: now, errorKind: 'permanent', errorSummary: ABANDONED_RUN_MESSAGE })
      .where('status = :running AND `trigger` <> :stream AND started_at < :cutoff', { running: RunStatus.RUNNING, stream: RunTrigger.STREAM, cutoff })
      .execute();
    return result.affected ?? 0;
  }

  /** The source with its secret columns (they are `select: false` everywhere else). */
  loadWithSecrets(id: number): Promise<ReadingSource | null> {
    return this.sources.createQueryBuilder('s').addSelect(['s.authConfigEncrypted', 's.webhookSecretEncrypted']).where('s.id = :id', { id }).getOne();
  }

  async run(sourceId: number, request: RunRequest): Promise<RunReport> {
    const source = await this.loadWithSecrets(sourceId);
    if (!source) throw new NotFoundException('Reading source not found.');
    if (!source.enabled) throw new ConflictException('This source is disabled. Enable it first.');
    if (source.isLegacy) throw new BadRequestException('The legacy SFTP source is run by the nightly SFTP job.');
    const adapter = this.registry.get(source.adapterKey);
    if (adapter.mode !== 'pull' || !adapter.poll) throw new BadRequestException(`A ${adapter.mode} source is not polled: it receives its readings.`);
    if (source.paused) throw new ConflictException(`This source is paused (${source.pausedReason ?? 'paused'}). Resume it first.`);

    const lock = await this.locks.acquire('run', source.id);
    if (!lock) return { busy: true, run: null };
    try {
      return { busy: false, run: await this.execute(source, adapter.poll.bind(adapter), request) };
    } finally {
      await lock.release();
    }
  }

  private async execute(source: ReadingSource, poll: (ctx: SourceContext, handle: BatchHandler) => Promise<PollResult>, request: RunRequest): Promise<ReadingSourceRun> {
    const startedAt = new Date();
    const run = await this.runs.save(this.runs.create({ source, trigger: request.trigger, status: RunStatus.RUNNING, startedAt, triggeredBy: request.userId ?? null, processingNode: os.hostname().slice(0, 100) }));

    const tally: BatchTally = { lastFailure: null, retryable: 0 };
    const handler = async (batch: RawBatch): Promise<BatchOutcome> => {
      const result = await this.pipeline.processBatch(source, run, batch);
      run.batchesReceived += 1;
      run.readingsReceived += result.rowsReceived;
      run.readingsInserted += result.readingsInserted;
      run.readingsDuplicate += result.readingsDuplicate;
      run.readingsConflict += result.readingsConflict;
      run.readingsAnomaly += result.readingsAnomaly;
      run.rowsRejected += result.rowsRejected;
      if (result.kind === 'duplicate') {
        run.batchesDuplicate += 1;
        return { status: 'duplicate', message: result.message };
      }
      if (result.kind === 'failed') {
        run.batchesFailed += 1;
        tally.lastFailure = result.message ?? null;
        if (result.retryable) tally.retryable += 1;
        return { status: 'failed', message: result.message };
      }
      return { status: 'processed' };
    };

    const policy = source.retryPolicy ?? DEFAULT_RETRY_POLICY;
    let attempt = 0;
    let failure: AdapterError | null = null;
    let polled: PollResult | null = null;
    let ctx: SourceContext;
    try {
      ctx = buildContext(source);
    } catch (err) {
      failure = new AdapterError('config', err instanceof Error ? err.message : 'The source could not be prepared.');
      return this.finish(source, run, failure, null, 0, tally);
    }
    for (;;) {
      attempt += 1;
      try {
        polled = await poll(ctx, handler);
        failure = null;
        break;
      } catch (err) {
        failure = toAdapterError(err);
        if (failure.kind === 'transient' && attempt < policy.maxAttempts) {
          // the source's own Retry-After (a rate limit) is a floor under our backoff: asking sooner than it said only earns another refusal
          const wait = Math.max(backoffDelayMs(attempt, policy), failure.retryAfterMs ?? 0);
          this.logger.warn(`${source.code}: attempt ${attempt} failed (${failure.message}); retrying in ${wait} ms`);
          await this.delay(wait);
          continue;
        }
        break;
      }
    }
    // Every batch of the run failed: the source delivered nothing that could be used. That is a FAILED run — it counts toward the circuit breaker and holds the
    // checkpoint — not a "partly failed" success that would reset the failure streak and let the run look healthy. (A batch that was merely being processed by
    // someone else, "try again shortly", is not a verdict on the data and does not make a run a failure.)
    if (!failure && run.batchesReceived > 0 && run.batchesFailed === run.batchesReceived && tally.retryable < run.batchesFailed) {
      const which = run.batchesFailed === 1 ? 'The batch' : `All ${run.batchesFailed} batches`;
      failure = new AdapterError('permanent', `${which} of this run could not be processed${tally.lastFailure ? `: ${tally.lastFailure}` : ''}`);
    }
    return this.finish(source, run, failure, polled, attempt, tally);
  }

  private async finish(source: ReadingSource, run: ReadingSourceRun, failure: AdapterError | null, polled: PollResult | null, attempts: number, tally: BatchTally): Promise<ReadingSourceRun> {
    const finishedAt = new Date();
    let status: RunStatus;
    if (!failure) status = run.batchesFailed > 0 ? RunStatus.PARTIALLY_FAILED : RunStatus.SUCCEEDED;
    else if (failure.kind === 'auth') status = RunStatus.AUTH_FAILED;
    else if (failure.kind === 'transient') status = run.batchesReceived > 0 ? RunStatus.FAILED : RunStatus.UNREACHABLE;
    else status = RunStatus.FAILED;

    // The resume point of an incremental pull moves only for a run that took everything it was given: a batch that failed stays at the old checkpoint, so the
    // next run asks for it again (the same bytes are recognised by their hash — what was processed is a duplicate, what failed is retried) instead of losing it.
    const checkpoint = !failure && run.batchesFailed === 0 ? (polled?.checkpoint ?? null) : null;
    const batchNote = run.batchesFailed > 0 ? `${run.batchesFailed} of ${run.batchesReceived} batch(es) could not be processed${tally.lastFailure ? `: ${tally.lastFailure}` : ''}` : null;

    run.status = status;
    run.finishedAt = finishedAt;
    run.attempts = Math.max(1, attempts);
    run.errorKind = failure?.kind ?? null;
    run.errorSummary = failure ? failure.message.slice(0, 500) : batchNote ? batchNote.slice(0, 500) : polled?.skipped?.length ? `Skipped: ${polled.skipped.join('; ')}`.slice(0, 500) : null;
    run.checkpoint = checkpoint;
    await this.runs.save(run);

    await recordRunOutcome(this.sources, source, { status, error: failure?.message ?? null, finishedAt }, { checkpoint });
    this.logger.log(`${source.code}: run #${run.id} ${status} — ${run.batchesReceived} batch(es), ${run.readingsInserted} reading(s) inserted${failure ? `, ${failure.kind}: ${failure.message}` : ''}`);
    return run;
  }
}
