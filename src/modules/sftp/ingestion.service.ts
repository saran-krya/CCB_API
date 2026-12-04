import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, DeepPartial, Repository } from 'typeorm';
import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import { readFile, stat } from 'fs/promises';
import { hostname } from 'os';
import { SftpService } from './sftp.service';
import { ValidationService, AnomalySeverity, RowValidationError } from './validation.service';
import { MeterHierarchyResolverService } from './meter-hierarchy-resolver.service';
import { SftpIngestionLog } from './entities/sftp-ingestion-log.entity';
import { SftpIngestionStatus } from './entities/sftp-ingestion-status.enum';
import { TriggerSource } from './entities/trigger-source.enum';
import { parseReadingDateFromFilename } from './filename.util';
import { ReadingCheckContextService } from './reading-check-context.service';
import { clampText } from './reading-values.util';
import { ReadingIngestionCoreService } from '../reading-ingestion/reading-ingestion-core.service';
import { RawPayloadService } from '../reading-ingestion/raw-payload.service';
import { LegacySourceService } from '../reading-ingestion/legacy-source.service';
import { BatchStatus } from '../reading-ingestion/reading-source.constants';
import { ISO_DATE_LENGTH } from '../../common/constants/time.constants';
import { HASH_ALGORITHM, HEX_ENCODING } from '../../common/constants/crypto.constants';

export interface IngestSuccessResult {
  outcome: 'success';
  success: true;
  fileId: number;
  rowsInserted: number;
  duplicateReadingsSkipped: number;
}

export interface IngestDuplicateResult {
  outcome: 'duplicate';
  success: false;
  fileName: string;

  duplicateLogId: number;

  existingFileId: number;
  message: string;
}

/** Where a file that was already processed (and is still sitting in the incoming folder) must go. `processed` = it IS the original whose
 *  move never happened (finish that move, no new log row); `duplicate` = a re-delivery of an already processed file (a `duplicate` log row
 *  was written for it). The caller (the cron) performs the move. */
export interface IngestMoveInstruction {
  bucket: 'processed' | 'duplicate';
  logId: number;
}

export interface IngestSkippedResult {
  outcome: 'skipped';
  success: true;
  fileName: string;

  existingFileId: number;
  message: string;
  moveTo: IngestMoveInstruction;
}

export interface IngestRejectedTestFileResult {
  outcome: 'rejected_test_file';
  success: false;
  fileName: string;
  message: string;
}

export interface IngestValidationFailureResult {
  outcome: 'validation_failure';
  success: false;
  fileName: string;

  fileId: number;
  fileErrors: string[];
  rowErrors: { row: number; field: string; message: string }[];
  totalRows: number;
  validRows: number;
  invalidRows: number;
}

export type IngestResult = IngestSuccessResult | IngestDuplicateResult | IngestValidationFailureResult | IngestSkippedResult | IngestRejectedTestFileResult;

// Guards against the EXACT incident this constant exists to document: a filename ending "_TEST" (or
// "-TEST", case-insensitive) in the extension-bearing part of the name reaching real ingestion. Two
// separate incidents (2026-10-15, 2026-10-16) each put a file like "DTU_DTU-AZG-001_20260928_TEST.csv"
// into the real incoming directory and had it ingested as if it were genuine field data — 95
// fabricated meter_readings rows resulted, soft-deleted after investigation. This check runs FIRST,
// before any download/parse/write, so a test-named file is rejected loudly and immediately rather
// than silently processed or quietly skipped. Deliberately unconditional (not gated behind an
// environment flag) — this project has no existing NODE_ENV/environment-detection convention to
// branch on, and a filename ending in "_TEST" should never be treated as real production data in
// ANY environment this code runs in; inventing an environment flag just for this check would be a
// bigger, riskier change than the guard itself and could be left misconfigured. If a genuine need
// arises to ingest a deliberately-named test file in a non-production environment, this check
// should be revisited then, with that real environment distinction in hand — not guessed at now.
const TEST_FILENAME_PATTERN = /[_-]TEST\.[A-Za-z0-9]+$/i;

/** What every log row written for one delivery of one file has in common. */
type LogBase = Pick<
  DeepPartial<SftpIngestionLog>,
  'fileName' | 'originalFileName' | 'filePath' | 'fileSizeBytes' | 'readingDate' | 'processingStartedAt' | 'triggerSource' | 'jobId' | 'processingNode'
>;

@Injectable()
export class IngestionService {
  private readonly logger = new Logger(IngestionService.name);

  /** The reusable core — built from the same collaborators when none is injected, so the original six-argument construction keeps working unchanged. */
  private readonly core: ReadingIngestionCoreService;

  constructor(
    private readonly sftp: SftpService,
    private readonly validation: ValidationService,
    private readonly hierarchyResolver: MeterHierarchyResolverService,
    private readonly dataSource: DataSource,
    @InjectRepository(SftpIngestionLog) private readonly ingestionLogs: Repository<SftpIngestionLog>,
    private readonly checks: ReadingCheckContextService,
    @Optional() core?: ReadingIngestionCoreService,
    @Optional() private readonly rawPayloads?: RawPayloadService,
    @Optional() private readonly legacySource?: LegacySourceService,
  ) {
    this.core = core ?? new ReadingIngestionCoreService(validation, hierarchyResolver, checks);
  }

  async ingestFile(
    fileName: string,
    options: { triggerSource?: TriggerSource; jobId?: string; isRetrigger?: boolean } = {},
  ): Promise<IngestResult> {
    // Runs before ANY download/parse/write — see TEST_FILENAME_PATTERN's own doc comment for why.
    if (TEST_FILENAME_PATTERN.test(fileName)) {
      const message = `Rejected "${fileName}" — filenames ending in "_TEST" (or "-TEST") are never treated as real reading data, regardless of trigger source or environment.`;
      this.logger.error(message);
      return { outcome: 'rejected_test_file', success: false, fileName, message };
    }

    const triggerSource = options.triggerSource ?? TriggerSource.MANUAL;

    const processingStartedAt = new Date();

    const readingDate = parseReadingDateFromFilename(fileName);

    const { localPath } = await this.sftp.downloadFile(fileName);
    const fileChecksumSha256 = await this.hashFile(localPath);
    const { size: fileSizeBytes } = await stat(localPath);

    const base: LogBase = {
      fileName,
      originalFileName: fileName,
      filePath: localPath,
      fileSizeBytes,
      readingDate,
      processingStartedAt,
      triggerSource,
      jobId: options.jobId ?? null,
      processingNode: hostname(),
    };

    const existing = await this.ingestionLogs.findOne({ where: { fileChecksumSha256 } });

    if (existing?.fileStatus === SftpIngestionStatus.PROCESSED && !options.isRetrigger) {
      if (!existing.movedToFolder) {
        // This IS the file that was processed — its archive move failed earlier, so it never left the incoming folder. Finish that move; do
        // not write a second log row for the same delivery.
        this.logger.log(`"${fileName}" is the already processed log #${existing.id} (hash ${fileChecksumSha256}) still waiting in the incoming folder — it will be archived, nothing is imported again`);
        return {
          outcome: 'skipped',
          success: true,
          fileName,
          existingFileId: existing.id,
          message: 'File already processed successfully — archived now, nothing imported again.',
          moveTo: { bucket: 'processed', logId: existing.id },
        };
      }
      // A re-delivery of a file that was processed and archived earlier: record the delivery (so it is traceable) and let the caller move it aside.
      const duplicateLog = await this.recordDuplicate(base, existing.id);
      this.logger.log(`Skipping "${fileName}" — already successfully processed as log #${existing.id} (hash ${fileChecksumSha256}); the re-delivery is recorded as log #${duplicateLog.id}`);
      return {
        outcome: 'skipped',
        success: true,
        fileName,
        existingFileId: existing.id,
        message: 'File already processed successfully — skipped, the re-delivery is recorded as a duplicate.',
        moveTo: { bucket: 'duplicate', logId: duplicateLog.id },
      };
    }

    if (existing && existing.fileStatus !== SftpIngestionStatus.FAILED) {
      const duplicateLog = await this.recordDuplicate(base, existing.id);
      this.logger.warn(`Duplicate file detected: "${fileName}" matches existing ingestion log #${existing.id} (hash ${fileChecksumSha256}) — recorded as log #${duplicateLog.id}`);
      return {
        outcome: 'duplicate',
        success: false,
        fileName,
        duplicateLogId: duplicateLog.id,
        existingFileId: existing.id,
        message: 'File has already been processed.',
      };
    }

    if (existing) {
      // The same content failed to import before (nothing from it was stored). This delivery is the retry: the failed row keeps its history
      // but gives up the checksum (which is unique), so the file can be imported now that whatever made it fail has been fixed.
      this.logger.log(`"${fileName}" matches FAILED log #${existing.id} — importing it again as a retry`);
      await this.ingestionLogs.update(existing.id, { fileChecksumSha256: null, retryCount: (existing.retryCount ?? 0) + 1, lastRetryAt: new Date() });
    }

    // The exact bytes are kept in the raw payload store and every reading is tied to them (best effort here: the legacy path never fails over it).
    const raw = await this.storeRawPayload(localPath, fileName);

    let rows: Record<string, string>[];
    try {
      ({ rows } = await this.sftp.parseFile(localPath));
    } catch (err) {
      // An unparseable file will never parse by being retried: record it as FAILED so the caller moves it to failed/ instead of leaving it
      // in incoming to fail again every night.
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`"${fileName}" could not be parsed: ${message}`);
      return this.failFile(base, fileChecksumSha256, [message], [], 0, 0, 0, null, raw.payloadId);
    }

    const fileResult = await this.validation.validateFile(localPath, rows);
    const rowResult = await this.validation.validateRows(rows);

    if (!fileResult.valid) {
      this.logger.warn(`File-level validation failed for "${fileName}": ${fileResult.errors.join('; ')}`);
      return this.failFile(base, fileChecksumSha256, fileResult.errors, rowResult.errors, rowResult.totalRows, rowResult.validRows, rowResult.invalidRows, rowResult.severityCounts, raw.payloadId);
    }

    // Meter resolution and the row verdicts happen BEFORE the transaction, as they always did (a second connection must not be opened inside it).
    const prepared = await this.core.prepare(rows, rowResult);

    // A row with no (or an unreadable) reading date is dated with the date in the file name — the date the file is FOR — and only falls back to
    // the processing day when the file name carries none either. The row is flagged as an anomaly (VAL-005) either way, so it waits for a review.
    const fallbackDate = readingDate ?? processingStartedAt.toISOString().slice(0, ISO_DATE_LENGTH);

    let resolvedPropertyIds = new Set<number>();
    let resolvedCommunityIds = new Set<number>();
    let duplicateReadingCount = 0;
    let conflictCount = 0;
    let checkFlagged = 0; // readings the automatic checks flagged although the row-by-row validation passed them

    let saved: SftpIngestionLog;
    try {
      saved = await this.dataSource.transaction(async (manager) => {
        const log = manager.create(SftpIngestionLog, {
          ...base,
          fileChecksumSha256,
          fileStatus: SftpIngestionStatus.PROCESSED,
          receivedMeterCount: rowResult.totalRows,
          validReadingCount: rowResult.validRows,
          anomalyCount: rowResult.invalidRows,
          criticalAnomalyCount: rowResult.severityCounts[AnomalySeverity.CRITICAL],
          highAnomalyCount: rowResult.severityCounts[AnomalySeverity.HIGH],
          mediumAnomalyCount: rowResult.severityCounts[AnomalySeverity.MEDIUM],
          lowAnomalyCount: rowResult.severityCounts[AnomalySeverity.LOW],
          duplicateReadingCount: 0,
        });
        const savedLog = await manager.save(SftpIngestionLog, log);

        if (rows.length > 0) {
          const persisted = await this.core.persist(manager, {
            prepared,
            fallbackDate,
            processingStartedAt,
            fileName,
            sourceFile: savedLog,
            trace: { sourceId: raw.sourceId, rawPayloadId: raw.payloadId },
          });
          resolvedPropertyIds = persisted.resolvedPropertyIds;
          resolvedCommunityIds = persisted.resolvedCommunityIds;
          duplicateReadingCount = persisted.duplicateReadingCount;
          conflictCount = persisted.conflictCount;

          if (duplicateReadingCount > 0) {
            await manager.update(SftpIngestionLog, savedLog.id, { duplicateReadingCount });
          }
          const extraAnomalies = persisted.extraAnomalies;
          if (extraAnomalies.total > 0) {
            checkFlagged = extraAnomalies.total;
            // the checks flagged readings the row-by-row validation had passed: the file's own counters must say so
            await manager.update(SftpIngestionLog, savedLog.id, {
              validReadingCount: Math.max(0, rowResult.validRows - extraAnomalies.total),
              anomalyCount: rowResult.invalidRows + extraAnomalies.total,
              criticalAnomalyCount: rowResult.severityCounts[AnomalySeverity.CRITICAL] + extraAnomalies.bySeverity[AnomalySeverity.CRITICAL],
              highAnomalyCount: rowResult.severityCounts[AnomalySeverity.HIGH] + extraAnomalies.bySeverity[AnomalySeverity.HIGH],
              mediumAnomalyCount: rowResult.severityCounts[AnomalySeverity.MEDIUM] + extraAnomalies.bySeverity[AnomalySeverity.MEDIUM],
              lowAnomalyCount: rowResult.severityCounts[AnomalySeverity.LOW] + extraAnomalies.bySeverity[AnomalySeverity.LOW],
            });
          }
        }

        return savedLog;
      });
    } catch (err) {
      // Anything the database still refuses rolls the whole import back (the log row included). Leaving it at that would make the file
      // invisible — no row anywhere, retried every night — so the failure itself is recorded, and the caller moves the file to failed/.
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Import of "${fileName}" failed and was rolled back: ${message}`);
      return this.failFile(base, fileChecksumSha256, [`The import was rolled back: ${message}`], [], rowResult.totalRows, 0, rowResult.totalRows, rowResult.severityCounts, raw.payloadId);
    }

    const processingCompletedAt = new Date();
    const processingDurationMs = processingCompletedAt.getTime() - processingStartedAt.getTime();

    const resolvedPropertyId = resolvedPropertyIds.size === 1 ? [...resolvedPropertyIds][0] : null;
    const resolvedCommunityId = resolvedCommunityIds.size === 1 ? [...resolvedCommunityIds][0] : null;

    await this.ingestionLogs.update(saved.id, {
      processingCompletedAt,
      processingDurationMs,
      // The relation is given by its id alone, which is all `update()` needs. (Cast to the whole entity — as this once was — TypeScript reads every relation of that entity as part of the update, and no longer compiles.)
      ...(resolvedPropertyId ? { property: { id: resolvedPropertyId } } : {}),
      ...(resolvedCommunityId ? { community: { id: resolvedCommunityId } } : {}),
    });

    const rowsInserted = rows.length - duplicateReadingCount;

    if (raw.payloadId && this.rawPayloads) {
      await this.rawPayloads
        .finish({ id: raw.payloadId } as never, {
          status: rowResult.invalidRows + checkFlagged > 0 || conflictCount > 0 ? BatchStatus.PARTIAL : BatchStatus.PROCESSED,
          rowsReceived: rows.length,
          readingsInserted: rowsInserted,
          readingsDuplicate: duplicateReadingCount,
          readingsConflict: conflictCount,
          readingsAnomaly: rowResult.invalidRows + checkFlagged,
        })
        .catch((err) => this.logger.warn(`Could not close the raw payload record of "${fileName}": ${err instanceof Error ? err.message : String(err)}`));
    }

    this.logger.log(
      `Ingested "${fileName}" — log #${saved.id}, ${rowsInserted} reading(s) inserted ` +
      `(${Math.max(0, rowResult.validRows - checkFlagged)} clean, ${rowResult.invalidRows + checkFlagged} anomaly)` +
      `${duplicateReadingCount > 0 ? `, ${duplicateReadingCount} duplicate-reading row(s) skipped` : ''}, ${processingDurationMs}ms`,
    );

    return {
      outcome: 'success',
      success: true,
      fileId: saved.id,
      rowsInserted,
      duplicateReadingsSkipped: duplicateReadingCount,
    };
  }

  /** The delivery of a file whose content was already imported: its own `duplicate` row (no checksum — that is unique and belongs to the original), pointing at the original. */
  private async recordDuplicate(base: LogBase, existingFileId: number): Promise<SftpIngestionLog> {
    const processingCompletedAt = new Date();
    return this.ingestionLogs.save(
      this.ingestionLogs.create({
        ...base,
        fileChecksumSha256: null,
        existingFileId,
        fileStatus: SftpIngestionStatus.DUPLICATE,
        receivedMeterCount: 0,
        validReadingCount: 0,
        anomalyCount: 0,
        processingCompletedAt,
        processingDurationMs: processingCompletedAt.getTime() - (base.processingStartedAt as Date).getTime(),
      }),
    );
  }

  /** A file that could not be imported: a FAILED log row carrying why, and the result the caller turns into a move to failed/. */
  private async failFile(
    base: LogBase,
    fileChecksumSha256: string,
    fileErrors: string[],
    rowErrors: RowValidationError[],
    totalRows: number,
    validRows: number,
    invalidRows: number,
    severityCounts: Record<AnomalySeverity, number> | null,
    rawPayloadId: number | null = null,
  ): Promise<IngestValidationFailureResult> {
    const processingCompletedAt = new Date();
    if (rawPayloadId && this.rawPayloads) {
      await this.rawPayloads
        .finish({ id: rawPayloadId } as never, { status: BatchStatus.FAILED, errorMessage: clampText(fileErrors.join('; '), 1000), rowsReceived: totalRows })
        .catch(() => undefined);
    }
    const failedLog = await this.ingestionLogs.save(
      this.ingestionLogs.create({
        ...base,
        fileChecksumSha256,
        fileStatus: SftpIngestionStatus.FAILED,
        receivedMeterCount: totalRows,
        validReadingCount: 0,
        anomalyCount: invalidRows,
        criticalAnomalyCount: severityCounts?.[AnomalySeverity.CRITICAL] ?? 0,
        highAnomalyCount: severityCounts?.[AnomalySeverity.HIGH] ?? 0,
        mediumAnomalyCount: severityCounts?.[AnomalySeverity.MEDIUM] ?? 0,
        lowAnomalyCount: severityCounts?.[AnomalySeverity.LOW] ?? 0,
        errorMessage: clampText(fileErrors.join('; '), 2000),
        processingCompletedAt,
        processingDurationMs: processingCompletedAt.getTime() - (base.processingStartedAt as Date).getTime(),
      }),
    );

    return {
      outcome: 'validation_failure',
      success: false,
      fileName: base.fileName as string,
      fileId: failedLog.id,
      fileErrors,
      rowErrors,
      totalRows,
      validRows,
      invalidRows,
    };
  }

  /** Keeps the received bytes in the raw payload store and returns the legacy source / payload ids to stamp on the readings. Never throws: a registry or
   *  storage problem must not stop an SFTP import that worked before this existed. */
  private async storeRawPayload(localPath: string, fileName: string): Promise<{ sourceId: number | null; payloadId: number | null }> {
    if (!this.rawPayloads || !this.legacySource) return { sourceId: null, payloadId: null };
    try {
      const source = await this.legacySource.get();
      if (!source) return { sourceId: null, payloadId: null };
      const content = await readFile(localPath);
      const contentType = fileName.toLowerCase().endsWith('.xlsx') ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv';
      const recorded = await this.rawPayloads.record(source, null, { batchKey: fileName, content, contentType, fileName, receivedAt: new Date(), sourceRefs: { transport: 'sftp' } });
      return { sourceId: source.id, payloadId: recorded.payload.id };
    } catch (err) {
      this.logger.warn(`The raw payload of "${fileName}" could not be stored: ${err instanceof Error ? err.message : String(err)}`);
      return { sourceId: null, payloadId: null };
    }
  }

  private hashFile(localPath: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const hash = createHash(HASH_ALGORITHM);
      createReadStream(localPath)
        .on('error', reject)
        .on('data', (chunk) => hash.update(chunk))
        .on('end', () => resolve(hash.digest(HEX_ENCODING)));
    });
  }
}
