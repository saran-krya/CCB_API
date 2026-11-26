import { BadRequestException, Injectable, Logger, ServiceUnavailableException, UnauthorizedException, UnprocessableEntityException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHmac } from 'crypto';
import { Repository } from 'typeorm';
import { ReadingSource } from '../reading-ingestion/entities/reading-source.entity';
import { RawBatch } from '../reading-ingestion/raw-payload.service';
import { applyMessageOutcome } from '../reading-ingestion/source-health';
import { AdapterError } from './adapters/reading-source-adapter.interface';
import { ReadingSourceAdapterRegistry } from './adapters/reading-source-adapter.registry';
import { BatchResult, ReadingSourcePipelineService } from './reading-source-pipeline.service';
import { INGEST_MAX_BODY_BYTES } from './reading-ingest-body';
import { buildContext } from './source-context';

/** The ONE refusal an unauthenticated caller ever sees — the same status and text whether the source does not exist, is not a push source, has no secret, or the
 *  signature is wrong, so the endpoint cannot be used to find out which sources exist. */
export const PUSH_REFUSAL = 'Unable to process this request.';

const CODE_PATTERN = /^[a-z0-9][a-z0-9-]{2,49}$/;

export interface PushReceipt {
  status: 'processed' | 'duplicate';
  batchId: number | null;
  rowsReceived: number;
  readingsInserted: number;
  readingsDuplicate: number;
  readingsConflict: number;
  rowsRejected: number;
}

/**
 * Receives a delivery PUSHED by a source (`POST /reading-ingest/<code>`): finds the source, lets its adapter authenticate the sender and turn the request into a
 * batch, then runs the batch through the same pipeline every other source uses. The only things this service knows about a push source are what every source has:
 * a code, an adapter, a mapping and a health record — nothing about any vendor.
 *
 * Order matters for what an outsider can learn: nothing is revealed (and no database detail, source state or processing outcome is returned) until the sender
 * has proved itself; a source that is disabled or paused answers 503 — "try again later", so a well-behaved sender retries — only AFTER that proof.
 */
@Injectable()
export class ReadingPushService {
  private readonly logger = new Logger(ReadingPushService.name);
  /** code → the body size it accepts (null: no such push source) for a short while, so the body reader asks the database once, not once per request. */
  private readonly limits = new Map<string, { limit: number | null; until: number }>();

  constructor(
    @InjectRepository(ReadingSource) private readonly sources: Repository<ReadingSource>,
    private readonly registry: ReadingSourceAdapterRegistry,
    private readonly pipeline: ReadingSourcePipelineService,
  ) {}

  private loadByCode(code: string): Promise<ReadingSource | null> {
    return this.sources.createQueryBuilder('s').addSelect(['s.authConfigEncrypted', 's.webhookSecretEncrypted']).where('s.code = :code', { code }).getOne();
  }

  /**
   * What the webhook body reader asks BEFORE it buffers a request: how large a body the source with this code accepts, or null when the request will be refused
   * anyway (no such source, the legacy source, not a push source) so nothing is read. An upper bound only — the adapter enforces the exact cap after the sender has
   * authenticated. Answers (also "unknown") are remembered briefly, so a flood of random codes costs no database work per request; a source created a moment ago is
   * known after the short "unknown" memory.
   */
  async bodyLimitFor(code: string): Promise<number | null> {
    if (!CODE_PATTERN.test(code)) return null;
    const now = Date.now();
    const hit = this.limits.get(code);
    if (hit && hit.until > now) return hit.limit;
    const source = await this.sources.findOne({ where: { code } });
    const adapter = source && !source.isLegacy && this.registry.has(source.adapterKey) ? this.registry.get(source.adapterKey) : null;
    const limit = source && adapter && adapter.mode === 'push' && adapter.receive ? Math.min(INGEST_MAX_BODY_BYTES, adapter.maxBodyBytes?.(source.config ?? {}) ?? INGEST_MAX_BODY_BYTES) : null;
    if (this.limits.size >= 500) this.limits.clear();
    this.limits.set(code, { limit, until: now + (limit === null ? 5_000 : 60_000) });
    return limit;
  }

  async receive(code: string, rawBody: Buffer, headers: Record<string, string | undefined>): Promise<PushReceipt> {
    const source = CODE_PATTERN.test(code) ? await this.loadByCode(code) : null;
    const adapter = source && this.registry.has(source.adapterKey) ? this.registry.get(source.adapterKey) : null;
    if (!source || source.isLegacy || !adapter || adapter.mode !== 'push' || !adapter.receive) {
      // the same work as a real check, so the refusal is not faster than an authentication failure either
      createHmac('sha256', 'reading-ingest-unknown-source').update(rawBody).digest();
      throw new UnauthorizedException(PUSH_REFUSAL);
    }

    let batch: RawBatch;
    try {
      batch = adapter.receive(buildContext(source), { rawBody, headers });
    } catch (err) {
      if (err instanceof AdapterError && err.kind !== 'auth' && err.kind !== 'config') throw new BadRequestException(err.message);
      if (!(err instanceof AdapterError)) this.logger.error(`Delivery for source ${source.code} could not be checked: ${err instanceof Error ? err.message : String(err)}`);
      else if (err.kind === 'auth') this.logger.warn(`Refused a delivery for source ${source.code}: the signature or timestamp did not verify.`);
      throw new UnauthorizedException(PUSH_REFUSAL);
    }

    // the sender has proved itself from here on
    if (!source.enabled) throw new ServiceUnavailableException('This source is not accepting deliveries right now.');
    if (source.paused) throw new ServiceUnavailableException('This source is paused and is not accepting deliveries right now.');

    let result: BatchResult;
    try {
      result = await this.pipeline.processBatch(source, null, batch);
    } catch (err) {
      await this.recordDelivery(source, false, err instanceof Error ? err.message : 'The delivery could not be processed.');
      throw err;
    }
    // another delivery of the same bytes is still being processed: not the sender's fault and not a failure of the source — "try again shortly" (the sender retries)
    if (result.retryable) throw new ServiceUnavailableException(result.message ?? 'This delivery is being processed — try again shortly.');
    await this.recordDelivery(source, result.kind !== 'failed', result.message ?? null);
    if (result.kind === 'failed') throw new UnprocessableEntityException(result.message ?? 'The delivery could not be processed.');
    return {
      status: result.kind === 'duplicate' ? 'duplicate' : 'processed',
      batchId: result.payloadId,
      rowsReceived: result.rowsReceived,
      readingsInserted: result.readingsInserted,
      readingsDuplicate: result.readingsDuplicate,
      readingsConflict: result.readingsConflict,
      rowsRejected: result.rowsRejected,
    };
  }

  /** The delivery is the source's heartbeat; bad ones show as "degraded" but never pause a push source. Observing it can never fail the delivery itself. */
  private async recordDelivery(source: ReadingSource, ok: boolean, error: string | null): Promise<void> {
    try {
      applyMessageOutcome(source, { ok, error, at: new Date() });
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
      this.logger.warn(`Could not record the delivery on source ${source.code}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
