import { Injectable } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { IntegrationSource } from '../integration/entities/integration-source.entity';
import { ReadingSource } from '../reading-ingestion/entities/reading-source.entity';
import { SourceHealth } from '../reading-ingestion/reading-source.constants';
import { evaluateHealth } from '../reading-ingestion/source-health';
import { BatchQueryDto } from './dto/integration-monitoring.dto';
import { IntegrationAlertOrigin } from './entities/integration-alert.entity';
import { IntegrationAlertService } from './integration-alert.service';
import { IntegrationExceptionService } from './integration-exception.service';
import { likeContainsPattern } from '../../common/utils/search-text.util';

const DAY_MS = 24 * 60 * 60 * 1000;
const num = (value: unknown): number => Number(value ?? 0);

export interface BatchTotals {
  batches: number;
  failed: number;
  partial: number;
  readingsInserted: number;
  readingsDuplicate: number;
  readingsConflict: number;
  readingsAnomaly: number;
  rowsRejected: number;
}

const emptyTotals = (): BatchTotals => ({ batches: 0, failed: 0, partial: 0, readingsInserted: 0, readingsDuplicate: 0, readingsConflict: 0, readingsAnomaly: 0, rowsRejected: 0 });

/**
 * What the Integration Monitoring page shows in one call: the health of every reading source and every provider synchronization, what the last day and week brought in, the batches that failed, the live
 * alerts and the exception queue's numbers. Health is evaluated NOW from what is recorded on each source (a source that went quiet shows as stale even if nothing has touched it since).
 *
 * Read-only: it changes nothing, and no credential, URL with a secret or payload ever leaves it.
 */
@Injectable()
export class IntegrationMonitoringService {
  constructor(
    @InjectRepository(ReadingSource) private readonly readingSources: Repository<ReadingSource>,
    @InjectRepository(IntegrationSource) private readonly integrationSources: Repository<IntegrationSource>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly alerts: IntegrationAlertService,
    private readonly exceptions: IntegrationExceptionService,
  ) {}

  async overview() {
    const now = new Date();
    const dayAgo = new Date(now.getTime() - DAY_MS);
    const weekAgo = new Date(now.getTime() - 7 * DAY_MS);

    const [readingSources, integrationSources, perSource24h, totals24h, totals7d, failedBySource, conflictsBySource, gapsBySource, recentFailed, orphans, pendingReplacements, alertSummary, activeAlerts, exceptionSummary] = await Promise.all([
      this.readingSources.find({ order: { name: 'ASC' } }),
      this.integrationSources.find({ order: { name: 'ASC' } }),
      this.batchTotals('GROUP BY source_id', dayAgo),
      this.batchTotals('', dayAgo),
      this.batchTotals('', weekAgo),
      this.countBySource(`SELECT source_id AS sourceId, COUNT(*) AS n FROM reading_raw_payloads WHERE status = 'failed' AND purged_at IS NULL GROUP BY source_id`),
      this.countBySource(`SELECT source_id AS sourceId, COUNT(*) AS n FROM reading_conflicts WHERE status = 'open' GROUP BY source_id`),
      this.countBySource(`SELECT source_id AS sourceId, COUNT(*) AS n FROM reading_gaps WHERE status = 'open' GROUP BY source_id`),
      this.recentFailedBatches(),
      this.scalar(`SELECT COUNT(*) AS n FROM meter_readings WHERE deleted_at IS NULL AND approval_status = 'pending' AND (sub_meter_id IS NULL OR unit_id IS NULL)`),
      this.scalar(`SELECT COUNT(*) AS n FROM meter_replacement_mappings WHERE status = 'pending'`),
      this.alerts.summary(),
      this.alerts.list({ status: 'active', page: 1, limit: 100 }),
      this.exceptions.summary(),
    ]);

    const alertsBySource = new Map<string, number>();
    for (const alert of activeAlerts.items) {
      const key = `${alert.origin}:${alert.sourceId ?? 0}`;
      alertsBySource.set(key, (alertsBySource.get(key) ?? 0) + 1);
    }

    const readingHealth: Record<string, number> = {};
    const reading = readingSources.map((source) => {
      const health = evaluateHealth(source, now);
      readingHealth[health] = (readingHealth[health] ?? 0) + 1;
      const batches = perSource24h.get(source.id) ?? emptyTotals();
      return {
        id: source.id,
        code: source.code,
        name: source.name,
        adapterKey: source.adapterKey,
        isLegacy: source.isLegacy,
        enabled: source.enabled,
        paused: source.paused,
        pausedReason: source.pausedReason,
        scheduleType: source.scheduleType,
        scheduleValue: source.scheduleValue,
        health,
        lastAttemptAt: source.lastAttemptAt,
        lastSuccessAt: source.lastSuccessAt,
        lastFailureAt: source.lastFailureAt,
        lastMessageAt: source.lastMessageAt,
        lastError: source.lastError,
        consecutiveFailures: source.consecutiveFailures,
        breakerThreshold: source.breakerThreshold,
        nextRunAt: source.nextRunAt,
        last24h: batches,
        failedBatches: failedBySource.get(source.id) ?? 0,
        openConflicts: conflictsBySource.get(source.id) ?? 0,
        openMissingReadings: gapsBySource.get(source.id) ?? 0,
        activeAlerts: alertsBySource.get(`${IntegrationAlertOrigin.READING_SOURCE}:${source.id}`) ?? 0,
      };
    });

    const syncHealth: Record<string, number> = {};
    const integration = integrationSources.map((source) => {
      const health = !source.enabled ? SourceHealth.DISABLED : source.consecutiveFailures > 0 ? SourceHealth.DEGRADED : source.lastSyncedAt ? SourceHealth.HEALTHY : SourceHealth.IDLE;
      syncHealth[health] = (syncHealth[health] ?? 0) + 1;
      return {
        id: source.id,
        code: source.code,
        name: source.name,
        providerKey: source.providerKey,
        sourceType: source.sourceType,
        enabled: source.enabled,
        health,
        lastSyncedAt: source.lastSyncedAt,
        lastSyncStatus: source.lastSyncStatus,
        nextScheduledSyncAt: source.nextScheduledSyncAt,
        consecutiveFailures: source.consecutiveFailures,
        lastFailureAt: source.lastFailureAt,
        lastError: source.lastError,
        activeAlerts: alertsBySource.get(`${IntegrationAlertOrigin.INTEGRATION_SOURCE}:${source.id}`) ?? 0,
      };
    });

    return {
      generatedAt: now,
      readingSources: { total: reading.length, byHealth: readingHealth, items: reading },
      integrationSources: { total: integration.length, byHealth: syncHealth, items: integration },
      batches: { last24h: totals24h.get(0) ?? emptyTotals(), last7d: totals7d.get(0) ?? emptyTotals(), recentFailed },
      work: { unlinkedReadings: orphans, replacementsAwaitingMapping: pendingReplacements },
      alerts: { ...alertSummary, top: activeAlerts.items.slice(0, 10) },
      exceptions: exceptionSummary,
    };
  }

  /** Batches (raw deliveries) with what each one did — the filterable list under the dashboard. */
  async batches(query: BatchQueryDto) {
    const where: string[] = ['1 = 1'];
    const params: unknown[] = [];
    if (query.status) { where.push('p.status = ?'); params.push(query.status); }
    if (query.sourceId) { where.push('p.source_id = ?'); params.push(query.sourceId); }
    if (query.from) { where.push('p.received_at >= ?'); params.push(`${query.from} 00:00:00`); }
    if (query.to) { where.push('p.received_at < DATE_ADD(?, INTERVAL 1 DAY)'); params.push(query.to); }
    if (query.search) { where.push('(p.file_name LIKE ? OR p.batch_key LIKE ?)'); params.push(likeContainsPattern(query.search), likeContainsPattern(query.search)); }
    const base = `FROM reading_raw_payloads p LEFT JOIN reading_sources s ON s.id = p.source_id WHERE ${where.join(' AND ')}`;
    const [{ n }] = await this.dataSource.query(`SELECT COUNT(*) AS n ${base}`, params);
    const page = Math.max(1, query.page);
    const rows: Array<Record<string, unknown>> = await this.dataSource.query(
      `SELECT p.id, p.source_id AS sourceId, s.name AS sourceName, p.batch_key AS batchKey, p.file_name AS fileName, p.status, p.received_at AS receivedAt, p.processed_at AS processedAt,
              p.rows_received AS rowsReceived, p.readings_inserted AS readingsInserted, p.readings_duplicate AS readingsDuplicate, p.readings_conflict AS readingsConflict,
              p.readings_anomaly AS readingsAnomaly, p.rows_rejected AS rowsRejected, p.error_message AS errorMessage, p.retry_count AS retryCount, (p.purged_at IS NOT NULL) AS purged
         ${base} ORDER BY p.received_at DESC, p.id DESC LIMIT ? OFFSET ?`,
      [...params, query.limit, (page - 1) * query.limit],
    );
    return {
      items: rows.map((r) => ({ ...r, id: num(r.id), sourceId: r.sourceId === null ? null : num(r.sourceId), purged: num(r.purged) === 1 })),
      total: num(n),
      page,
      limit: query.limit,
    };
  }

  // ───────────────────────────────────────── queries ────────────────────────────────────────────

  /** Batch counts since `since` — per source (`GROUP BY source_id`, keyed by source id) or overall (keyed 0). */
  private async batchTotals(grouping: string, since: Date): Promise<Map<number, BatchTotals>> {
    const rows: Array<Record<string, unknown>> = await this.dataSource.query(
      `SELECT ${grouping ? 'source_id AS sourceId,' : '0 AS sourceId,'} COUNT(*) AS batches, SUM(status = 'failed') AS failed, SUM(status = 'partial') AS partial,
              COALESCE(SUM(readings_inserted), 0) AS readingsInserted, COALESCE(SUM(readings_duplicate), 0) AS readingsDuplicate, COALESCE(SUM(readings_conflict), 0) AS readingsConflict,
              COALESCE(SUM(readings_anomaly), 0) AS readingsAnomaly, COALESCE(SUM(rows_rejected), 0) AS rowsRejected
         FROM reading_raw_payloads WHERE received_at >= ? ${grouping}`,
      [since],
    );
    return new Map(
      rows.map((r) => [
        num(r.sourceId),
        {
          batches: num(r.batches),
          failed: num(r.failed),
          partial: num(r.partial),
          readingsInserted: num(r.readingsInserted),
          readingsDuplicate: num(r.readingsDuplicate),
          readingsConflict: num(r.readingsConflict),
          readingsAnomaly: num(r.readingsAnomaly),
          rowsRejected: num(r.rowsRejected),
        },
      ]),
    );
  }

  private async countBySource(sql: string): Promise<Map<number, number>> {
    const rows: Array<{ sourceId: number | null; n: number | string }> = await this.dataSource.query(sql);
    return new Map(rows.filter((r) => r.sourceId !== null).map((r) => [num(r.sourceId), num(r.n)]));
  }

  private async scalar(sql: string): Promise<number> {
    const rows: Array<{ n: number | string }> = await this.dataSource.query(sql);
    return num(rows[0]?.n);
  }

  private async recentFailedBatches() {
    const rows: Array<Record<string, unknown>> = await this.dataSource.query(
      `SELECT p.id, p.source_id AS sourceId, s.name AS sourceName, p.file_name AS fileName, p.batch_key AS batchKey, p.received_at AS receivedAt, p.error_message AS errorMessage, p.retry_count AS retryCount
         FROM reading_raw_payloads p LEFT JOIN reading_sources s ON s.id = p.source_id
        WHERE p.status = 'failed' AND p.purged_at IS NULL ORDER BY p.received_at DESC, p.id DESC LIMIT 10`,
    );
    return rows.map((r) => ({ ...r, id: num(r.id), sourceId: r.sourceId === null ? null : num(r.sourceId), retryCount: num(r.retryCount) }));
  }
}
