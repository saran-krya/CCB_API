import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'crypto';
import { In, IsNull, LessThan, LessThanOrEqual, Not, Repository } from 'typeorm';
import { ReadingRawPayload } from './entities/reading-raw-payload.entity';
import { ReadingSource } from './entities/reading-source.entity';
import { ReadingSourceRun } from './entities/reading-source-run.entity';
import { BatchStatus } from './reading-source.constants';
import { RAW_PAYLOAD_STORAGE, RawPayloadStorage } from './raw-payload-storage.service';

/** What a source's adapter hands over: one batch of raw bytes with the names the source gave it. */
export interface RawBatch {
  /** The source's own name for it — the file name, `page 3`, an event id … */
  batchKey: string;
  content: Buffer;
  contentType: string;
  fileName?: string | null;
  receivedAt: Date;
  sourceRefs?: Record<string, string>;
  /** A sender-supplied event id (webhook): the idempotency key when there is one. */
  externalEventId?: string | null;
}

export type RecordedBatch =
  | { kind: 'new'; payload: ReadingRawPayload }
  /** A previous delivery of these bytes (or of this event) was already processed: nothing to do. */
  | { kind: 'duplicate'; payload: ReadingRawPayload }
  /** A previous delivery of these bytes FAILED, or was abandoned part-way (the server stopped): it is processed again on the same row. */
  | { kind: 'retry'; payload: ReadingRawPayload }
  /** Another delivery of these bytes is being processed right now: the caller must NOT report "duplicate" (that would stop a sender that should retry). */
  | { kind: 'in_progress'; payload: ReadingRawPayload }
  /** This event id was received before with DIFFERENT content and that delivery was not a failure: the new bytes are never silently dropped. */
  | { kind: 'event_reused'; payload: ReadingRawPayload };

/** A batch still RECEIVED after this long was abandoned (the server stopped, or the database failed, before it was finished): the next delivery takes it over. */
export const BATCH_LEASE_MS = 10 * 60_000;
/** After this long a still-RECEIVED batch is marked FAILED by the sweeper, so it is visible and the normal "failed -> retried on re-delivery" rule applies. */
export const BATCH_ABANDONED_AFTER_MS = 30 * 60_000;
export const ABANDONED_MESSAGE = 'The server stopped before this batch was finished. It is processed again when it is delivered again.';

export const sha256 = (content: Buffer): string => createHash('sha256').update(content).digest('hex');

const EXTENSION_BY_TYPE: Record<string, string> = { 'text/csv': 'csv', 'application/json': 'json', 'application/xml': 'xml', 'text/xml': 'xml', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx' };

/** Stores a batch's raw bytes (durable file storage) and its metadata row, idempotently. */
@Injectable()
export class RawPayloadService {
  private readonly logger = new Logger(RawPayloadService.name);

  constructor(
    @InjectRepository(ReadingRawPayload) private readonly payloads: Repository<ReadingRawPayload>,
    @Inject(RAW_PAYLOAD_STORAGE) private readonly storage: RawPayloadStorage,
  ) {}

  private extensionOf(batch: RawBatch): string {
    return (batch.fileName?.split('.').pop() ?? '') || EXTENSION_BY_TYPE[batch.contentType.split(';')[0].trim().toLowerCase()] || 'bin';
  }

  /**
   * Takes a stored batch over for another processing attempt: atomically (a compare-and-set on its status), so two deliveries arriving together cannot both
   * process it. A FAILED batch is always taken; a RECEIVED one only once its lease has run out (it was abandoned); anything fresher is "in progress", and
   * a finished one is a duplicate.
   */
  private async revisit(existing: ReadingRawPayload, run: ReadingSourceRun | null, now: Date): Promise<RecordedBatch> {
    const claim = async (where: Record<string, unknown>): Promise<RecordedBatch> => {
      const result = await this.payloads.update(where as never, { status: BatchStatus.RECEIVED, errorMessage: null, processedAt: null, receivedAt: now, run: run ? { id: run.id } : null, retryCount: () => 'retry_count + 1' } as never);
      if (!result.affected) return { kind: 'in_progress', payload: existing }; // somebody else took it first
      const fresh = await this.payloads.findOne({ where: { id: existing.id } });
      return { kind: 'retry', payload: fresh ?? existing };
    };
    if (existing.status === BatchStatus.FAILED) return claim({ id: existing.id, status: BatchStatus.FAILED });
    if (existing.status === BatchStatus.RECEIVED) {
      const cutoff = new Date(now.getTime() - BATCH_LEASE_MS);
      if (existing.receivedAt.getTime() >= cutoff.getTime()) return { kind: 'in_progress', payload: existing };
      return claim({ id: existing.id, status: BatchStatus.RECEIVED, receivedAt: LessThan(cutoff) });
    }
    return { kind: 'duplicate', payload: existing };
  }

  async record(source: ReadingSource, run: ReadingSourceRun | null, batch: RawBatch, now: Date = new Date()): Promise<RecordedBatch> {
    const contentHash = sha256(batch.content);

    const byEvent = batch.externalEventId ? await this.payloads.findOne({ where: { source: { id: source.id }, externalEventId: batch.externalEventId } }) : null;

    // The same event id carrying DIFFERENT bytes (a sender that re-serialises on retry, or reuses an id): never "a duplicate". A failed delivery is simply
    // replaced by the corrected one on the same row (its raw file is the new bytes); anything else is refused by name so the sender notices.
    if (byEvent && byEvent.contentHash !== contentHash) {
      if (byEvent.status !== BatchStatus.FAILED) return { kind: 'event_reused', payload: byEvent };
      return this.rebind(source, run, byEvent, batch, contentHash, now);
    }

    const existing = byEvent ?? (await this.payloads.findOne({ where: { source: { id: source.id }, contentHash } }));
    if (existing) return this.revisit(existing, run, now);

    const extension = this.extensionOf(batch);
    const { ref } = await this.storage.put({ sourceCode: source.code, content: batch.content, hash: contentHash, extension, receivedAt: batch.receivedAt });
    const retentionUntil = source.retentionDays ? new Date(batch.receivedAt.getTime() + source.retentionDays * 86_400_000) : null;
    try {
      const payload = await this.payloads.save(
        this.payloads.create({
          source,
          run,
          batchKey: batch.batchKey.slice(0, 500),
          externalEventId: batch.externalEventId ?? null,
          fileName: batch.fileName?.slice(0, 255) ?? null,
          contentHash,
          contentType: batch.contentType.slice(0, 100),
          sizeBytes: batch.content.length,
          storageKind: this.storage.kind,
          storageRef: ref,
          sourceRefs: batch.sourceRefs ?? null,
          receivedAt: batch.receivedAt,
          status: BatchStatus.RECEIVED,
          retentionUntil,
        }),
      );
      return { kind: 'new', payload };
    } catch (err) {
      // two deliveries of the same bytes racing: the other one won the unique key and is (probably) still processing - not a finished duplicate
      if (/duplicate entry/i.test(err instanceof Error ? err.message : '')) {
        const winner = await this.payloads.findOne({ where: { source: { id: source.id }, contentHash } });
        if (winner) return winner.status === BatchStatus.RECEIVED ? { kind: 'in_progress', payload: winner } : { kind: 'duplicate', payload: winner };
      }
      throw err;
    }
  }

  /** A FAILED delivery whose event id came back with corrected bytes: the row now describes (and keeps, on file) the NEW bytes, and is processed again. */
  private async rebind(source: ReadingSource, run: ReadingSourceRun | null, existing: ReadingRawPayload, batch: RawBatch, contentHash: string, now: Date): Promise<RecordedBatch> {
    const { ref } = await this.storage.put({ sourceCode: source.code, content: batch.content, hash: contentHash, extension: this.extensionOf(batch), receivedAt: batch.receivedAt });
    try {
      const result = await this.payloads.update(
        { id: existing.id, status: BatchStatus.FAILED } as never,
        {
          status: BatchStatus.RECEIVED,
          errorMessage: null,
          processedAt: null,
          receivedAt: now,
          contentHash,
          contentType: batch.contentType.slice(0, 100),
          fileName: batch.fileName?.slice(0, 255) ?? null,
          batchKey: batch.batchKey.slice(0, 500),
          sizeBytes: batch.content.length,
          storageKind: this.storage.kind,
          storageRef: ref,
          sourceRefs: batch.sourceRefs ?? null,
          retentionUntil: source.retentionDays ? new Date(batch.receivedAt.getTime() + source.retentionDays * 86_400_000) : null,
          purgedAt: null,
          run: run ? { id: run.id } : null,
          retryCount: () => 'retry_count + 1',
        } as never,
      );
      if (!result.affected) return { kind: 'in_progress', payload: existing };
    } catch (err) {
      // the corrected bytes were already received under another event: that delivery is the one that counts
      if (/duplicate entry/i.test(err instanceof Error ? err.message : '')) {
        const holder = await this.payloads.findOne({ where: { source: { id: source.id }, contentHash } });
        if (holder) return this.revisit(holder, run, now);
      }
      throw err;
    }
    const fresh = await this.payloads.findOne({ where: { id: existing.id } });
    return { kind: 'retry', payload: fresh ?? existing };
  }

  /** Batches that stayed RECEIVED far longer than any attempt takes (the process died, or the database failed, before they were finished) become FAILED, so they
   *  are visible and the next delivery of the same bytes processes them again. Returns how many were marked. */
  async failAbandoned(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - BATCH_ABANDONED_AFTER_MS);
    const result = await this.payloads.update({ status: BatchStatus.RECEIVED, processedAt: IsNull(), receivedAt: LessThan(cutoff) } as never, { status: BatchStatus.FAILED, errorMessage: ABANDONED_MESSAGE, processedAt: now } as never);
    if (result.affected) this.logger.warn(`${result.affected} batch(es) were left unfinished and are marked failed (they are processed again when delivered again).`);
    return result.affected ?? 0;
  }

  async finish(payload: ReadingRawPayload, patch: Partial<Pick<ReadingRawPayload, 'status' | 'errorMessage' | 'rowsReceived' | 'readingsInserted' | 'readingsDuplicate' | 'readingsConflict' | 'readingsAnomaly' | 'rowsRejected' | 'rejected'>>): Promise<void> {
    await this.payloads.update(payload.id, { ...patch, processedAt: new Date() });
  }

  readContent(payload: ReadingRawPayload): Promise<Buffer> {
    if (!payload.storageRef || payload.purgedAt) throw new Error('The raw payload has been purged.');
    return this.storage.read(payload.storageRef);
  }

  openStream(payload: ReadingRawPayload): NodeJS.ReadableStream {
    if (!payload.storageRef || payload.purgedAt) throw new Error('The raw payload has been purged.');
    return this.storage.openStream(payload.storageRef);
  }

  /** Decision D4: deletes the FILES of payloads whose retention has run out — only for sources that HAVE a retention policy (a payload's `retention_until` is
   *  set only then), never otherwise. The metadata row stays, marked purged, so the trace of what was received survives. */
  async purgeExpired(now = new Date(), sourceId?: number): Promise<{ purged: number; failed: number }> {
    const due = await this.payloads.find({
      where: { retentionUntil: LessThanOrEqual(now), purgedAt: IsNull(), storageRef: Not(IsNull()), ...(sourceId ? { source: { id: sourceId } } : {}) },
      take: 500,
    });
    let purged = 0;
    let failed = 0;
    for (const payload of due) {
      try {
        await this.storage.delete(payload.storageRef as string);
        await this.payloads.update(payload.id, { purgedAt: now });
        purged += 1;
      } catch {
        failed += 1;
      }
    }
    if (purged || failed) this.logger.log(`Raw payload retention: ${purged} purged, ${failed} failed`);
    return { purged, failed };
  }

  /** Payloads of one source, newest first (the batch list). */
  findByIds(ids: number[]): Promise<ReadingRawPayload[]> {
    return ids.length ? this.payloads.find({ where: { id: In(ids) } }) : Promise.resolve([]);
  }
}
