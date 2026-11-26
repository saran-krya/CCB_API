import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import * as os from 'os';
import { Repository } from 'typeorm';
import { ReadingSource } from './entities/reading-source.entity';
import { ReadingSourceRun } from './entities/reading-source-run.entity';
import { standardFileMapping } from './mapping/mapping-validator';
import { LEGACY_SFTP_SOURCE_CODE, LEGACY_SFTP_SOURCE_NAME, PausedReason, RunStatus, RunTrigger, ScheduleType } from './reading-source.constants';
import { applyRunOutcome, computeNextRun } from './source-health';

/** What one run of the legacy SFTP job did (the shape SftpCronService already returns). */
export interface LegacyRunResult {
  processed: number;
  failed: number;
  skipped: number;
  unreachable?: boolean;
  busy?: boolean;
  error?: string;
}

const CACHE_MS = 60_000;

/**
 * The ORIGINAL SFTP ingestion, registered as a source (decision D5): its connection stays in the `SFTP_*` environment variables, nothing is copied or moved,
 * and the nightly job (`SftpCronService`) still drives it — registering it only gives it a place in the registry, a run history and a health status next to
 * every other source. Everything here is best-effort: observing the legacy run must never be able to fail it.
 */
@Injectable()
export class LegacySourceService implements OnModuleInit {
  private readonly logger = new Logger(LegacySourceService.name);
  private cached: { source: ReadingSource | null; at: number } | null = null;

  constructor(
    @InjectRepository(ReadingSource) private readonly sources: Repository<ReadingSource>,
    @InjectRepository(ReadingSourceRun) private readonly runs: Repository<ReadingSourceRun>,
    private readonly config: ConfigService,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      await this.ensure();
    } catch (err) {
      // e.g. the reading_sources table does not exist yet (migrations not run): the legacy ingestion itself must keep working without it
      this.logger.warn(`The legacy SFTP source could not be registered yet: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Non-secret view of what the legacy source is connected to, read live from the environment (the password is never read here). */
  envSummary(): { host: string | null; port: number; remotePath: string | null; cronEnabled: boolean } {
    return {
      host: this.config.get<string>('SFTP_HOST') ?? null,
      port: Number(this.config.get<string>('SFTP_PORT', '22')),
      remotePath: this.config.get<string>('SFTP_REMOTE_PATH') ?? null,
      cronEnabled: this.config.get<string>('SFTP_CRON_ENABLED') === 'true',
    };
  }

  async ensure(): Promise<ReadingSource> {
    const existing = await this.sources.findOne({ where: { code: LEGACY_SFTP_SOURCE_CODE } });
    if (existing) return existing;
    try {
      const saved = await this.sources.save(
        this.sources.create({
          code: LEGACY_SFTP_SOURCE_CODE,
          name: LEGACY_SFTP_SOURCE_NAME,
          description: 'The original SFTP file ingestion. Its connection is the SFTP_* environment configuration; the nightly job runs it.',
          adapterKey: 'sftp',
          isLegacy: true,
          enabled: true,
          paused: false,
          pausedReason: null,
          config: { useEnvironment: true },
          mapping: standardFileMapping({ strict: false }) as unknown as Record<string, unknown>,
          scheduleType: ScheduleType.CRON,
          scheduleValue: '30 0 * * *',
          timezone: 'Asia/Dubai',
          expectation: { type: 'file_per_dtu' },
        }),
      );
      this.cached = null;
      return saved;
    } catch (err) {
      // another instance registered it at the same moment
      if (/duplicate entry/i.test(err instanceof Error ? err.message : '')) return (await this.sources.findOneOrFail({ where: { code: LEGACY_SFTP_SOURCE_CODE } }));
      throw err;
    }
  }

  /** The legacy source row (cached for a minute); null when it is not registered or the registry is not available — never throws. */
  async get(): Promise<ReadingSource | null> {
    const now = Date.now();
    if (this.cached && now - this.cached.at < CACHE_MS) return this.cached.source;
    try {
      const source = await this.sources.findOne({ where: { code: LEGACY_SFTP_SOURCE_CODE } });
      this.cached = { source, at: now };
      return source;
    } catch {
      this.cached = { source: null, at: now };
      return null;
    }
  }

  /** Writes one run row and updates the legacy source's health for a run of the nightly job. Never throws. The legacy source is NEVER paused by this: its
   *  schedule belongs to SftpCronService, so a streak of failures only turns the health red — it cannot stop the job. */
  async recordRun(trigger: RunTrigger, result: LegacyRunResult, startedAt: Date, triggeredBy?: number | null): Promise<void> {
    try {
      const source = await this.sources.findOne({ where: { code: LEGACY_SFTP_SOURCE_CODE } });
      if (!source) return;
      const finishedAt = new Date();
      const status = result.busy ? RunStatus.BUSY : result.unreachable ? RunStatus.UNREACHABLE : result.failed > 0 ? RunStatus.PARTIALLY_FAILED : RunStatus.SUCCEEDED;
      await this.runs.save(
        this.runs.create({
          source,
          trigger,
          status,
          startedAt,
          finishedAt,
          batchesReceived: result.processed + result.failed + result.skipped,
          batchesDuplicate: result.skipped,
          batchesFailed: result.failed,
          errorKind: result.unreachable ? 'transient' : null,
          errorSummary: result.unreachable ? (result.error ?? 'The SFTP server could not be reached.').slice(0, 500) : null,
          triggeredBy: triggeredBy ?? null,
          processingNode: os.hostname().slice(0, 100),
        }),
      );
      if (status === RunStatus.BUSY) return;
      const probe = { ...source, breakerThreshold: Number.MAX_SAFE_INTEGER };
      applyRunOutcome(probe, { status, error: result.error, finishedAt });
      const cronEnabled = this.config.get<string>('SFTP_CRON_ENABLED') === 'true';
      await this.sources.update(source.id, {
        healthStatus: probe.healthStatus,
        lastAttemptAt: probe.lastAttemptAt,
        lastSuccessAt: probe.lastSuccessAt,
        lastFailureAt: probe.lastFailureAt,
        lastError: probe.lastError,
        consecutiveFailures: probe.consecutiveFailures,
        paused: false,
        pausedReason: null as PausedReason | null,
        nextRunAt: cronEnabled ? computeNextRun(ScheduleType.CRON, source.scheduleValue, source.timezone, finishedAt) : null,
      });
      this.cached = null;
    } catch (err) {
      this.logger.warn(`Could not record the legacy SFTP run in the source registry: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
