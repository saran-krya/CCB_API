import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { AUDIT_MODULE, READING_SOURCE_AUDIT_ACTION } from '../../audit/audit.constants';
import { AuditService } from '../../audit/audit.service';
import { isValidIsoDate } from '../../common/utils/business-date.util';
import { ReadingRawPayload } from '../reading-ingestion/entities/reading-raw-payload.entity';
import { ReadingSource } from '../reading-ingestion/entities/reading-source.entity';
import { BatchStatus } from '../reading-ingestion/reading-source.constants';
import { RawBatch, RawPayloadService } from '../reading-ingestion/raw-payload.service';
import { OrphanQueryDto, REPROCESS_MAX_LIMIT, REPROCESS_REASON_MIN_LENGTH, ReprocessReadingsDto, ReprocessScope } from './dto/reading-recovery.dto';
import { BatchResult, ReadingSourcePipelineService } from './reading-source-pipeline.service';
import { ReadingReevaluationService, ReevaluateOutcome } from './reading-reevaluation.service';
import { likeContainsPattern } from '../../common/utils/search-text.util';

export interface RecoverySummary {
  examined: number;
  relinked: number;
  reevaluated: number;
  duplicatesSetAside: number;
  conflictsQuarantined: number;
  skipped: number;
  unchanged: number;
}

export interface ReprocessResult {
  dryRun: boolean;
  scope: ReprocessScope;
  /** How many readings the criteria selected (at most the limit). */
  selected: number;
  /** More readings matched than the limit allows: run it again for the rest. */
  truncated: boolean;
  summary: RecoverySummary;
  /** The first outcomes (at most 200), each with what it was and what it became. */
  outcomes: ReevaluateOutcome[];
}

const OUTCOME_SAMPLE = 200;
const DEFAULT_LIMIT = 1000;

export const summarise = (outcomes: readonly ReevaluateOutcome[]): RecoverySummary => ({
  examined: outcomes.length,
  relinked: outcomes.filter((o) => o.action === 'relinked').length,
  reevaluated: outcomes.filter((o) => o.action === 'reevaluated').length,
  duplicatesSetAside: outcomes.filter((o) => o.action === 'duplicate_set_aside').length,
  conflictsQuarantined: outcomes.filter((o) => o.action === 'conflict_quarantined').length,
  skipped: outcomes.filter((o) => o.action === 'skipped').length,
  unchanged: outcomes.filter((o) => o.action === 'unchanged').length,
});

/**
 * Recovery of stored readings that could not be linked, and of batches that could not be processed — on request, by a person who may.
 *
 * REPROCESSING selects readings (one, a list, or by criteria: source, meter identifier, date range, kind) and hands them to ReadingReevaluationService, which re-evaluates them against
 * the identifier mappings (with their validity dates) and the assignment history AS THEY ARE NOW. `dryRun` runs the very same work and rolls it back, so the preview can never differ
 * from the real run. Only pending readings are touched, no second reading is ever created (a duplicate is set aside, a different value is quarantined as a conflict), the raw payload
 * is never touched and every change is audited with the reading's state before and after.
 *
 * RETRYING A FAILED BATCH re-runs its stored raw bytes through the same pipeline (idempotent: what was stored is a duplicate, what failed is stored now).
 */
@Injectable()
export class ReadingRecoveryService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly reevaluation: ReadingReevaluationService,
    private readonly pipeline: ReadingSourcePipelineService,
    private readonly rawPayloads: RawPayloadService,
    private readonly audit: AuditService,
    @InjectRepository(ReadingSource) private readonly sources: Repository<ReadingSource>,
    @InjectRepository(ReadingRawPayload) private readonly payloads: Repository<ReadingRawPayload>,
  ) {}

  // ───────────────────────────────────────── reprocessing ─────────────────────────────────────────

  async reprocess(dto: ReprocessReadingsDto, actorId?: number): Promise<ReprocessResult> {
    const dryRun = dto.dryRun === true;
    const reason = (dto.reason ?? '').trim();
    if (!dryRun && reason.length < REPROCESS_REASON_MIN_LENGTH) {
      throw new BadRequestException(`Give a reason of at least ${REPROCESS_REASON_MIN_LENGTH} characters (the mapping or assignment that was corrected): it is kept in the audit trail of every reading this changes.`);
    }
    for (const [name, value] of [['from', dto.from], ['to', dto.to]] as const) {
      if (value && !isValidIsoDate(value)) throw new BadRequestException(`${name} must be a real date written YYYY-MM-DD`);
    }
    if (dto.from && dto.to && dto.from > dto.to) throw new BadRequestException('from cannot be after to');

    const scope: ReprocessScope = dto.scope ?? 'orphans';
    const limit = Math.min(dto.limit ?? DEFAULT_LIMIT, REPROCESS_MAX_LIMIT);
    const { ids, truncated } = await this.select(dto, scope, limit);
    const outcomes = ids.length > 0 ? await this.reevaluation.reevaluate(ids, { reason: reason || 'preview', actorId, relink: true, dryRun }) : [];
    return { dryRun, scope, selected: ids.length, truncated, summary: summarise(outcomes), outcomes: outcomes.slice(0, OUTCOME_SAMPLE) };
  }

  /** The ids the criteria select: pending readings only, oldest first, at most `limit` (one more is read to know whether there were more). */
  private async select(dto: ReprocessReadingsDto, scope: ReprocessScope, limit: number): Promise<{ ids: number[]; truncated: boolean }> {
    const where: string[] = ["r.deleted_at IS NULL", "r.approval_status = 'pending'"];
    const params: unknown[] = [];
    if (dto.readingIds && dto.readingIds.length > 0) {
      where.push(`r.id IN (${dto.readingIds.map(() => '?').join(',')})`);
      params.push(...dto.readingIds);
    } else {
      if (scope === 'orphans') where.push('r.sub_meter_id IS NULL');
      else if (scope === 'unlinked_unit') where.push('r.sub_meter_id IS NOT NULL AND r.unit_id IS NULL');
      else if (scope === 'unlinked') where.push('(r.sub_meter_id IS NULL OR r.unit_id IS NULL)');
      else where.push('r.anomaly_code IS NOT NULL');
    }
    if (dto.sourceId) { where.push('r.source_id = ?'); params.push(dto.sourceId); }
    if (dto.subMeterId) { where.push('r.sub_meter_id = ?'); params.push(dto.subMeterId); }
    if (dto.meterId) { where.push('r.meter_id = ?'); params.push(dto.meterId.trim()); }
    if (dto.from) { where.push('r.reading_date >= ?'); params.push(dto.from); }
    if (dto.to) { where.push('r.reading_date <= ?'); params.push(dto.to); }
    const rows: Array<{ id: number }> = await this.dataSource.query(`SELECT r.id AS id FROM meter_readings r WHERE ${where.join(' AND ')} ORDER BY r.reading_date, r.id LIMIT ${limit + 1}`, params);
    return { ids: rows.slice(0, limit).map((r) => Number(r.id)), truncated: rows.length > limit };
  }

  // ───────────────────────────────────────── the list of unlinked readings ─────────────────────────────────────────

  /** The unlinked readings (pending, no meter or no unit on the day) with why, for the Meter Reading Operations screen. */
  async listOrphans(query: OrphanQueryDto) {
    const where: string[] = ["r.deleted_at IS NULL", "r.approval_status = 'pending'", '(r.sub_meter_id IS NULL OR r.unit_id IS NULL)'];
    const params: unknown[] = [];
    const reasonSql = "CASE WHEN r.sub_meter_id IS NULL AND r.anomaly_code = 'VAL-016' THEN 'outside_scope' WHEN r.sub_meter_id IS NULL THEN 'unknown_meter' WHEN r.anomaly_code = 'VAL-012' THEN 'replaced_device' ELSE 'no_unit_on_date' END";
    if (query.reason) { where.push(`${reasonSql} = ?`); params.push(query.reason); }
    if (query.sourceId) { where.push('r.source_id = ?'); params.push(query.sourceId); }
    if (query.from) { where.push('r.reading_date >= ?'); params.push(query.from); }
    if (query.to) { where.push('r.reading_date <= ?'); params.push(query.to); }
    if (query.search) { where.push('(r.meter_id LIKE ? OR sm.sub_meter_code LIKE ?)'); params.push(likeContainsPattern(query.search), likeContainsPattern(query.search)); }
    const base = `FROM meter_readings r LEFT JOIN reading_sources s ON s.id = r.source_id LEFT JOIN sub_meters sm ON sm.id = r.sub_meter_id WHERE ${where.join(' AND ')}`;
    const [{ n }] = await this.dataSource.query(`SELECT COUNT(*) AS n ${base}`, params);
    const page = Math.max(1, query.page);
    const rows: Array<Record<string, unknown>> = await this.dataSource.query(
      `SELECT r.id, r.meter_id AS meterId, DATE_FORMAT(r.reading_date, '%Y-%m-%d') AS readingDate, r.reading_value AS readingValue, r.unit,
              r.anomaly_code AS anomalyCode, r.anomaly_message AS anomalyMessage, r.risk_level AS riskLevel, r.source_id AS sourceId, s.name AS sourceName,
              r.sub_meter_id AS subMeterId, sm.sub_meter_code AS subMeterCode, r.created_at AS createdAt, ${reasonSql} AS reason
         ${base} ORDER BY r.reading_date DESC, r.id DESC LIMIT ? OFFSET ?`,
      [...params, query.limit, (page - 1) * query.limit],
    );
    return {
      items: rows.map((r) => ({ ...r, id: Number(r.id), sourceId: r.sourceId === null ? null : Number(r.sourceId), subMeterId: r.subMeterId === null ? null : Number(r.subMeterId) })),
      total: Number(n),
      page,
      limit: query.limit,
    };
  }

  /** How many unlinked readings wait, by why and by source (the badge and the dashboard). */
  async orphanSummary() {
    const reasonSql = "CASE WHEN r.sub_meter_id IS NULL AND r.anomaly_code = 'VAL-016' THEN 'outside_scope' WHEN r.sub_meter_id IS NULL THEN 'unknown_meter' WHEN r.anomaly_code = 'VAL-012' THEN 'replaced_device' ELSE 'no_unit_on_date' END";
    const byReason: Array<{ reason: string; n: number }> = await this.dataSource.query(
      `SELECT ${reasonSql} AS reason, COUNT(*) AS n FROM meter_readings r WHERE r.deleted_at IS NULL AND r.approval_status = 'pending' AND (r.sub_meter_id IS NULL OR r.unit_id IS NULL) GROUP BY reason`,
    );
    const bySource: Array<{ sourceId: number | null; sourceName: string | null; n: number }> = await this.dataSource.query(
      `SELECT r.source_id AS sourceId, s.name AS sourceName, COUNT(*) AS n FROM meter_readings r LEFT JOIN reading_sources s ON s.id = r.source_id
        WHERE r.deleted_at IS NULL AND r.approval_status = 'pending' AND (r.sub_meter_id IS NULL OR r.unit_id IS NULL) GROUP BY r.source_id, s.name ORDER BY n DESC LIMIT 20`,
    );
    const total = byReason.reduce((sum, r) => sum + Number(r.n), 0);
    return {
      total,
      byReason: Object.fromEntries(byReason.map((r) => [r.reason, Number(r.n)])),
      bySource: bySource.map((s) => ({ sourceId: s.sourceId === null ? null : Number(s.sourceId), sourceName: s.sourceName, count: Number(s.n) })),
    };
  }

  // ───────────────────────────────────────── a failed batch, again ─────────────────────────────────────────

  /**
   * Runs a FAILED batch again from its stored raw bytes — through the same pipeline a delivery goes through, so what was stored is recognised as a duplicate and what failed is stored now. The
   * reason it failed has to be fixed first (a missing unit factor, a mapping): until then it fails again, and says so.
   */
  async retryBatch(payloadId: number, reason: string, actorId?: number): Promise<BatchResult> {
    const text = (reason ?? '').trim();
    if (text.length < 5) throw new BadRequestException('Give a reason of at least 5 characters for running the batch again.');
    const payload = await this.payloads.findOne({ where: { id: payloadId }, relations: { source: true } });
    if (!payload) throw new NotFoundException('Batch not found');
    if (payload.status !== BatchStatus.FAILED) throw new ConflictException(`Only a failed batch can be run again; this one is ${payload.status}.`);
    if (!payload.storageRef || payload.purgedAt) throw new ConflictException('The raw payload of this batch has been purged by the retention policy: it can only be delivered again by the source.');
    const source = await this.sources.findOne({ where: { id: payload.source.id } });
    if (!source) throw new NotFoundException('The source of this batch no longer exists');

    const chunks: Buffer[] = [];
    for await (const chunk of this.rawPayloads.openStream(payload)) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
    const batch: RawBatch = {
      batchKey: payload.batchKey,
      content: Buffer.concat(chunks),
      contentType: payload.contentType ?? 'application/octet-stream',
      fileName: payload.fileName,
      receivedAt: payload.receivedAt,
      sourceRefs: (payload.sourceRefs as Record<string, string> | null) ?? undefined,
    };
    const result = await this.pipeline.processBatch(source, null, batch);
    await this.audit.record({
      moduleName: AUDIT_MODULE.READING_SOURCE,
      entityId: source.id,
      action: READING_SOURCE_AUDIT_ACTION.BATCH_RETRY,
      oldValue: { batchId: payloadId, status: payload.status },
      newValue: { batchId: payloadId, outcome: result.kind, readingsInserted: result.readingsInserted, rowsRejected: result.rowsRejected, message: result.message ?? null, reason: text },
      performedBy: actorId,
    });
    return result;
  }
}
