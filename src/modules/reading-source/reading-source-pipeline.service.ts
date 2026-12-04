import { Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { MeterReading } from '../sftp/entities/meter-reading.entity';
import { ValidationService } from '../sftp/validation.service';
import { ReadingSource } from '../reading-ingestion/entities/reading-source.entity';
import { ReadingSourceRun } from '../reading-ingestion/entities/reading-source-run.entity';
import { ReadingIngestionCoreService } from '../reading-ingestion/reading-ingestion-core.service';
import { instantToZonedDate } from '../reading-ingestion/mapping/date-parser';
import { fileNameGroups, mapRecords, MappingError, toCoreRows } from '../reading-ingestion/mapping/field-mapper';
import { MappingConfig, MapStats, RejectedRow } from '../reading-ingestion/mapping/mapping.types';
import { validateMapping } from '../reading-ingestion/mapping/mapping-validator';
import { parsePayload, PayloadParseError } from '../reading-ingestion/mapping/payload-parser';
import { RawBatch, RawPayloadService } from '../reading-ingestion/raw-payload.service';
import { BatchStatus } from '../reading-ingestion/reading-source.constants';
import { MeterKeyResolverService } from './meter-key-resolver.service';

export interface BatchResult {
  kind: 'processed' | 'duplicate' | 'failed';
  payloadId: number | null;
  rowsReceived: number;
  readingsInserted: number;
  readingsDuplicate: number;
  readingsConflict: number;
  readingsAnomaly: number;
  rowsRejected: number;
  /** Readings held back (stored unlinked, never billed) because their meter is outside the source's scope. */
  readingsQuarantined?: number;
  message?: string;
  /** A `failed` result that is not the batch's fault: try again shortly (another delivery of the same bytes is in flight). The push endpoint answers 503. */
  retryable?: boolean;
}

export interface PreviewRow {
  rowRef: string;
  meterKey: string;
  /** The CCB meter the identifier resolves to (null when it matches none). */
  meterCode: string | null;
  readingDate: string;
  observedAt: string | null;
  value: string;
  unit: string;
  /** What ingesting it would do: `ok` stored (clean or flagged), `invalid` flagged by validation, `unmapped` unknown meter, `duplicate` same value already stored, `conflict` different value already stored. */
  verdict: 'ok' | 'invalid' | 'unmapped' | 'duplicate' | 'conflict';
  issues: string[];
}

export interface MappingPreview {
  ok: boolean;
  error?: string;
  stats?: MapStats;
  rows: PreviewRow[];
  rejected: RejectedRow[];
  truncated: boolean;
  fileNameGroups?: Record<string, string>;
}

/** The communities / properties a source is set up to deliver for (its expectation scope), or null when it has none — a meter outside them is flagged as probably mapped wrongly (VAL-016). */
export function sourceScopeOf(source: Pick<ReadingSource, 'expectation'>): { communityIds: number[]; propertyIds: number[] } | null {
  const e = source.expectation;
  const communityIds = (e?.communityIds ?? []).map(Number).filter(Number.isInteger);
  const propertyIds = (e?.propertyIds ?? []).map(Number).filter(Number.isInteger);
  return communityIds.length > 0 || propertyIds.length > 0 ? { communityIds, propertyIds } : null;
}

const EMPTY: Omit<BatchResult, 'kind' | 'payloadId'> ={ rowsReceived: 0, readingsInserted: 0, readingsDuplicate: 0, readingsConflict: 0, readingsAnomaly: 0, rowsRejected: 0 };
const PREVIEW_ROWS = 200;
const MAX_REJECTED_STORED = 50;

/**
 * Raw batch → readings, for every source alike:  store the raw bytes (idempotent) → parse the payload → apply the source's mapping and unit normalization →
 * resolve meter identifiers → hand canonical rows to the ingestion core. `preview` runs the same steps without writing anything.
 *
 * The bytes are stored BEFORE anything can fail, so whatever happens next the payload is traceable; a batch whose parsing or mapping fails is recorded as
 * FAILED and never half-applied.
 */
@Injectable()
export class ReadingSourcePipelineService {
  private readonly logger = new Logger(ReadingSourcePipelineService.name);

  constructor(
    private readonly rawPayloads: RawPayloadService,
    private readonly core: ReadingIngestionCoreService,
    private readonly validation: ValidationService,
    private readonly keys: MeterKeyResolverService,
    private readonly dataSource: DataSource,
    @InjectRepository(MeterReading) private readonly readings: Repository<MeterReading>,
  ) {}

  async processBatch(source: ReadingSource, run: ReadingSourceRun | null, batch: RawBatch): Promise<BatchResult> {
    const recorded = await this.rawPayloads.record(source, run, batch);
    if (recorded.kind === 'duplicate') return { ...EMPTY, kind: 'duplicate', payloadId: recorded.payload.id, message: 'These bytes were already received and processed.' };
    // Never "duplicate" for a batch that is not finished: a sender (or an adapter that archives what it fetched) would stop retrying something that may yet fail.
    if (recorded.kind === 'in_progress') return { ...EMPTY, kind: 'failed', retryable: true, payloadId: recorded.payload.id, message: 'Another delivery of these bytes is being processed — try again shortly.' };
    if (recorded.kind === 'event_reused') return { ...EMPTY, kind: 'failed', payloadId: recorded.payload.id, message: 'This event id was already received with different content. Send the corrected content under a new event id.' };
    const payloadId = recorded.payload.id;
    const processingStartedAt = new Date();

    const validated = source.mapping ? validateMapping(source.mapping, { allowPassthrough: source.isLegacy }) : null;
    if (!validated?.ok || !validated.config) {
      const message = 'The source has no valid mapping: ' + (validated?.issues[0]?.message ?? 'none is configured') + '.';
      await this.rawPayloads.finish(recorded.payload, { status: BatchStatus.FAILED, errorMessage: message });
      return { ...EMPTY, kind: 'failed', payloadId, message };
    }
    const mapping = validated.config;

    try {
      const records = await parsePayload(batch.content, mapping);
      const mapped = mapRecords(records, mapping, batch.fileName);
      const resolution = await this.keys.resolve(mapping.meterKey.strategy, source.id, mapped.readings.map((r) => r.meterKey));
      const rejected = [...mapped.rejected];
      const usable = mapped.readings.filter((r) => {
        if (!resolution.ambiguous.has(r.meterKey)) return true;
        rejected.push({ rowRef: r.rowRef, reason: `the identifier "${r.meterKey.slice(0, 40)}" matches more than one CCB meter`, field: 'meterKey' });
        return false;
      });
      const canonical = toCoreRows(usable, (key, date) => resolution.codeAt?.(key, date) ?? resolution.map.get(key) ?? key);

      if (records.length === 0) throw new PayloadParseError('The payload holds no readings.');
      // A batch in which NOTHING was accepted is a failed batch, not a finished one: it stays retryable, so once the mapping is fixed (a missing unit factor,
      // say) the same bytes delivered again are processed instead of being answered "duplicate" for ever.
      if (canonical.rows.length === 0 && rejected.length > 0) {
        throw new PayloadParseError(`Every one of the ${rejected.length} row(s) was rejected — nothing was stored (${rejected[0].rowRef}: ${rejected[0].reason}). Fix the mapping and deliver it again.`);
      }
      const rowResult = await this.validation.validateRows(canonical.rows);
      const prepared = await this.core.prepare(canonical.rows, rowResult);
      const fallbackDate = instantToZonedDate(batch.receivedAt, source.timezone);

      const persisted = await this.dataSource.transaction((manager) =>
        this.core.persist(manager, {
          prepared,
          fallbackDate,
          processingStartedAt,
          fileName: batch.batchKey,
          sourceFile: null,
          trace: { sourceId: source.id, rawPayloadId: payloadId, rowRefs: canonical.rowRefs, observedAt: canonical.observedAt, scope: sourceScopeOf(source) },
        }),
      );

      const anomalies = rowResult.invalidRows + persisted.checkFlagged;
      const result: BatchResult = {
        kind: 'processed',
        payloadId,
        rowsReceived: records.length,
        // what was held back is not a stored reading: it waits, unlinked, for a person
        readingsInserted: canonical.rows.length - persisted.duplicateReadingCount - persisted.quarantinedCount,
        readingsQuarantined: persisted.quarantinedCount,
        readingsDuplicate: persisted.duplicateReadingCount,
        readingsConflict: persisted.conflictCount,
        readingsAnomaly: anomalies,
        rowsRejected: rejected.length,
      };
      await this.rawPayloads.finish(recorded.payload, {
        status: anomalies > 0 || rejected.length > 0 || persisted.conflictCount > 0 ? BatchStatus.PARTIAL : BatchStatus.PROCESSED,
        rowsReceived: result.rowsReceived,
        readingsInserted: result.readingsInserted,
        readingsDuplicate: result.readingsDuplicate,
        readingsConflict: result.readingsConflict,
        readingsAnomaly: result.readingsAnomaly,
        rowsRejected: result.rowsRejected,
        rejected: [
          // rows set aside by the daily pick are not rejected, but the count of rows must reconcile: say so
          ...(mapped.stats.pickedAway > 0 ? [{ rowRef: '(daily pick)', reason: `${mapped.stats.pickedAway} other value(s) of the same meter and day were set aside: only one reading per meter per day is kept.` }] : []),
          ...(persisted.quarantinedCount > 0
            ? [{ rowRef: '(outside source scope)', reason: `${persisted.quarantinedCount} reading(s) are for meters outside the communities and properties this source is set up for: they were held back (Unlinked readings) and nothing is billed from them until the scope or the identifier is corrected.` }]
            : []),
          ...rejected.slice(0, MAX_REJECTED_STORED).map((r) => ({ rowRef: r.rowRef, reason: r.reason })),
        ],
      });
      return result;
    } catch (err) {
      // A problem with the payload or the mapping is the sender's / the administrator's to fix, so its text says exactly what is wrong. Anything else is an internal
      // error (a database message, a path, a stack): that text is kept in the server log under a reference and never stored on the batch or returned to a sender.
      const known = err instanceof PayloadParseError || err instanceof MappingError;
      const reference = known ? null : randomBytes(4).toString('hex');
      const message = known ? err.message : `The batch could not be imported because of an internal error (reference ${reference}). It was kept: delivering it again processes it. The server log has the details.`;
      if (known) this.logger.warn(`${source.code}: batch "${batch.batchKey}" failed: ${message}`);
      else this.logger.error(`${source.code}: batch "${batch.batchKey}" failed unexpectedly [${reference}]: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      // if even this cannot be written (the database is down) the batch stays RECEIVED: it is taken over after its lease and marked failed by the sweeper — say so loudly
      await this.rawPayloads
        .finish(recorded.payload, { status: BatchStatus.FAILED, errorMessage: message.slice(0, 1000) })
        .catch((finishErr: unknown) => this.logger.error(`${source.code}: batch "${batch.batchKey}" could not be marked failed (it will be taken over after its lease): ${finishErr instanceof Error ? finishErr.message : String(finishErr)}`));
      return { ...EMPTY, kind: 'failed', payloadId, message };
    }
  }

  /** Runs a payload through parsing, mapping, unit normalization and validation against `mapping` and reports what ingesting it would do — WITHOUT writing
   *  anything (no raw payload, no reading, no conflict). `mapping` is the one being edited, saved or not. */
  async preview(mapping: MappingConfig, sourceId: number | null, content: Buffer, fileName: string | null): Promise<MappingPreview> {
    try {
      const records = await parsePayload(content, mapping);
      const groups = mapping.fileName ? fileNameGroups(mapping, fileName) : undefined;
      const mapped = mapRecords(records, mapping, fileName);
      const resolution = await this.keys.resolve(mapping.meterKey.strategy, sourceId ?? 0, mapped.readings.map((r) => r.meterKey));
      const rejected = [...mapped.rejected];
      const usable = mapped.readings.filter((r) => {
        if (!resolution.ambiguous.has(r.meterKey)) return true;
        rejected.push({ rowRef: r.rowRef, reason: `the identifier "${r.meterKey.slice(0, 40)}" matches more than one CCB meter`, field: 'meterKey' });
        return false;
      });
      const canonical = toCoreRows(usable, (key, date) => resolution.codeAt?.(key, date) ?? resolution.map.get(key) ?? key);
      const rowResult = await this.validation.validateRows(canonical.rows);
      const prepared = await this.core.prepare(canonical.rows, rowResult);

      const pairs = canonical.rows.flatMap((row) => {
        const h = prepared.hierarchyByMeterId.get(row.meter_id?.trim() ?? '');
        return h ? [{ subMeterId: h.subMeterId, date: row.reading_date }] : [];
      });
      const existing = new Map<string, string | null>();
      if (pairs.length > 0) {
        const found = await this.readings.find({ where: { subMeter: { id: In([...new Set(pairs.map((p) => p.subMeterId))]) } }, relations: { subMeter: true }, withDeleted: true, select: { id: true, readingDate: true, readingValue: true, subMeter: { id: true } } });
        for (const r of found) existing.set(`${r.subMeter?.id}::${String(r.readingDate).slice(0, 10)}`, r.readingValue ?? null);
      }
      const errorsByRow = new Map<number, string[]>();
      for (const e of rowResult.errors) errorsByRow.set(e.row, [...(errorsByRow.get(e.row) ?? []), e.message]);

      const rows: PreviewRow[] = canonical.rows.slice(0, PREVIEW_ROWS).map((row, index) => {
        const reading = usable[index];
        const hierarchy = prepared.hierarchyByMeterId.get(row.meter_id?.trim() ?? '');
        const issues = errorsByRow.get(index + 1) ?? [];
        let verdict: PreviewRow['verdict'] = 'ok';
        if (issues.length > 0) verdict = 'invalid';
        else if (!hierarchy) {
          verdict = 'unmapped';
          issues.push('No CCB meter matches this identifier.');
        } else {
          const stored = existing.get(`${hierarchy.subMeterId}::${row.reading_date}`);
          if (stored !== undefined) verdict = stored !== null && Number(stored).toFixed(4) !== Number(row.reading_value).toFixed(4) ? 'conflict' : 'duplicate';
        }
        return { rowRef: reading.rowRef, meterKey: reading.meterKey, meterCode: hierarchy ? row.meter_id : null, readingDate: row.reading_date, observedAt: reading.observedAt, value: row.reading_value, unit: row.unit, verdict, issues };
      });
      return { ok: true, stats: { ...mapped.stats, rejected: rejected.length }, rows, rejected: rejected.slice(0, 100), truncated: canonical.rows.length > PREVIEW_ROWS, fileNameGroups: groups };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), rows: [], rejected: [], truncated: false };
    }
  }
}
