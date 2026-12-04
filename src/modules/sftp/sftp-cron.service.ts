import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { ACCEPTED_READING_FILE_EXTENSIONS, SftpService } from './sftp.service';
import { IngestionService } from './ingestion.service';
import { FileMovementService } from './file-movement.service';
import { EstateSummaryService } from './estate-summary.service';
import { SftpIngestionLog } from './entities/sftp-ingestion-log.entity';
import { SftpIngestionStatus } from './entities/sftp-ingestion-status.enum';
import { TriggerSource } from './entities/trigger-source.enum';
import { MasterMeter } from '../meter/entities/master-meter.entity';
import { SubMeter } from '../meter/entities/sub-meter.entity';
import { DTU_FILENAME_PATTERN as FILENAME_PATTERN } from './filename.util';
import { ISO_DATE_LENGTH } from '../../common/constants/time.constants';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { TaskRunLogService } from '../../task-run-log/task-run-log.service';
import { LegacySourceService } from '../reading-ingestion/legacy-source.service';
import { RunTrigger } from '../reading-ingestion/reading-source.constants';

const CONNECTIVITY_RETRY_DELAYS_MS = [1000, 2000, 4000];

/** MySQL advisory lock that keeps two runs (the nightly cron on one node, a manual "run now", a second node) from processing the same
 *  folder at once. The name carries the database name because GET_LOCK names are server-wide, not per schema. */
const RUN_LOCK_PREFIX = 'ccb:sftp-run:';

/** What one run did. `unreachable` = the SFTP server could not be reached at all (nothing was processed); `busy` = another run held the lock. */
export interface SftpRunResult {
  jobId: string;
  processed: number;
  failed: number;
  skipped: number;
  unreachable?: boolean;
  busy?: boolean;
  error?: string;
}

@Injectable()
export class SftpCronService {
  private readonly logger = new Logger(SftpCronService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly sftp: SftpService,
    private readonly ingestion: IngestionService,
    private readonly fileMovement: FileMovementService,
    private readonly estateSummary: EstateSummaryService,
    private readonly dataSource: DataSource,
    @InjectRepository(SftpIngestionLog) private readonly ingestionLogs: Repository<SftpIngestionLog>,
    @InjectRepository(MasterMeter) private readonly masterMeters: Repository<MasterMeter>,
    @InjectRepository(SubMeter) private readonly subMeters: Repository<SubMeter>,
    private readonly taskRunLog: TaskRunLogService,
    // The legacy SFTP source's run history and health (the registry of reading sources); optional so the job never depends on it.
    @Optional() private readonly legacySource?: LegacySourceService,
  ) { }


  @Cron('30 0 * * *', { timeZone: 'Asia/Dubai' })
  async handleNightlyRun(): Promise<void> {
    await this.taskRunLog.record('sftp:nightly-run', () => this.runOnce(TriggerSource.CRON), {
      // A poll that could not even connect is a FAILED run — recording it as "succeeded" (zero files) hid 16 consecutive failures.
      isFailure: (result) => result.unreachable === true,
      summarize: (result) =>
        result.unreachable
          ? `SFTP server unreachable: ${result.error ?? 'connection failed'}`
          : result.busy
            ? 'Skipped: another SFTP run was already in progress'
            : `${result.processed} processed, ${result.failed} failed, ${result.skipped} skipped`,
    });
  }


  async runOnce(triggerSource: TriggerSource, triggeredBy?: number): Promise<SftpRunResult> {
    const cronEnabled =
      this.config.get<string>('SFTP_CRON_ENABLED') === 'true';

    if (triggerSource === TriggerSource.CRON && !cronEnabled) {
      this.logger.log('Skipping SFTP cron run — SFTP_CRON_ENABLED=false');
    return {
        jobId: '',
        processed: 0,
        failed: 0,
        skipped: 0,
      };
    }

    const lock = await this.acquireRunLock();
    if (!lock) {
      this.logger.warn(`Skipping SFTP run (trigger=${triggerSource}) — another run is already in progress`);
      return { jobId: '', processed: 0, failed: 0, skipped: 0, busy: true };
    }

    const startedAt = new Date();
    try {
      const result = await this.runLocked(triggerSource);
      // the legacy source's history and health — best effort: observing a run can never make it fail
      await this.legacySource?.recordRun(triggerSource === TriggerSource.CRON ? RunTrigger.SCHEDULED : RunTrigger.MANUAL, result, startedAt, triggeredBy);
      return result;
    } finally {
      await lock.release();
    }
  }

  private async runLocked(triggerSource: TriggerSource): Promise<SftpRunResult> {
    const jobId = randomUUID();
    const startedAt = Date.now();

    const runDate = new Date().toISOString().slice(0, ISO_DATE_LENGTH);
    this.logger.log(`[${jobId}] Cron Started (trigger=${triggerSource})`);

    let files: Awaited<ReturnType<SftpService['listFiles']>>;
    try {
      files = await this.connectWithRetry(jobId);
    } catch (err) {
      const message = err instanceof Error ? err.message : ERROR_MESSAGES.UNKNOWN_ERROR;
      this.logger.error(`[${jobId}] Cron failure — could not connect after ${CONNECTIVITY_RETRY_DELAYS_MS.length} retries: ${message}`);

      await this.estateSummary.recordFailedPoll(jobId);
      return { jobId, processed: 0, failed: 0, skipped: 0, unreachable: true, error: message };
    }

    await this.checkMissingDtus(jobId, files, triggerSource, runDate);

    let processed = 0;
    let failed = 0;
    let skipped = 0;
    for (const file of files) {

      const isAcceptedExtension = ACCEPTED_READING_FILE_EXTENSIONS.some((ext) => file.name.toLowerCase().endsWith(ext));
      if (file.type !== '-' || !isAcceptedExtension) continue;
      const outcome = await this.processOneFile(file.name, jobId, triggerSource);
      if (outcome === 'processed') processed += 1;
      else if (outcome === 'skipped') skipped += 1;
      else failed += 1;
    }

    const durationMs = Date.now() - startedAt;
    this.logger.log(`[${jobId}] Cron Finished — ${processed} processed, ${failed} failed, ${skipped} skipped, ${durationMs}ms`);

    // Regenerate ONLY "today" (runDate) — EstateSummaryService.generateSummaryForDate now selects
    // strictly by upload/processing date (created_at), per an explicit decision that the Estate
    // Summary dashboard means "what was uploaded on day X," never "what day are these readings for."
    //
    // This deliberately DROPS a previous backfill behavior (see git history / prior version of this
    // comment) that used to ALSO regenerate every distinct reading_date found among this run's files
    // — so a backdated file's reading_date would get its own summary/trend-chart entry even on a day
    // nothing was literally uploaded. That backfill is incompatible with the new upload-date-only
    // selection: calling generateSummaryForDate for a reading_date with no real uploads would now
    // select zero rows and — persistSummary does a blind findOne+Object.assign+save overwrite —
    // silently zero out whatever real summary already existed for that date. Removing the backfill
    // avoids that overwrite entirely, at the accepted cost that a historical reading-date with no
    // uploads of its own no longer gets a dashboard/trend-chart entry — an explicit, approved
    // tradeoff, not an oversight.
    await this.estateSummary.generateSummaryForDate(runDate);

    return { jobId, processed, failed, skipped };
  }

  /** Takes the cross-process run lock, or returns null when another run holds it. The lock lives on its own database connection for the
   *  whole run and is released with that connection (also if the process dies), so a crashed run can never leave the folder locked. */
  private async acquireRunLock(): Promise<{ release: () => Promise<void> } | null> {
    const runner = this.dataSource.createQueryRunner();
    try {
      await runner.connect();
      const rows: Array<{ got: number | string | null }> = await runner.query(`SELECT GET_LOCK(CONCAT(?, DATABASE()), 0) AS got`, [RUN_LOCK_PREFIX]);
      if (Number(rows[0]?.got) !== 1) {
        await runner.release();
        return null;
      }
    } catch (err) {
      // If the lock itself cannot be taken (database trouble) the run must not silently go ahead unprotected.
      await runner.release().catch(() => undefined);
      throw err;
    }
    return {
      release: async () => {
        try {
          await runner.query(`SELECT RELEASE_LOCK(CONCAT(?, DATABASE()))`, [RUN_LOCK_PREFIX]);
        } catch (err) {
          this.logger.warn(`Could not release the SFTP run lock (it is dropped with its connection anyway): ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          await runner.release().catch(() => undefined);
        }
      },
    };
  }


  private async connectWithRetry(jobId: string): Promise<Awaited<ReturnType<SftpService['listFiles']>>> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= CONNECTIVITY_RETRY_DELAYS_MS.length; attempt++) {
      try {
        return await this.sftp.listFiles();
      } catch (err) {
        lastError = err;
        if (attempt < CONNECTIVITY_RETRY_DELAYS_MS.length) {
          const delay = CONNECTIVITY_RETRY_DELAYS_MS[attempt];
          this.logger.warn(`[${jobId}] SFTP connection attempt ${attempt + 1} failed, retrying in ${delay}ms`);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    }
    throw lastError;
  }


  private async processOneFile(fileName: string, jobId: string, triggerSource: TriggerSource): Promise<'processed' | 'failed' | 'skipped'> {
    const fileStartedAt = Date.now();
    this.logger.log(`[${jobId}] File Started — ${fileName}`);

    try {
      const result = await this.ingestion.ingestFile(fileName, { triggerSource, jobId });
      const durationMs = Date.now() - fileStartedAt;

      if (result.outcome === 'skipped') {
        this.logger.log(`[${jobId}] File Skipped — ${fileName} (already processed as log #${result.existingFileId}), ${durationMs}ms`);

        // An already processed file must not stay in the incoming folder (it would be downloaded and re-examined every night, and a stale
        // file hides a DTU that stopped sending): archive it, or — for a re-delivery — move it to duplicate/ (its own log row records it).
        const move = result.moveTo.bucket === 'processed'
          ? await this.fileMovement.moveProcessed(fileName, result.moveTo.logId)
          : await this.fileMovement.moveDuplicate(fileName, result.moveTo.logId);
        this.logger.log(move.success ? `[${jobId}] Move Success — ${fileName} -> ${move.movedToFolder}` : `[${jobId}] Move Failed — ${fileName}: ${move.error}`);
        return 'skipped';
      }

      if (result.outcome === 'success') {
        const duplicateSuffix = result.duplicateReadingsSkipped > 0 ? `, ${result.duplicateReadingsSkipped} duplicate-reading row(s) skipped` : '';
        this.logger.log(`[${jobId}] File Completed — ${fileName} (log #${result.fileId}, ${result.rowsInserted} row(s)${duplicateSuffix}, ${durationMs}ms)`);
        const move = await this.fileMovement.moveProcessed(fileName, result.fileId);
        this.logger.log(move.success ? `[${jobId}] Move Success — ${fileName} -> ${move.movedToFolder}` : `[${jobId}] Move Failed — ${fileName}: ${move.error}`);
        return 'processed';
      }

      if (result.outcome === 'duplicate') {
        this.logger.warn(`[${jobId}] Duplicate — ${fileName} (matches existing log #${result.existingFileId}, recorded as log #${result.duplicateLogId})`);

        const move = await this.fileMovement.moveDuplicate(fileName, result.duplicateLogId);
        this.logger.log(move.success ? `[${jobId}] Move Success — ${fileName} -> ${move.movedToFolder}` : `[${jobId}] Move Failed — ${fileName}: ${move.error}`);
        return 'failed';
      }

      if (result.outcome === 'rejected_test_file') {
        // No ingestion log row was ever created for this file (ingestFile rejects it before any
        // write), so there is no fileId to move-by-log the way the other branches above do. Left
        // in place where a human can see it and decide what to do — never auto-deleted or silently
        // relocated, since a real test-named file sitting in the incoming path is itself a signal
        // that should surface, not be hidden by this job moving it somewhere by itself.
        this.logger.error(`[${jobId}] Rejected — ${fileName}: ${result.message}`);
        return 'failed';
      }

      this.logger.error(`[${jobId}] File Failed — ${fileName}: ${result.fileErrors.join('; ') || 'row validation failed'}`);
      const move = await this.fileMovement.moveFailed(fileName, result.fileId);
      this.logger.log(move.success ? `[${jobId}] Move Success — ${fileName} -> ${move.movedToFolder}` : `[${jobId}] Move Failed — ${fileName}: ${move.error}`);
      return 'failed';
    } catch (err) {

      const message = err instanceof Error ? err.message : ERROR_MESSAGES.UNKNOWN_ERROR;
      this.logger.error(`[${jobId}] File Failed — ${fileName}: ${message}`);
      return 'failed';
    }
  }


  private async checkMissingDtus(
    jobId: string,
    files: Awaited<ReturnType<SftpService['listFiles']>>,
    triggerSource: TriggerSource,
    readingDate: string,
  ): Promise<void> {
    const receivedDtus = new Set(
      files.map((f) => f.name.match(FILENAME_PATTERN)?.[1]).filter((dtu): dtu is string => !!dtu),
    );

    // (the inner join leaves out a master meter that has not been placed at a property: it has no location to report a missing file for)
    const registry = (
      await this.masterMeters
        .createQueryBuilder('m')
        .innerJoinAndSelect('m.property', 'property')
        .innerJoinAndSelect('property.community', 'community')
        .where('m.dtu_id IS NOT NULL')
        .getMany()
    ).filter((meter): meter is typeof meter & { property: NonNullable<typeof meter.property> } => !!meter.property);

    const now = new Date();

    const alreadyMissingToday = new Set(
      (
        await this.ingestionLogs.find({
          where: { fileStatus: SftpIngestionStatus.MISSING, readingDate },
          select: ['dtu'],
        })
      ).map((log) => log.dtu),
    );

    const missing = registry.filter(
      (meter) => !receivedDtus.has(meter.dtuId!) && !alreadyMissingToday.has(meter.dtuId!),
    );
    if (missing.length === 0) return;

    for (const meter of missing) {
      const expectedMeterCount = await this.subMeters
        .createQueryBuilder('s')
        .where('s.property_id = :propertyId', { propertyId: meter.property.id })
        .getCount();

      await this.ingestionLogs.save(
        this.ingestionLogs.create({
          fileStatus: SftpIngestionStatus.MISSING,
          triggerSource,
          jobId,
          dtu: meter.dtuId,
          property: meter.property,
          community: meter.property.community,
          expectedMeterCount,
          readingDate,
          pollTimestamp: now,
        }),
      );
      this.logger.warn(`[${jobId}] Missing — DTU ${meter.dtuId} (property #${meter.property.id}) sent no file this run`);
    }
  }
}
