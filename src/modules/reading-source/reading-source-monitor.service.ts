import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AUDIT_MODULE, READING_SOURCE_AUDIT_ACTION } from '../../audit/audit.constants';
import { ReadingConflict } from '../reading-ingestion/entities/reading-conflict.entity';
import { ReadingRawPayload } from '../reading-ingestion/entities/reading-raw-payload.entity';
import { ReadingSource } from '../reading-ingestion/entities/reading-source.entity';
import { ReadingSourceRun } from '../reading-ingestion/entities/reading-source-run.entity';
import { instantToZonedDate } from '../reading-ingestion/mapping/date-parser';
import { RawPayloadService } from '../reading-ingestion/raw-payload.service';
import { BatchStatus, ConflictStatus, ExpectationConfig } from '../reading-ingestion/reading-source.constants';
import { SftpIngestionLog } from '../sftp/entities/sftp-ingestion-log.entity';
import { SftpIngestionStatus } from '../sftp/entities/sftp-ingestion-status.enum';
import { SubMeter } from '../meter/entities/sub-meter.entity';
import { MasterMeter } from '../meter/entities/master-meter.entity';
import { MeterReading } from '../sftp/entities/meter-reading.entity';
import { ListQueryDto } from './dto/reading-source.dto';
import { businessSourceRefs } from './reading-source-refs';
import { BUSINESS_ACCESS, SourceAccess, visibleError } from './reading-source-connection';
import { ReadingSourceService, ReadingSourceView } from './reading-source.service';
import { applySearch } from '../../common/utils/search-text.util';

export interface BatchView {
  id: number;
  /** `adapterKey` = the source's type (GET /reading-sources/adapters), so a list can be filtered and labelled by type without one request per source. */
  source: { id: number; code: string; name: string; adapterKey: string };
  batchKey: string;
  fileName: string | null;
  contentType: string | null;
  sizeBytes: number;
  status: BatchStatus;
  receivedAt: Date;
  processedAt: Date | null;
  errorMessage: string | null;
  retryCount: number;
  rowsReceived: number;
  readingsInserted: number;
  readingsDuplicate: number;
  readingsConflict: number;
  readingsAnomaly: number;
  rowsRejected: number;
  rejected: Array<{ rowRef: string; reason: string }> | null;
  /** The raw bytes are still on file (not purged by a retention policy). */
  rawAvailable: boolean;
  retentionUntil: Date | null;
  runId: number | null;
  /** Where the batch came from, only the entries that apply to its transport (see BUSINESS_SOURCE_REFS); null when it has none. A REST or MQTT batch has no file path, and none is invented. */
  details: Record<string, string> | null;
}

export interface ExpectedDeliveries {
  type: ExpectationConfig['type'];
  date: string;
  /** `due`: the cut-off has passed (or none is set), so a missing delivery is missing. `pending`: it is before the cut-off. */
  state: 'due' | 'pending';
  expected: number;
  received: number;
  missing: Array<Record<string, string | number | null>>;
  missingTruncated: boolean;
}

const MISSING_LIST_LIMIT = 200;
const DAY_MS = 86_400_000;

@Injectable()
export class ReadingSourceMonitorService {
  constructor(
    @InjectRepository(ReadingSource) private readonly sources: Repository<ReadingSource>,
    @InjectRepository(ReadingSourceRun) private readonly runs: Repository<ReadingSourceRun>,
    @InjectRepository(ReadingRawPayload) private readonly payloads: Repository<ReadingRawPayload>,
    @InjectRepository(ReadingConflict) private readonly conflicts: Repository<ReadingConflict>,
    @InjectRepository(SubMeter) private readonly subMeters: Repository<SubMeter>,
    @InjectRepository(MasterMeter) private readonly masterMeters: Repository<MasterMeter>,
    @InjectRepository(MeterReading) private readonly readings: Repository<MeterReading>,
    @InjectRepository(SftpIngestionLog) private readonly ingestionLogs: Repository<SftpIngestionLog>,
    private readonly rawPayloads: RawPayloadService,
    private readonly sourceService: ReadingSourceService,
    private readonly audit: AuditService,
  ) {}

  // ── runs ────────────────────────────────────────────────────────────────────────────────────────────────────────
  /** The runs of one source. A caller without the connection permission gets the failure's category (`errorKind`) but not its technical text (a connection error names hosts, ports and accounts). */
  async listRuns(sourceId: number, query: ListQueryDto, access: SourceAccess = BUSINESS_ACCESS) {
    await this.sourceService.getEntity(sourceId);
    const qb = this.runs.createQueryBuilder('r').where('r.source_id = :sourceId', { sourceId });
    if (query.status) qb.andWhere('r.status = :status', { status: query.status });
    const [rows, total] = await qb.orderBy('r.startedAt', 'DESC').addOrderBy('r.id', 'DESC').skip((query.page - 1) * query.limit).take(query.limit).getManyAndCount();
    return {
      items: rows.map((r) => ({ id: r.id, trigger: r.trigger, status: r.status, startedAt: r.startedAt, finishedAt: r.finishedAt, durationMs: r.finishedAt ? r.finishedAt.getTime() - r.startedAt.getTime() : null, attempts: r.attempts, batchesReceived: r.batchesReceived, batchesDuplicate: r.batchesDuplicate, batchesFailed: r.batchesFailed, readingsReceived: r.readingsReceived, readingsInserted: r.readingsInserted, readingsDuplicate: r.readingsDuplicate, readingsConflict: r.readingsConflict, readingsAnomaly: r.readingsAnomaly, rowsRejected: r.rowsRejected, errorKind: r.errorKind, errorSummary: visibleError(r.errorSummary, access), triggeredBy: r.triggeredBy })),
      total,
      page: query.page,
      limit: query.limit,
    };
  }

  // ── batches (every source; the business "Meter Reading Operations" view uses the same list) ─────────────────────
  private batchView(p: ReadingRawPayload): BatchView {
    return {
      id: p.id,
      source: { id: p.source.id, code: p.source.code, name: p.source.name, adapterKey: p.source.adapterKey },
      batchKey: p.batchKey,
      fileName: p.fileName,
      contentType: p.contentType,
      sizeBytes: Number(p.sizeBytes),
      status: p.status,
      receivedAt: p.receivedAt,
      processedAt: p.processedAt,
      errorMessage: p.errorMessage,
      retryCount: p.retryCount,
      rowsReceived: p.rowsReceived,
      readingsInserted: p.readingsInserted,
      readingsDuplicate: p.readingsDuplicate,
      readingsConflict: p.readingsConflict,
      readingsAnomaly: p.readingsAnomaly,
      rowsRejected: p.rowsRejected,
      rejected: p.rejected,
      rawAvailable: !!p.storageRef && !p.purgedAt,
      retentionUntil: p.retentionUntil,
      runId: p.run?.id ?? null,
      details: businessSourceRefs(p.sourceRefs),
    };
  }

  async listBatches(sourceId: number | null, query: ListQueryDto) {
    if (sourceId) await this.sourceService.getEntity(sourceId);
    const qb = this.payloads.createQueryBuilder('p').innerJoinAndSelect('p.source', 's').leftJoinAndSelect('p.run', 'r');
    const scope = sourceId ?? query.sourceId;
    if (scope) qb.andWhere('s.id = :scope', { scope });
    // by source TYPE (the adapter key): a Files list across every source can be narrowed to, say, the file transfers or the pushed deliveries
    if (query.sourceType) qb.andWhere('s.adapterKey = :sourceType', { sourceType: query.sourceType });
    if (query.status) qb.andWhere('p.status = :status', { status: query.status });
    applySearch(qb, ['p.batch_key', 'p.file_name'], query.search);
    const [rows, total] = await qb.orderBy('p.receivedAt', 'DESC').addOrderBy('p.id', 'DESC').skip((query.page - 1) * query.limit).take(query.limit).getManyAndCount();
    return { items: rows.map((p) => this.batchView(p)), total, page: query.page, limit: query.limit };
  }

  async getBatch(id: number): Promise<BatchView> {
    const payload = await this.payloads.findOne({ where: { id }, relations: { source: true, run: true } });
    if (!payload) throw new NotFoundException('Batch not found.');
    return this.batchView(payload);
  }

  /** Opens the raw bytes of a batch for download (RAW_VIEW) and audits who took them. */
  async openRaw(id: number, userId?: number): Promise<{ payload: ReadingRawPayload; stream: NodeJS.ReadableStream }> {
    const payload = await this.payloads.findOne({ where: { id }, relations: { source: true } });
    if (!payload) throw new NotFoundException('Batch not found.');
    if (!payload.storageRef || payload.purgedAt) throw new NotFoundException('The raw payload of this batch has been purged by the retention policy.');
    const stream = this.rawPayloads.openStream(payload);
    await this.audit.record({ moduleName: AUDIT_MODULE.READING_SOURCE, entityId: payload.source.id, action: READING_SOURCE_AUDIT_ACTION.RAW_DOWNLOAD, oldValue: null, newValue: { batchId: payload.id, batchKey: payload.batchKey, sizeBytes: Number(payload.sizeBytes) }, performedBy: userId ?? null });
    return { payload, stream };
  }

  /** Decision D4: deletes the files of expired payloads — only for sources that HAVE a retention policy. Run by an administrator, never automatically. */
  async purgeExpired(sourceId: number, userId?: number): Promise<{ purged: number; failed: number; retentionDays: number | null }> {
    const source = await this.sourceService.getEntity(sourceId);
    if (!source.retentionDays) throw new BadRequestException('This source has no retention policy: raw payloads are kept until one is set.');
    const result = await this.rawPayloads.purgeExpired(new Date(), sourceId);
    await this.audit.record({ moduleName: AUDIT_MODULE.READING_SOURCE, entityId: sourceId, action: READING_SOURCE_AUDIT_ACTION.PURGE_RAW, oldValue: null, newValue: { ...result, retentionDays: source.retentionDays }, performedBy: userId ?? null });
    return { ...result, retentionDays: source.retentionDays };
  }

  // ── health overview ─────────────────────────────────────────────────────────────────────────────────────────────
  /** Every source with how it is doing. A caller without the connection permission (the default) gets the business settings only: the connection's values are left out of each view. */
  async overview(access: SourceAccess = BUSINESS_ACCESS): Promise<Array<ReadingSourceView & { lastRun: Record<string, unknown> | null; last24h: { batches: number; failed: number; readingsInserted: number }; openConflicts: number }>> {
    const views = await this.sourceService.list(access);
    const since = new Date(Date.now() - DAY_MS);
    const stats = await this.payloads
      .createQueryBuilder('p')
      .select('p.source_id', 'sourceId')
      .addSelect('COUNT(*)', 'batches')
      .addSelect("SUM(CASE WHEN p.status = 'failed' THEN 1 ELSE 0 END)", 'failed')
      .addSelect('COALESCE(SUM(p.readings_inserted), 0)', 'inserted')
      .where('p.received_at >= :since', { since })
      .groupBy('p.source_id')
      .getRawMany<{ sourceId: number; batches: string; failed: string; inserted: string }>();
    const open = await this.conflicts.createQueryBuilder('c').select('c.source_id', 'sourceId').addSelect('COUNT(*)', 'n').where('c.status = :s', { s: ConflictStatus.OPEN }).groupBy('c.source_id').getRawMany<{ sourceId: number | null; n: string }>();
    const lastRuns = await this.runs.createQueryBuilder('r').innerJoinAndSelect('r.source', 's').where('r.id IN (SELECT MAX(id) FROM reading_source_runs GROUP BY source_id)').getMany();
    const lastRunBySource = new Map(lastRuns.map((r) => [r.source.id, r]));
    return views.map((v) => {
      const s = stats.find((x) => Number(x.sourceId) === v.id);
      const run = lastRunBySource.get(v.id);
      return {
        ...v,
        lastRun: run ? { id: run.id, status: run.status, startedAt: run.startedAt, finishedAt: run.finishedAt, batchesReceived: run.batchesReceived, readingsInserted: run.readingsInserted, errorSummary: visibleError(run.errorSummary, access) } : null,
        last24h: { batches: Number(s?.batches ?? 0), failed: Number(s?.failed ?? 0), readingsInserted: Number(s?.inserted ?? 0) },
        openConflicts: Number(open.find((x) => Number(x.sourceId) === v.id)?.n ?? 0),
      };
    });
  }

  // ── expected deliveries / missing meters ────────────────────────────────────────────────────────────────────────
  async expected(sourceId: number, date?: string): Promise<ExpectedDeliveries> {
    const source = await this.sourceService.getEntity(sourceId);
    const now = new Date();
    const day = date ?? instantToZonedDate(now, source.timezone);
    const e = source.expectation ?? { type: 'none' as const };
    const cutoff = e.cutoffTime ? e.cutoffTime.split(':').map(Number) : null;
    let state: ExpectedDeliveries['state'] = 'due';
    if (cutoff && day === instantToZonedDate(now, source.timezone)) {
      const local = new Intl.DateTimeFormat('en-GB', { timeZone: source.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now).split(':').map(Number);
      if (local[0] * 60 + local[1] < cutoff[0] * 60 + cutoff[1]) state = 'pending';
    }
    if (e.type === 'none') return { type: 'none', date: day, state, expected: 0, received: 0, missing: [], missingTruncated: false };

    if (e.type === 'file_per_dtu') {
      // the legacy rule: every registered DTU should have delivered a file; the nightly job records the ones that did not as `missing` rows
      const expected = await this.masterMeters.createQueryBuilder('m').where('m.dtu_id IS NOT NULL').getCount();
      const missingRows = await this.ingestionLogs
        .createQueryBuilder('l')
        .leftJoin('l.property', 'p')
        .leftJoin('l.community', 'c')
        .select('l.dtu', 'dtu')
        .addSelect('p.name', 'property')
        .addSelect('c.name', 'community')
        .where('l.file_status = :s AND l.reading_date = :d', { s: SftpIngestionStatus.MISSING, d: day })
        .groupBy('l.dtu')
        .addGroupBy('p.name')
        .addGroupBy('c.name')
        .getRawMany<{ dtu: string; property: string | null; community: string | null }>();
      return { type: 'file_per_dtu', date: day, state, expected, received: Math.max(0, expected - missingRows.length), missing: missingRows.slice(0, MISSING_LIST_LIMIT), missingTruncated: missingRows.length > MISSING_LIST_LIMIT };
    }

    // all_mapped_meters: every active meter that measured a unit on that day should have reported
    const qb = this.subMeters
      .createQueryBuilder('sm')
      .innerJoin('meter_assignments', 'a', 'a.sub_meter_id = sm.id AND a.deleted_at IS NULL AND a.effective_from <= :day AND (a.effective_to IS NULL OR a.effective_to > :day)', { day })
      .innerJoin('units', 'u', 'u.id = a.unit_id')
      .innerJoin('properties', 'p', 'p.id = u.property_id')
      .where("sm.status = 'active'")
      .select('sm.id', 'id')
      .addSelect('sm.sub_meter_code', 'meterCode')
      .addSelect('u.unit_number', 'unit')
      .addSelect('p.name', 'property');
    if (e.propertyIds?.length) qb.andWhere('p.id IN (:...propertyIds)', { propertyIds: e.propertyIds });
    if (e.communityIds?.length) qb.andWhere('p.community_id IN (:...communityIds)', { communityIds: e.communityIds });
    const expected = await qb.getRawMany<{ id: number; meterCode: string; unit: string; property: string }>();
    const reportedQb = this.readings.createQueryBuilder('r').select('DISTINCT r.sub_meter_id', 'id').where('r.reading_date = :day', { day });
    if (source.isLegacy) reportedQb.andWhere('(r.source_id = :sid OR (r.source_id IS NULL AND r.source_file_id IS NOT NULL))', { sid: source.id });
    else reportedQb.andWhere('r.source_id = :sid', { sid: source.id });
    const reported = new Set((await reportedQb.getRawMany<{ id: number }>()).map((r) => Number(r.id)));
    const missing = expected.filter((m) => !reported.has(Number(m.id)));
    return { type: 'all_mapped_meters', date: day, state, expected: expected.length, received: expected.length - missing.length, missing: missing.slice(0, MISSING_LIST_LIMIT).map((m) => ({ meterCode: m.meterCode, unit: m.unit, property: m.property })), missingTruncated: missing.length > MISSING_LIST_LIMIT };
  }
}
