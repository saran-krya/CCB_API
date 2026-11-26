import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomBytes } from 'crypto';
import { In, Repository } from 'typeorm';
import { AUDIT_MODULE, READING_SOURCE_AUDIT_ACTION } from '../../audit/audit.constants';
import { AuditService } from '../../audit/audit.service';
import { SubMeter } from '../meter/entities/sub-meter.entity';
import { parsePayload, PayloadParseError } from '../reading-ingestion/mapping/payload-parser';
import { RawRecord } from '../reading-ingestion/mapping/mapping.types';
import { ReadingSource } from '../reading-ingestion/entities/reading-source.entity';
import { RAW_PAYLOAD_STORAGE, RawPayloadStorage } from '../reading-ingestion/raw-payload-storage.service';
import { SourceLockService } from '../reading-source/source-lock.service';
import { MatchCandidate, MeterMasterRecord } from './entities/meter-master-record.entity';
import { MeterMasterImport } from './entities/meter-master-import.entity';
import {
  EVIDENCE,
  IMPORT_CHANNEL,
  IMPORT_STATUS,
  ImportChannel,
  MAPPING_METHOD,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_ROWS,
  RECORD_STATUS,
  RESOLUTION,
  EXCEPTION_TYPE,
} from './meter-master.constants';
import { MeterMasterMapping, NormalizedMasterRecord, normalizeMasterRecords, validateMasterMapping } from './meter-master-mapping';
import { MatchDecision, toCandidate } from './meter-match';
import { MatchContext, MeterMatchingService } from './meter-matching.service';
import { MeterMappingService } from './meter-mapping.service';

export interface ImportRequest {
  sourceId: number;
  channel: ImportChannel;
  /** The field mapping and matching rules, as supplied (validated here). */
  mapping: unknown;
  /** The original bytes: the uploaded file, or the JSON text of the posted records. */
  content: Buffer;
  fileName?: string | null;
  /** Read, match and report — write nothing (no import, no record, no mapping, no stored payload). */
  dryRun?: boolean;
  userId: number | null;
}

export interface ImportCounts {
  rowsTotal: number;
  autoMapped: number;
  alreadyMapped: number;
  pendingReview: number;
  rejected: number;
  duplicateRows: number;
}

/** One row of a dry run: what the import WOULD do with it. */
export interface PreviewRow {
  rowRef: string;
  externalMeterId: string | null;
  serialNumber: string | null;
  propertyRef: string | null;
  unitRef: string | null;
  outcome: 'would_auto_map' | 'already_mapped' | 'pending_review' | 'rejected' | 'duplicate_row';
  exceptionType?: string;
  detail?: string;
  meter?: MatchCandidate;
}

export interface ImportOutcome {
  dryRun: boolean;
  importId: number | null;
  status: string;
  counts: ImportCounts;
  rows: PreviewRow[];
  /** The source's own reading mapping does not resolve meters through these identifiers (so mapped readings would not use them yet). */
  readingsUseIdentifiers: boolean;
}

const EXTENSION: Record<string, string> = { csv: 'csv', xlsx: 'xlsx', json: 'json', xml: 'xml' };
const PREVIEW_LIMIT = 200;
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

type Fields = Pick<NormalizedMasterRecord, 'externalMeterId' | 'serialNumber' | 'propertyRef' | 'unitRef' | 'additionalIdentifier' | 'installedAt'>;

/**
 * Imports a provider's meter master data (a CSV / Excel / JSON / XML file, or records posted as JSON) and maps what can be mapped, automatically and only on
 * verified evidence. Per record the engine either maps the provider's identifier to ONE CCB meter (`meter_external_ids`), finds it already mapped, or puts it in the
 * exception queue with the reason — it never creates or changes a Unit-Meter assignment, never guesses, never fuzzy-matches.
 *
 * Idempotent by construction: a record is the current state of (source, identifier), so importing the same data again updates records instead of adding any, an
 * identifier that is already mapped is "already mapped" (no second mapping), and the same file twice just makes a second import row whose counts say so. The original
 * payload and the field mapping used are kept with every import, and the import is audited.
 */
@Injectable()
export class MeterMasterImportService {
  private readonly logger = new Logger(MeterMasterImportService.name);

  constructor(
    @InjectRepository(ReadingSource) private readonly sources: Repository<ReadingSource>,
    @InjectRepository(MeterMasterImport) private readonly imports: Repository<MeterMasterImport>,
    @InjectRepository(MeterMasterRecord) private readonly records: Repository<MeterMasterRecord>,
    private readonly matching: MeterMatchingService,
    private readonly mappings: MeterMappingService,
    private readonly locks: SourceLockService,
    private readonly audit: AuditService,
    @Inject(RAW_PAYLOAD_STORAGE) private readonly storage: RawPayloadStorage,
  ) {}

  /** The mapping validated and ready, or a 400 naming every problem. */
  validate(raw: unknown, channel: ImportChannel): MeterMasterMapping {
    const input = channel === IMPORT_CHANNEL.API && typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>), format: 'json' } : raw;
    const result = validateMasterMapping(input);
    if (!result.ok || !result.config) {
      throw new BadRequestException({ message: result.issues.map((i) => `${i.path}: ${i.message}`), issues: result.issues });
    }
    return result.config;
  }

  async run(request: ImportRequest): Promise<ImportOutcome> {
    const source = await this.sources.findOne({ where: { id: request.sourceId } });
    if (!source) throw new NotFoundException('Reading source not found.');
    const mapping = this.validate(request.mapping, request.channel);
    if (request.content.length === 0) throw new BadRequestException('The import is empty.');
    if (request.content.length > MAX_IMPORT_BYTES) throw new BadRequestException(`The import is larger than ${MAX_IMPORT_BYTES / 1024 / 1024} MB: send it in parts (importing again is safe).`);

    let parsed: RawRecord[];
    try {
      parsed = await parsePayload(request.content, mapping);
    } catch (err) {
      if (err instanceof PayloadParseError) throw new BadRequestException(err.message);
      throw err;
    }
    if (parsed.length === 0) throw new BadRequestException('The file holds no meter records.');
    if (parsed.length > MAX_IMPORT_ROWS) throw new BadRequestException(`The import has ${parsed.length} rows; at most ${MAX_IMPORT_ROWS} are accepted at once: send it in parts (importing again is safe).`);

    const normalized = normalizeMasterRecords(parsed, mapping, source.timezone);
    const readingsUseIdentifiers = (source.mapping as { meterKey?: { strategy?: string } } | null)?.meterKey?.strategy === 'alias';

    if (request.dryRun) return this.preview(source, mapping, normalized, readingsUseIdentifiers);

    const lock = await this.locks.acquire('import', source.id);
    if (!lock) throw new ConflictException('Another import for this source is running. Try again in a moment.');
    try {
      return await this.execute(source, mapping, normalized, request, readingsUseIdentifiers);
    } finally {
      await lock.release();
    }
  }

  // ── grouping ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Splits rows into the ones to process (one per identifier), invalid ones, repeats of an identical row, and identifiers that repeat with DIFFERENT details. */
  private group(rows: NormalizedMasterRecord[]) {
    const valid = new Map<string, NormalizedMasterRecord>();
    const invalid: NormalizedMasterRecord[] = [];
    const repeats: NormalizedMasterRecord[] = [];
    const clashing = new Map<string, string[]>();
    for (const row of rows) {
      if (row.problems.length > 0) {
        if (!invalid.some((r) => r.recordKey === row.recordKey)) invalid.push(row);
        else repeats.push(row);
        continue;
      }
      const first = valid.get(row.recordKey);
      if (!first) valid.set(row.recordKey, row);
      else if (first.contentHash === row.contentHash) repeats.push(row);
      else {
        repeats.push(row);
        clashing.set(row.recordKey, [...(clashing.get(row.recordKey) ?? [first.rowRef]), row.rowRef]);
      }
    }
    return { valid, invalid, repeats, clashing };
  }

  // ── dry run ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  private async preview(source: ReadingSource, mapping: MeterMasterMapping, rows: NormalizedMasterRecord[], readingsUseIdentifiers: boolean): Promise<ImportOutcome> {
    const { valid, invalid, repeats, clashing } = this.group(rows);
    const counts: ImportCounts = { rowsTotal: rows.length, autoMapped: 0, alreadyMapped: 0, pendingReview: 0, rejected: invalid.length, duplicateRows: repeats.length };
    const out: PreviewRow[] = [];
    const add = (row: NormalizedMasterRecord, outcome: PreviewRow['outcome'], extra: Partial<PreviewRow> = {}) => {
      if (out.length < PREVIEW_LIMIT) out.push({ rowRef: row.rowRef, externalMeterId: row.externalMeterId, serialNumber: row.serialNumber, propertyRef: row.propertyRef, unitRef: row.unitRef, outcome, ...extra });
    };
    for (const row of invalid) add(row, 'rejected', { detail: row.problems.join('; ') });
    const ctx = await this.matching.buildContext(source.id, [...valid.values()], mapping.matching);
    for (const row of valid.values()) {
      const clash = clashing.get(row.recordKey);
      if (clash) {
        counts.pendingReview += 1;
        add(row, 'pending_review', { exceptionType: EXCEPTION_TYPE.DUPLICATE_EXTERNAL_ID, detail: `The identifier appears ${clash.length} times in this file with different details (${clash.join(', ')}).` });
        continue;
      }
      const decision = this.matching.decide(row, ctx);
      if (decision.outcome === 'auto_map') {
        counts.autoMapped += 1;
        add(row, 'would_auto_map', { meter: toCandidate(decision.meter, `evidence: ${decision.evidence}`) });
        this.matching.claim(ctx, decision.meter.id, row.externalMeterId as string);
      } else if (decision.outcome === 'unchanged') {
        counts.alreadyMapped += 1;
        add(row, 'already_mapped', { meter: toCandidate(decision.meter) });
      } else {
        counts.pendingReview += 1;
        add(row, 'pending_review', { exceptionType: decision.type, detail: decision.detail, ...(decision.candidates[0] ? { meter: decision.candidates[0] } : {}) });
      }
    }
    for (const row of repeats) if (out.length < PREVIEW_LIMIT) add(row, 'duplicate_row', { detail: 'The identifier is repeated in this file.' });
    return { dryRun: true, importId: null, status: 'dry_run', counts, rows: out, readingsUseIdentifiers };
  }

  // ── the import ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
  private async execute(source: ReadingSource, mapping: MeterMasterMapping, rows: NormalizedMasterRecord[], request: ImportRequest, readingsUseIdentifiers: boolean): Promise<ImportOutcome> {
    const now = new Date();
    const hash = sha256(request.content);
    const stored = await this.storage.put({ sourceCode: source.code, content: request.content, hash, extension: EXTENSION[mapping.format] ?? 'bin', receivedAt: now });
    const importRow = await this.imports.save(
      this.imports.create({
        source,
        channel: request.channel,
        format: mapping.format,
        fileName: request.fileName?.slice(0, 255) ?? null,
        contentHash: hash,
        rawRef: stored.ref,
        mapping: mapping as unknown as Record<string, unknown>,
        status: IMPORT_STATUS.PROCESSING,
        rowsTotal: rows.length,
        importedBy: request.userId,
        startedAt: now,
      }),
    );

    const counts: ImportCounts = { rowsTotal: rows.length, autoMapped: 0, alreadyMapped: 0, pendingReview: 0, rejected: 0, duplicateRows: 0 };
    let errors = 0;
    try {
      const { valid, invalid, repeats, clashing } = this.group(rows);
      counts.duplicateRows = repeats.length;
      const keys = [...new Set([...valid.keys(), ...invalid.map((r) => r.recordKey)])];
      const existingRows: MeterMasterRecord[] = [];
      for (let i = 0; i < keys.length; i += 800) existingRows.push(...(await this.records.find({ where: { source: { id: source.id }, recordKey: In(keys.slice(i, i + 800)) }, relations: { matchedSubMeter: true } })));
      const existing = new Map(existingRows.map((r) => [r.recordKey, r]));

      // rows that cannot be used at all
      for (const row of invalid) {
        await this.upsert(source, importRow, existing.get(row.recordKey), row, { status: RECORD_STATUS.REJECTED, exceptionType: null, exceptionDetail: row.problems.join('; ').slice(0, 500), candidates: null, matchedSubMeter: null, evidence: null, resolution: null });
        counts.rejected += 1;
      }

      // what changed since last time: an unchanged mapped record, or one an administrator refused, is left alone
      const toEvaluate: NormalizedMasterRecord[] = [];
      for (const row of valid.values()) {
        const before = existing.get(row.recordKey);
        if (before && before.contentHash === row.contentHash && before.status === RECORD_STATUS.MAPPED) {
          await this.touch(before, importRow, row);
          counts.alreadyMapped += 1;
        } else if (before && before.contentHash === row.contentHash && before.status === RECORD_STATUS.REJECTED && before.resolvedBy !== null) {
          await this.touch(before, importRow, row);
          counts.rejected += 1;
        } else toEvaluate.push(row);
      }

      const ctx = await this.matching.buildContext(source.id, toEvaluate, mapping.matching);
      for (const row of toEvaluate) {
        try {
          const clash = clashing.get(row.recordKey);
          const decision: MatchDecision = clash
            ? { outcome: 'exception', type: EXCEPTION_TYPE.DUPLICATE_EXTERNAL_ID, detail: `The identifier appears ${clash.length} times in this file with different details (${clash.join(', ')}). Fix the file or decide by hand.`, candidates: [] }
            : this.matching.decide(row, ctx);
          const result = await this.apply(source, importRow, existing.get(row.recordKey), row, decision, ctx, request.userId);
          counts[result] += 1;
        } catch (err) {
          errors += 1;
          const ref = randomBytes(4).toString('hex');
          this.logger.error(`Import #${importRow.id}, ${row.rowRef} (${row.externalMeterId}) failed [${ref}]: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
          await this.upsert(source, importRow, existing.get(row.recordKey), row, {
            status: RECORD_STATUS.PENDING,
            exceptionType: EXCEPTION_TYPE.NO_MATCH,
            exceptionDetail: `It could not be matched because of an internal error (reference ${ref}). Re-run matching; the server log has the details.`,
            candidates: null,
            matchedSubMeter: null,
            evidence: null,
            resolution: null,
          }).catch(() => undefined);
          counts.pendingReview += 1;
        }
      }

      // mappings follow the assignment history: a meter replaced since the last import has its old mappings closed (never deleted)
      const closed = await this.mappings.closeEndedMappings(source.id);
      if (closed > 0) this.logger.log(`${source.code}: ${closed} mapping(s) closed to follow the assignment history.`);

      Object.assign(importRow, counts, { status: IMPORT_STATUS.COMPLETED, finishedAt: new Date(), errorMessage: errors > 0 ? `${errors} record(s) could not be processed because of an internal error: they are in the exception queue; see the server log.` : null });
    } catch (err) {
      Object.assign(importRow, counts, { status: IMPORT_STATUS.FAILED, finishedAt: new Date(), errorMessage: `The import stopped because of an internal error: see the server log.` });
      this.logger.error(`Import #${importRow.id} failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      await this.imports.save(importRow);
      throw err;
    }
    await this.imports.save(importRow);
    await this.audit.record({
      moduleName: AUDIT_MODULE.READING_SOURCE,
      entityId: importRow.id,
      action: READING_SOURCE_AUDIT_ACTION.METER_IMPORT,
      oldValue: null,
      newValue: { sourceId: source.id, source: source.code, channel: request.channel, format: mapping.format, fileName: importRow.fileName, ...counts },
      performedBy: request.userId,
    }).catch((err: unknown) => this.logger.warn(`Could not audit import #${importRow.id}: ${err instanceof Error ? err.message : String(err)}`));
    return { dryRun: false, importId: importRow.id, status: importRow.status, counts, rows: [], readingsUseIdentifiers };
  }

  /** The record, brought up to date with this row and import (created if it is new). */
  private async upsert(
    source: ReadingSource,
    importRow: MeterMasterImport | null,
    existing: MeterMasterRecord | undefined,
    row: Fields & Pick<NormalizedMasterRecord, 'rowRef' | 'raw' | 'recordKey' | 'contentHash'> & Partial<Pick<NormalizedMasterRecord, 'manufacturer' | 'model'>>,
    outcome: Pick<MeterMasterRecord, 'status' | 'exceptionType' | 'exceptionDetail' | 'candidates' | 'evidence' | 'resolution'> & { matchedSubMeter: { id: number } | null },
  ): Promise<MeterMasterRecord> {
    const record = existing ?? this.records.create({ source, recordKey: row.recordKey, resolvedBy: null, resolvedAt: null, resolutionNote: null });
    Object.assign(record, {
      lastImport: importRow,
      externalMeterId: row.externalMeterId,
      serialNumber: row.serialNumber,
      manufacturer: row.manufacturer ?? null,
      model: row.model ?? null,
      propertyRef: row.propertyRef,
      unitRef: row.unitRef,
      installedAt: row.installedAt,
      additionalIdentifier: row.additionalIdentifier,
      rowRef: row.rowRef,
      raw: row.raw,
      contentHash: row.contentHash,
      status: outcome.status,
      exceptionType: outcome.exceptionType,
      exceptionDetail: outcome.exceptionDetail,
      candidates: outcome.candidates,
      matchedSubMeter: outcome.matchedSubMeter ? ({ id: outcome.matchedSubMeter.id } as SubMeter) : null,
      evidence: outcome.evidence,
      resolution: outcome.resolution,
    });
    return this.records.save(record);
  }

  /** An unchanged, already decided record: only the import it was last seen in moves on. */
  private async touch(record: MeterMasterRecord, importRow: MeterMasterImport, row: NormalizedMasterRecord): Promise<void> {
    record.lastImport = importRow;
    record.rowRef = row.rowRef;
    await this.records.save(record);
  }

  /** Writes what the decision says and returns which count it belongs to. Public: re-running matching applies decisions the same way. */
  async apply(
    source: ReadingSource,
    importRow: MeterMasterImport | null,
    existing: MeterMasterRecord | undefined,
    row: Fields & Pick<NormalizedMasterRecord, 'rowRef' | 'raw' | 'recordKey' | 'contentHash'> & Partial<Pick<NormalizedMasterRecord, 'manufacturer' | 'model'>>,
    decision: MatchDecision,
    ctx: MatchContext,
    userId: number | null,
  ): Promise<'autoMapped' | 'alreadyMapped' | 'pendingReview'> {
    if (decision.outcome === 'exception') {
      await this.upsert(source, importRow, existing, row, { status: RECORD_STATUS.PENDING, exceptionType: decision.type, exceptionDetail: decision.detail, candidates: decision.candidates, matchedSubMeter: null, evidence: null, resolution: null });
      return 'pendingReview';
    }
    if (decision.outcome === 'unchanged') {
      await this.upsert(source, importRow, existing, row, { status: RECORD_STATUS.MAPPED, exceptionType: null, exceptionDetail: null, candidates: null, matchedSubMeter: decision.meter, evidence: EVIDENCE.EXISTING_MAPPING, resolution: RESOLUTION.EXISTING });
      return 'alreadyMapped';
    }
    // auto_map: the record first (the mapping points back at it), then the mapping
    const record = await this.upsert(source, importRow, existing, row, { status: RECORD_STATUS.MAPPED, exceptionType: null, exceptionDetail: null, candidates: null, matchedSubMeter: decision.meter, evidence: decision.evidence, resolution: RESOLUTION.AUTO });
    try {
      const result = await this.mappings.map({
        sourceId: source.id,
        subMeterId: decision.meter.id,
        externalId: row.externalMeterId as string,
        validFrom: decision.validFrom,
        method: MAPPING_METHOD.AUTO,
        importId: importRow?.id ?? null,
        recordId: record.id,
        userId,
        note: `${decision.evidence.replace('_', ' ')}${row.rowRef ? ` (${row.rowRef})` : ''}`,
      });
      this.matching.claim(ctx, decision.meter.id, row.externalMeterId as string);
      return result.created ? 'autoMapped' : 'alreadyMapped';
    } catch (err) {
      if (!(err instanceof ConflictException)) throw err;
      // somebody mapped it between the check and the write: the engine does not override — it asks
      await this.upsert(source, importRow, record, row, { status: RECORD_STATUS.PENDING, exceptionType: EXCEPTION_TYPE.DUPLICATE_EXTERNAL_ID, exceptionDetail: err.message.slice(0, 500), candidates: [toCandidate(decision.meter)], matchedSubMeter: null, evidence: null, resolution: null });
      return 'pendingReview';
    }
  }
}
