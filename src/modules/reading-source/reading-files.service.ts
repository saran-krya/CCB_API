import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { SORT_ORDER } from '../../common/constants/sort.constants';
import { ReadingRawPayload } from '../reading-ingestion/entities/reading-raw-payload.entity';
import { ReadingSource } from '../reading-ingestion/entities/reading-source.entity';
import { BatchStatus, LEGACY_SFTP_SOURCE_CODE, LEGACY_SFTP_SOURCE_NAME } from '../reading-ingestion/reading-source.constants';
import { SftpFileListItemDto } from '../sftp/dto/sftp-file-list-response.dto';
import { SftpFileQueryDto } from '../sftp/dto/sftp-file-query.dto';
import { SftpIngestionStatus } from '../sftp/entities/sftp-ingestion-status.enum';
import { SftpFileListService } from '../sftp/sftp-file-list.service';
import { FileRecordStatus, FilesQueryDto } from './dto/reading-files.dto';
import { businessSourceRefs } from './reading-source-refs';
import { applySearch } from '../../common/utils/search-text.util';

/**
 * One line of the Files tab of Meter Reading Operations: something a source RECEIVED (a file, an API response, a webhook delivery, a group of messages), or — for the SFTP
 * file log, which is the only place that records it — a delivery that was EXPECTED and never arrived. Only the fields that apply to the record are filled: a REST or MQTT
 * payload has no file name and no community; nothing is invented to fill a column.
 */
export interface FileRecordView {
  /** Unique across both kinds of record: `log:<id>` (the SFTP file log) or `batch:<id>` (a received batch of any other source). */
  key: string;
  /** `received` = something arrived. `missing` = a record of an EXPECTED delivery that did not (there is no file). */
  kind: 'received' | 'missing';
  source: { id: number | null; code: string; name: string; adapterKey: string };
  /** The file name, when the source delivered a file. */
  fileName: string | null;
  /** What identifies the record when it has no file name: the batch key of a payload / event, the DTU of a missing delivery. */
  reference: string;
  sizeBytes: number | null;
  /** When it ARRIVED. Null for an expected delivery that did not: nothing arrived, so there is no received time (its `expectedAt` is not one). */
  receivedAt: string | null;
  /** Only an expected delivery has one: when it was due — the SFTP file log stamps the row at the poll that looked for the delivery and found nothing. Null for everything received. */
  expectedAt: string | null;
  processedAt: string | null;
  readingDate: string | null;
  community: string | null;
  property: string | null;
  dtu: string | null;
  status: FileRecordStatus;
  recordsReceived: number;
  /** Readings stored. */
  valid: number;
  anomaly: number;
  /** Only where the source counts them (a batch does). */
  duplicate: number | null;
  conflict: number | null;
  rejected: number | null;
  errorMessage: string | null;
  processingDurationMs: number | null;
  /** Where the record came from, only what applies to its transport (see reading-source-refs.ts). */
  details: Record<string, string> | null;
  /** The SFTP file log row behind the record: its readings can be opened (`sourceFileId`). */
  sftpFileId: number | null;
  batchId: number | null;
  /** Only a batch: its raw payload was deleted by the source's retention policy, so it can no longer be run again. Null for everything else. */
  purged: boolean | null;
}

export interface FilesPageView {
  items: FileRecordView[];
  total: number;
  page: number;
  limit: number;
}

/** The two streams are merged newest-first, so a page needs the first `offset + limit` of each: this bounds how far down the list a page may be. */
const MAX_WINDOW = 5000;

const EMPTY_LOGS = { items: [] as SftpFileListItemDto[], total: 0 };
const EMPTY_BATCHES = { rows: [] as ReadingRawPayload[], total: 0 };

const LOG_STATUS: Record<string, FileRecordStatus> = {
  [SftpIngestionStatus.DOWNLOADED]: 'received',
  [SftpIngestionStatus.VALIDATED]: 'received',
  [SftpIngestionStatus.PROCESSED]: 'processed',
  [SftpIngestionStatus.FAILED]: 'failed',
  [SftpIngestionStatus.MISSING]: 'missing',
  [SftpIngestionStatus.DUPLICATE]: 'duplicate',
};

/** Where a record sits in the newest-first order: when it arrived, or — for an expected delivery that never did — when it was due (the same stamp the file log sorts it by). */
const timeOf = (record: FileRecordView): number => {
  const at = record.receivedAt ?? record.expectedAt;
  return at ? Date.parse(at) || 0 : 0;
};

/**
 * The unified Files list: what EVERY source received, newest first, in one list.
 *
 * It reads the two places received items are recorded and invents nothing: the batches of every source (`reading_raw_payloads` — a file, an API page, a webhook delivery, a
 * group of messages) and the SFTP file log (`sftp_ingestion_logs`, through the existing SftpFileListService — its filters, its community / property resolution, its history
 * and its records of files that never arrived). The legacy SFTP source writes BOTH a log row and a batch for each file; its log row is the fuller one, so its batches are left
 * out here and a file is never listed twice. Nothing is copied or moved: this only reads.
 */
@Injectable()
export class ReadingFilesService {
  constructor(
    @InjectRepository(ReadingRawPayload) private readonly payloads: Repository<ReadingRawPayload>,
    @InjectRepository(ReadingSource) private readonly sources: Repository<ReadingSource>,
    private readonly fileLog: SftpFileListService,
  ) {}

  // ── which streams can answer a question ─────────────────────────────────────────────────────────────────────────

  private legacySource(): Promise<ReadingSource | null> {
    return this.sources.findOne({ where: { isLegacy: true } });
  }

  /** The SFTP file log belongs to the legacy SFTP source, so a source or type filter that excludes it excludes the log. */
  private includeLog(query: FilesQueryDto, legacy: ReadingSource | null): boolean {
    if (query.sourceType && query.sourceType !== (legacy?.adapterKey ?? 'sftp')) return false;
    if (query.sourceId && query.sourceId !== legacy?.id) return false;
    return true;
  }

  /** A batch carries no community, property or reading date of its own (it can span many), so a filter on one of them can only be answered by the SFTP file log. */
  private includeBatches(query: FilesQueryDto): boolean {
    return !query.communityId && !query.property && !query.readingDate;
  }

  /** The file-log status a unified status stands for; `skip` = the log has no such record; undefined = no status filter. */
  private logStatus(status?: FileRecordStatus): SftpIngestionStatus | 'skip' | undefined {
    switch (status) {
      case undefined:
        return undefined;
      case 'processed':
        return SftpIngestionStatus.PROCESSED;
      case 'failed':
        return SftpIngestionStatus.FAILED;
      case 'missing':
        return SftpIngestionStatus.MISSING;
      case 'duplicate':
        return SftpIngestionStatus.DUPLICATE;
      case 'received':
        return SftpIngestionStatus.DOWNLOADED;
      default:
        return 'skip';
    }
  }

  /** The batch status a unified status stands for; `skip` = a batch is never that (a duplicate delivery is not stored again, a missing one never arrived). */
  private batchStatus(status?: FileRecordStatus): BatchStatus | 'skip' | undefined {
    switch (status) {
      case undefined:
        return undefined;
      case 'received':
        return BatchStatus.RECEIVED;
      case 'processed':
        return BatchStatus.PROCESSED;
      case 'partial':
        return BatchStatus.PARTIAL;
      case 'failed':
        return BatchStatus.FAILED;
      default:
        return 'skip';
    }
  }

  // ── the two streams ─────────────────────────────────────────────────────────────────────────────────────────────

  private async logs(query: FilesQueryDto, status: FileRecordStatus | undefined, limit: number): Promise<{ items: SftpFileListItemDto[]; total: number }> {
    const mapped = this.logStatus(status);
    if (mapped === 'skip') return EMPTY_LOGS;
    const result = await this.fileLog.findAll({
      page: 1,
      limit,
      sortBy: 'createdAt',
      sortOrder: SORT_ORDER.DESC,
      ...(mapped ? { status: mapped } : {}),
      communityId: query.communityId,
      property: query.property,
      sftpDate: query.receivedDate,
      readingDate: query.readingDate,
      search: query.search,
    } as SftpFileQueryDto);
    return { items: result.items, total: result.pagination.total };
  }

  private batchQuery(query: FilesQueryDto, status: BatchStatus | undefined) {
    const qb = this.payloads.createQueryBuilder('p').innerJoinAndSelect('p.source', 's');
    // the legacy SFTP source's files are listed from the file log (see the class comment)
    qb.where('s.isLegacy = :legacy', { legacy: false });
    if (query.sourceId) qb.andWhere('s.id = :sourceId', { sourceId: query.sourceId });
    if (query.sourceType) qb.andWhere('s.adapterKey = :sourceType', { sourceType: query.sourceType });
    if (status) qb.andWhere('p.status = :status', { status });
    if (query.receivedDate) qb.andWhere('DATE(p.received_at) = :receivedDate', { receivedDate: query.receivedDate });
    applySearch(qb, ['p.batch_key', 'p.file_name'], query.search);
    return qb;
  }

  private async batches(query: FilesQueryDto, status: FileRecordStatus | undefined, limit: number): Promise<{ rows: ReadingRawPayload[]; total: number }> {
    const mapped = this.batchStatus(status);
    if (mapped === 'skip') return EMPTY_BATCHES;
    const [rows, total] = await this.batchQuery(query, mapped).orderBy('p.receivedAt', 'DESC').addOrderBy('p.id', 'DESC').take(limit).getManyAndCount();
    return { rows, total };
  }

  // ── records ─────────────────────────────────────────────────────────────────────────────────────────────────────

  private fromLog(item: SftpFileListItemDto, legacy: ReadingSource | null): FileRecordView {
    const status = LOG_STATUS[item.file_status] ?? 'received';
    const missing = status === 'missing';
    return {
      key: `log:${item.id}`,
      kind: missing ? 'missing' : 'received',
      source: legacy
        ? { id: legacy.id, code: legacy.code, name: legacy.name, adapterKey: legacy.adapterKey }
        : { id: null, code: LEGACY_SFTP_SOURCE_CODE, name: LEGACY_SFTP_SOURCE_NAME, adapterKey: 'sftp' },
      fileName: item.file_name,
      reference: item.file_name ?? item.dtu ?? `#${item.id}`,
      sizeBytes: item.file_size_bytes,
      // an expected delivery never arrived: its row stamp is when it was due, not a time it was received
      receivedAt: missing ? null : item.created_at,
      expectedAt: missing ? item.created_at : null,
      processedAt: item.processing_completed_at,
      readingDate: item.reading_date,
      community: item.community,
      property: item.property,
      dtu: item.dtu,
      status,
      recordsReceived: item.received_meter_count,
      valid: item.valid_reading_count,
      anomaly: item.anomaly_count,
      duplicate: null,
      conflict: null,
      rejected: null,
      errorMessage: item.error_message,
      processingDurationMs: item.processing_duration_ms,
      details: { transport: 'sftp', ...(item.moved_to_folder ? { movedTo: item.moved_to_folder } : {}) },
      sftpFileId: item.id,
      batchId: null,
      purged: null,
    };
  }

  private fromBatch(p: ReadingRawPayload): FileRecordView {
    return {
      key: `batch:${p.id}`,
      kind: 'received',
      source: { id: p.source.id, code: p.source.code, name: p.source.name, adapterKey: p.source.adapterKey },
      fileName: p.fileName,
      reference: p.fileName ?? p.batchKey,
      sizeBytes: Number(p.sizeBytes),
      receivedAt: p.receivedAt ? new Date(p.receivedAt).toISOString() : null,
      expectedAt: null,
      processedAt: p.processedAt ? new Date(p.processedAt).toISOString() : null,
      readingDate: null,
      community: null,
      property: null,
      dtu: null,
      status: p.status as FileRecordStatus,
      recordsReceived: p.rowsReceived,
      valid: p.readingsInserted,
      anomaly: p.readingsAnomaly,
      duplicate: p.readingsDuplicate,
      conflict: p.readingsConflict,
      rejected: p.rowsRejected,
      errorMessage: p.errorMessage,
      processingDurationMs: p.processedAt && p.receivedAt ? Math.max(0, new Date(p.processedAt).getTime() - new Date(p.receivedAt).getTime()) : null,
      details: businessSourceRefs(p.sourceRefs),
      sftpFileId: null,
      batchId: p.id,
      purged: p.purgedAt !== null && p.purgedAt !== undefined,
    };
  }

  // ── the list ────────────────────────────────────────────────────────────────────────────────────

  async list(query: FilesQueryDto): Promise<FilesPageView> {
    const offset = (query.page - 1) * query.limit;
    const window = offset + query.limit;
    if (window > MAX_WINDOW) throw new BadRequestException('That page is too far down the list — narrow it with a date or a filter.');

    const legacy = await this.legacySource();
    const [logs, batches] = await Promise.all([
      this.includeLog(query, legacy) ? this.logs(query, query.status, window) : EMPTY_LOGS,
      this.includeBatches(query) ? this.batches(query, query.status, window) : EMPTY_BATCHES,
    ]);

    // two lists, each already newest-first: merge them until the page is covered
    const a = logs.items.map((item) => this.fromLog(item, legacy));
    const b = batches.rows.map((row) => this.fromBatch(row));
    const merged: FileRecordView[] = [];
    let i = 0;
    let j = 0;
    while (merged.length < window && (i < a.length || j < b.length)) {
      if (i < a.length && (j >= b.length || timeOf(a[i]) >= timeOf(b[j]))) merged.push(a[i++]);
      else merged.push(b[j++]);
    }
    return { items: merged.slice(offset, window), total: logs.total + batches.total, page: query.page, limit: query.limit };
  }
}
