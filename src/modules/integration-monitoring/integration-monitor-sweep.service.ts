import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { IntegrationSource } from '../integration/entities/integration-source.entity';
import { computeNextScheduledSync } from '../integration/sync/sync-orchestrator.service';
import { ReadingSource } from '../reading-ingestion/entities/reading-source.entity';
import { evaluateHealth } from '../reading-ingestion/source-health';
import { PausedReason, SourceHealth } from '../reading-ingestion/reading-source.constants';
import { IntegrationAlert, IntegrationAlertOrigin, IntegrationAlertSeverity, IntegrationAlertStatus, IntegrationAlertType } from './entities/integration-alert.entity';
import { IntegrationAlertNotifierService } from './integration-alert-notifier.service';
import { IntegrationAlertService, RaiseAlertInput, RaiseOutcome } from './integration-alert.service';
import { MONITOR_THRESHOLDS, NOTIFY_MIN_SEVERITY, REMINDER_AFTER_HOURS, SEVERITY_RANK } from './integration-monitoring.constants';
import { IntegrationExceptionService, ExceptionSyncResult } from './integration-exception.service';

const HOUR_MS = 60 * 60 * 1000;

export interface SweepResult {
  evaluated: { readingSources: number; integrationSources: number };
  /** New alerts opened. */
  opened: number;
  /** Alerts that were already open and were refreshed. */
  refreshed: number;
  /** Alerts that got worse (a higher severity). */
  escalated: number;
  /** Alerts closed because their condition cleared. */
  autoResolved: number;
  /** False when a check could not be read: no alert is closed by a sweep that could not see everything. */
  complete: boolean;
  emails: { alerts: number; sent: number; failed: number };
  exceptions: ExceptionSyncResult | null;
  durationMs: number;
}

const stamp = (date: Date | null): string => (date ? `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'never');
const clip = (value: string | null | undefined, max: number): string => {
  const text = (value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
const plural = (count: number, one: string, many: string = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

/**
 * The STATE-BASED monitoring sweep. Every run reads the CURRENT state of the sources and of the work waiting in the tables, works out which conditions hold right now, opens an alert for each
 * (or refreshes the one already open — one live alert per condition is a database guarantee), closes the alerts whose condition has cleared, and e-mails the ones that are new, got worse or
 * stay open past their reminder time. Because it reads state rather than reacting to events, an alert can neither be missed (a restart, a crashed run) nor left open after the problem is gone.
 *
 * Conditions: a pulled source refused its credentials / stopped after repeated failures / keeps failing / went quiet; a master-data synchronization keeps failing; batches that failed and were
 * not run again; conflicts nobody has decided for a day; readings that were expected and did not arrive.
 *
 * It never closes anything on partial knowledge: if one of the checks could not be read the sweep says `complete: false` and leaves the open alerts alone.
 */
@Injectable()
export class IntegrationMonitorSweepService {
  private readonly logger = new Logger(IntegrationMonitorSweepService.name);
  private running = false;

  constructor(
    @InjectRepository(ReadingSource) private readonly readingSources: Repository<ReadingSource>,
    @InjectRepository(IntegrationSource) private readonly integrationSources: Repository<IntegrationSource>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly alerts: IntegrationAlertService,
    private readonly notifier: IntegrationAlertNotifierService,
    private readonly exceptions: IntegrationExceptionService,
  ) {}

  /** Runs one sweep. A sweep already running in this process is not started twice (returns null); the database keys make a run on another instance harmless. */
  async sweep(now: Date = new Date()): Promise<SweepResult | null> {
    if (this.running) return null;
    this.running = true;
    const started = Date.now();
    try {
      const { desired, complete, counts } = await this.collect(now);
      const outcomes: RaiseOutcome[] = [];
      for (const input of desired) outcomes.push(await this.alerts.raise(input, now));

      let autoResolved = 0;
      if (complete) autoResolved = await this.alerts.autoResolveCleared(new Set(desired.map((input) => this.alerts.dedupeKeyOf(input))), now);

      const toMail = await this.claimEmails(outcomes, now);
      const mailed = await this.notifier.notify(toMail);

      let exceptions: ExceptionSyncResult | null = null;
      try {
        exceptions = await this.exceptions.syncAll();
      } catch (error) {
        this.logger.error(`Exception queue refresh failed: ${error instanceof Error ? error.message : String(error)}`);
      }

      return {
        evaluated: counts,
        opened: outcomes.filter((o) => o.created).length,
        refreshed: outcomes.filter((o) => !o.created).length,
        escalated: outcomes.filter((o) => o.escalated).length,
        autoResolved,
        complete,
        emails: { alerts: toMail.length, sent: mailed.sent, failed: mailed.failed },
        exceptions,
        durationMs: Date.now() - started,
      };
    } finally {
      this.running = false;
    }
  }

  // ───────────────────────────────────────── e-mail decisions ───────────────────────────────────

  /** Which alerts are e-mailed now: new ones, ones that got worse, and still-open ones past their reminder time — each claimed atomically so two sweeps never both send. */
  private async claimEmails(outcomes: readonly RaiseOutcome[], now: Date): Promise<IntegrationAlert[]> {
    const claimed: IntegrationAlert[] = [];
    for (const outcome of outcomes) {
      const alert = outcome.alert;
      if (alert.status !== IntegrationAlertStatus.OPEN) continue; // somebody is on it: no more mail
      if (SEVERITY_RANK[alert.severity] < SEVERITY_RANK[NOTIFY_MIN_SEVERITY]) continue;
      if (outcome.created) {
        if (await this.alerts.claimNotification(alert.id, now)) claimed.push(alert);
      } else if (outcome.escalated) {
        if (await this.alerts.claimEscalationNotification(alert.id, now)) claimed.push(alert);
      } else {
        const hours = REMINDER_AFTER_HOURS[alert.severity];
        if (!hours) continue;
        const dueBefore = new Date(now.getTime() - hours * HOUR_MS);
        if (alert.notifiedAt && alert.notifiedAt <= dueBefore && (await this.alerts.claimNotification(alert.id, now, dueBefore))) claimed.push(alert);
      }
    }
    return claimed;
  }

  // ───────────────────────────────────────── the conditions ─────────────────────────────────────

  private async collect(now: Date): Promise<{ desired: RaiseAlertInput[]; complete: boolean; counts: { readingSources: number; integrationSources: number } }> {
    const desired: RaiseAlertInput[] = [];
    let complete = true;
    const counts = { readingSources: 0, integrationSources: 0 };
    const attempt = async (name: string, work: () => Promise<RaiseAlertInput[]>): Promise<void> => {
      try {
        desired.push(...(await work()));
      } catch (error) {
        complete = false;
        this.logger.error(`Monitoring check "${name}" could not be read: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    await attempt('reading sources', async () => {
      const sources = await this.readingSources.find({ where: { enabled: true } });
      counts.readingSources = sources.length;
      return sources.flatMap((source) => this.sourceConditions(source, now));
    });
    await attempt('failed batches', () => this.failedBatches(now));
    await attempt('open conflicts', () => this.openConflicts(now));
    await attempt('missing readings', () => this.missingReadings());
    await attempt('integration sources', async () => {
      const sources = await this.integrationSources.find({ where: { enabled: true } });
      counts.integrationSources = sources.length;
      return sources.flatMap((source) => this.syncConditions(source));
    });
    return { desired, complete, counts };
  }

  /** The conditions of one reading source, from what is recorded on it and the health it shows right now. */
  sourceConditions(source: ReadingSource, now: Date): RaiseAlertInput[] {
    const base = { origin: IntegrationAlertOrigin.READING_SOURCE, sourceId: source.id };
    const name = source.name;
    const details = {
      sourceName: name,
      sourceCode: source.code,
      adapter: source.adapterKey,
      consecutiveFailures: source.consecutiveFailures,
      lastSuccessAt: source.lastSuccessAt,
      lastFailureAt: source.lastFailureAt,
      lastError: clip(source.lastError, 300) || null,
    };
    if (source.paused && source.pausedReason === PausedReason.AUTH_FAILURE) {
      return [
        {
          ...base,
          type: IntegrationAlertType.AUTH_FAILED,
          severity: IntegrationAlertSeverity.CRITICAL,
          title: 'Reading source refused its credentials',
          message: `${name}: the source rejected the saved credentials, so polling is paused and will not be retried (a retry can lock the account). Update the credentials, test the connection, then resume the source.`,
          details,
        },
      ];
    }
    if (source.paused && source.pausedReason === PausedReason.CIRCUIT_BREAKER) {
      return [
        {
          ...base,
          type: IntegrationAlertType.CIRCUIT_OPEN,
          severity: IntegrationAlertSeverity.CRITICAL,
          title: 'Reading source stopped after repeated failures',
          message: `${name}: ${plural(source.consecutiveFailures, 'run')} failed in a row, so polling has stopped. ${source.lastError ? `Last error: ${clip(source.lastError, 200)}. ` : ''}Fix the cause, then resume the source.`,
          details,
        },
      ];
    }
    if (source.paused) return []; // paused by a person: not a problem
    const conditions: RaiseAlertInput[] = [];
    if (source.consecutiveFailures >= MONITOR_THRESHOLDS.FAILING_MIN_CONSECUTIVE_FAILURES) {
      const severeAt = Math.max(MONITOR_THRESHOLDS.FAILING_MIN_CONSECUTIVE_FAILURES, Math.ceil(source.breakerThreshold / 2));
      conditions.push({
        ...base,
        type: IntegrationAlertType.SOURCE_FAILED,
        severity: source.consecutiveFailures >= severeAt ? IntegrationAlertSeverity.HIGH : IntegrationAlertSeverity.MEDIUM,
        title: 'Reading source failing',
        message: `${name}: the last ${plural(source.consecutiveFailures, 'attempt')} failed${source.lastError ? ` (${clip(source.lastError, 200)})` : ''}. Polling stops after ${source.breakerThreshold} failures in a row.`,
        details,
      });
    }
    if (evaluateHealth(source, now) === SourceHealth.STALE) {
      const lastActivity = [source.lastSuccessAt, source.lastMessageAt].filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
      conditions.push({
        ...base,
        type: IntegrationAlertType.SOURCE_STALE,
        severity: IntegrationAlertSeverity.HIGH,
        title: 'Reading source has gone quiet',
        message: `${name} has delivered nothing since ${stamp(lastActivity)}, longer than its schedule allows. Readings from it are missing until it delivers again.`,
        details: { ...details, lastActivityAt: lastActivity },
      });
    }
    return conditions;
  }

  /** The condition of one master-data (integration) source. */
  syncConditions(source: IntegrationSource, now: Date = new Date()): RaiseAlertInput[] {
    if (source.consecutiveFailures < 1) return [];
    // A scheduled source with NO next attempt and failures on record is one whose credentials were refused: the orchestrator stops its schedule (a retry could lock the account) until the connection is replaced.
    const scheduled = computeNextScheduledSync(source.syncFrequency, now) !== null;
    if (scheduled && source.nextScheduledSyncAt === null) {
      return [
        {
          type: IntegrationAlertType.AUTH_FAILED,
          origin: IntegrationAlertOrigin.INTEGRATION_SOURCE,
          sourceId: source.id,
          severity: IntegrationAlertSeverity.CRITICAL,
          title: 'Provider refused its credentials',
          message: `${source.name}: the provider refused the saved credentials, so scheduled synchronization is paused and will not be retried (a retry can lock the account). Update the connection, then run a synchronization by hand to resume.`,
          details: { sourceName: source.name, sourceCode: source.code, providerKey: source.providerKey, consecutiveFailures: source.consecutiveFailures, lastFailureAt: source.lastFailureAt, lastError: clip(source.lastError, 300) || null },
        },
      ];
    }
    return [
      {
        type: IntegrationAlertType.SYNC_FAILED,
        origin: IntegrationAlertOrigin.INTEGRATION_SOURCE,
        sourceId: source.id,
        severity: source.consecutiveFailures >= MONITOR_THRESHOLDS.SYNC_HIGH_CONSECUTIVE_FAILURES ? IntegrationAlertSeverity.HIGH : IntegrationAlertSeverity.MEDIUM,
        title: 'Provider synchronization failing',
        message: `${source.name}: the last ${plural(source.consecutiveFailures, 'synchronization')} failed${source.lastError ? ` (${clip(source.lastError, 200)})` : ''}. Meters and units from this provider are not being updated.`,
        details: {
          sourceName: source.name,
          sourceCode: source.code,
          providerKey: source.providerKey,
          consecutiveFailures: source.consecutiveFailures,
          lastFailureAt: source.lastFailureAt,
          lastSyncedAt: source.lastSyncedAt,
          lastError: clip(source.lastError, 300) || null,
        },
      },
    ];
  }

  private async nameOf(sourceId: number | null): Promise<string> {
    if (sourceId === null) return 'All sources';
    const source = await this.readingSources.findOne({ where: { id: sourceId }, select: ['id', 'name'] });
    return source?.name ?? `Source ${sourceId}`;
  }

  private async failedBatches(now: Date): Promise<RaiseAlertInput[]> {
    const rows: Array<{ sourceId: number; n: number | string; oldest: Date }> = await this.dataSource.query(
      `SELECT source_id AS sourceId, COUNT(*) AS n, MIN(received_at) AS oldest FROM reading_raw_payloads WHERE status = 'failed' AND purged_at IS NULL GROUP BY source_id`,
    );
    const out: RaiseAlertInput[] = [];
    for (const row of rows) {
      const count = Number(row.n);
      const oldest = new Date(row.oldest);
      const name = await this.nameOf(Number(row.sourceId));
      const old = now.getTime() - oldest.getTime() >= MONITOR_THRESHOLDS.FAILED_BATCH_HIGH_AFTER_HOURS * HOUR_MS;
      out.push({
        type: IntegrationAlertType.FAILED_BATCHES,
        origin: IntegrationAlertOrigin.READING_SOURCE,
        sourceId: Number(row.sourceId),
        severity: old || count >= MONITOR_THRESHOLDS.HIGH_COUNT ? IntegrationAlertSeverity.HIGH : IntegrationAlertSeverity.MEDIUM,
        title: 'Reading batches failed',
        message: `${name}: ${plural(count, 'batch', 'batches')} could not be processed and ${count === 1 ? 'has' : 'have'} not been run again (the oldest arrived ${stamp(oldest)}). Fix the cause, then run ${count === 1 ? 'it' : 'them'} again from Meter Reading Operations.`,
        details: { sourceName: name, failedBatches: count, oldestReceivedAt: oldest },
      });
    }
    return out;
  }

  private async openConflicts(now: Date): Promise<RaiseAlertInput[]> {
    const cutoff = new Date(now.getTime() - MONITOR_THRESHOLDS.CONFLICT_WAITING_HOURS * HOUR_MS);
    const rows: Array<{ sourceId: number | null; n: number | string; oldest: Date }> = await this.dataSource.query(
      `SELECT source_id AS sourceId, COUNT(*) AS n, MIN(created_at) AS oldest FROM reading_conflicts WHERE status = 'open' AND created_at < ? GROUP BY source_id`,
      [cutoff],
    );
    const out: RaiseAlertInput[] = [];
    for (const row of rows) {
      const sourceId = row.sourceId === null ? null : Number(row.sourceId);
      const count = Number(row.n);
      const name = await this.nameOf(sourceId);
      out.push({
        type: IntegrationAlertType.OPEN_CONFLICTS,
        origin: sourceId === null ? IntegrationAlertOrigin.SYSTEM : IntegrationAlertOrigin.READING_SOURCE,
        sourceId,
        severity: count >= MONITOR_THRESHOLDS.HIGH_COUNT ? IntegrationAlertSeverity.HIGH : IntegrationAlertSeverity.MEDIUM,
        title: 'Readings in conflict need a decision',
        message: `${name}: ${plural(count, 'reading')} arrived with a different value than the one already stored and ${count === 1 ? 'has' : 'have'} waited more than ${MONITOR_THRESHOLDS.CONFLICT_WAITING_HOURS} hours for a decision (the oldest since ${stamp(new Date(row.oldest))}). Neither value is billed until somebody chooses.`,
        details: { sourceName: name, openConflicts: count, oldestSince: new Date(row.oldest) },
      });
    }
    return out;
  }

  private async missingReadings(): Promise<RaiseAlertInput[]> {
    const rows: Array<{ sourceId: number; days: number | string; meters: number | string; oldest: string }> = await this.dataSource.query(
      `SELECT source_id AS sourceId, COUNT(*) AS days, COUNT(DISTINCT sub_meter_id) AS meters, DATE_FORMAT(MIN(reading_date), '%Y-%m-%d') AS oldest FROM reading_gaps WHERE status = 'open' GROUP BY source_id`,
    );
    const out: RaiseAlertInput[] = [];
    for (const row of rows) {
      const days = Number(row.days);
      const meters = Number(row.meters);
      const name = await this.nameOf(Number(row.sourceId));
      out.push({
        type: IntegrationAlertType.MISSING_READINGS,
        origin: IntegrationAlertOrigin.READING_SOURCE,
        sourceId: Number(row.sourceId),
        severity: days >= MONITOR_THRESHOLDS.HIGH_COUNT ? IntegrationAlertSeverity.HIGH : IntegrationAlertSeverity.MEDIUM,
        title: 'Expected readings are missing',
        message: `${name}: ${plural(days, 'daily reading')} from ${plural(meters, 'meter')} did not arrive (the oldest is ${row.oldest}). Readings are never estimated: get them from the source, or waive the day with a reason.`,
        details: { sourceName: name, missingDays: days, meters, oldestDate: row.oldest },
      });
    }
    return out;
  }
}
