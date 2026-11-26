import { Injectable, Logger } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { Community } from '../community/entities/community.entity';
import { unitOnDate } from '../meter/meter-mapping.rules';
import { Property } from '../property/entities/property.entity';
import { MeterHierarchyResolverService, ResolvedMeterHierarchy } from '../sftp/meter-hierarchy-resolver.service';
import { MeterReading, ReadingAnomalyCode, ReadingApprovalStatus, ReadingValidationStatus } from '../sftp/entities/meter-reading.entity';
import { SftpIngestionLog } from '../sftp/entities/sftp-ingestion-log.entity';
import { ReadingCheckContextService } from '../sftp/reading-check-context.service';
import { evaluateReading, HistoricReading, ReadingCheckFinding } from '../sftp/reading-checks';
import { ANOMALY_MESSAGE_MAX_LENGTH, clampText, formatReadingValue, isValidIsoDate, METER_ID_MAX_LENGTH, parseReadingNumber, UNIT_LABEL_MAX_LENGTH } from '../sftp/reading-values.util';
import { AnomalySeverity, RowValidationError, RowValidationResult, ValidationService } from '../sftp/validation.service';
import { SubMeter } from '../meter/entities/sub-meter.entity';
import { Unit } from '../unit/entities/unit.entity';
import { MYSQL_ERROR_CODE } from '../../common/constants/database.constants';
import { todayInBusinessZone } from '../../common/utils/business-date.util';
import { ReadingConflict } from './entities/reading-conflict.entity';
import { ReadingRawPayload } from './entities/reading-raw-payload.entity';
import { ReadingSource } from './entities/reading-source.entity';

/** Maps a row-level validation failure to the stored anomaly code (unchanged from the SFTP implementation this was extracted from). */
export function toAnomalyCode(error: RowValidationError): ReadingAnomalyCode {
  switch (error.field) {
    case 'meter_id':
      return ReadingAnomalyCode.MISSING_METER_ID;
    case 'reading_date':
      return ReadingAnomalyCode.MISSING_READING_DATE;
    case 'unit':
      return ReadingAnomalyCode.MISSING_UNIT;
    case 'reading_value':
      if (error.rule === 'NOT_NUMERIC' || error.rule === 'OUT_OF_RANGE' || error.message === 'reading_value must be numeric') return ReadingAnomalyCode.NON_NUMERIC_READING_VALUE;
      if (error.rule === 'NEGATIVE' || error.message === 'Value cannot be negative') return ReadingAnomalyCode.NEGATIVE_READING_VALUE;
      return ReadingAnomalyCode.MISSING_READING_VALUE;
    default:
      return ReadingAnomalyCode.MISSING_READING_VALUE;
  }
}

/** The result of the work that happens BEFORE the transaction: validation verdicts and the meters resolved. */
export interface PreparedIngest {
  rows: Record<string, string>[];
  rowResult: RowValidationResult;
  worstErrorByRow: Map<number, RowValidationError>;
  hierarchyByMeterId: Map<string, ResolvedMeterHierarchy>;
}

export interface CoreTrace {
  sourceId?: number | null;
  rawPayloadId?: number | null;
  /** Per input row: where it came from in the payload (`row 12`, `record 3`). */
  rowRefs?: Array<string | null>;
  /** Per input row: the time of day the source reported, when it did. */
  observedAt?: Array<string | null>;
}

export interface PersistInput {
  prepared: PreparedIngest;
  /** A row with no readable date is dated with this (the date the file is for, else the processing day). */
  fallbackDate: string;
  processingStartedAt: Date;
  /** Only for log messages. */
  fileName: string;
  /** The saved legacy SFTP log row this batch belongs to, when it came through the SFTP path. */
  sourceFile?: SftpIngestionLog | null;
  trace?: CoreTrace;
}

export interface PersistOutcome {
  /** Every row skipped because that meter and day already had a reading (conflicts included — exactly what the file-level counter always counted). */
  duplicateReadingCount: number;
  /** Of those, the ones that arrived with a DIFFERENT value and were quarantined for review (decision D8). */
  conflictCount: number;
  /** Readings the automatic checks flagged although row-by-row validation passed them. */
  checkFlagged: number;
  extraAnomalies: { total: number; bySeverity: Record<AnomalySeverity, number> };
  resolvedPropertyIds: Set<number>;
  resolvedCommunityIds: Set<number>;
}

interface PendingConflict {
  pairKey: string;
  subMeterId: number;
  meterCode: string;
  readingDate: string;
  existingReadingId: number | null;
  existingValue: string | null;
  incomingValue: string;
  unit: string | null;
  rowRef: string | null;
}

/**
 * Is the incoming value the one already stored? Two values compare at the 4 decimals the column holds. A side that has NO number is not "nothing to
 * compare": the stored reading of an invalid cell is NULL, and a real value arriving for that meter and day must be reviewed (decision D8), not swallowed
 * as a duplicate. Both sides without a number is the one case that is the same (nothing differs).
 */
const sameValue = (a: string | null | undefined, b: string | null | undefined): boolean => {
  const aMissing = a === null || a === undefined || Number.isNaN(Number(a));
  const bMissing = b === null || b === undefined || Number.isNaN(Number(b));
  if (aMissing || bMissing) return aMissing && bMissing;
  return Number(a).toFixed(4) === Number(b).toFixed(4);
};

/**
 * The source-independent heart of meter reading ingestion, extracted unchanged from the SFTP implementation: row validation verdicts, history-aware meter
 * resolution, the automatic checks (VAL-007 … VAL-011), reading-level duplicate handling, clean = auto-approved / anomaly = pending, and the insert.
 * Every source — the legacy SFTP files, an API page, a webhook delivery, MQTT messages — reaches it as canonical rows (`meter_id`, `reading_date`,
 * `reading_value`, `unit`, all text), so nothing here knows where a reading came from.
 *
 * Two steps because the original resolved the meters BEFORE opening its transaction (a second connection): `prepare` (no transaction), `persist` (inside the
 * caller's transaction, which also owns the batch / log row and its counters).
 */
@Injectable()
export class ReadingIngestionCoreService {
  private readonly logger = new Logger(ReadingIngestionCoreService.name);

  constructor(
    private readonly validation: ValidationService,
    private readonly hierarchyResolver: MeterHierarchyResolverService,
    private readonly checks: ReadingCheckContextService,
  ) {}

  /** Row validation (unless the caller already did it) and meter resolution. */
  async prepare(rows: Record<string, string>[], rowResult?: RowValidationResult): Promise<PreparedIngest> {
    const result = rowResult ?? (await this.validation.validateRows(rows));
    const worstErrorByRow = this.validation.getWorstErrorPerRow(result.errors);
    const distinctMeterIds = Array.from(new Set(rows.map((row) => row.meter_id?.trim()).filter((id): id is string => !!id)));
    const hierarchyByMeterId = await this.hierarchyResolver.resolveBatch(distinctMeterIds);
    return { rows, rowResult: result, worstErrorByRow, hierarchyByMeterId };
  }

  async persist(manager: EntityManager, input: PersistInput): Promise<PersistOutcome> {
    const { prepared, fallbackDate, processingStartedAt, fileName, sourceFile, trace } = input;
    const { rows, worstErrorByRow, hierarchyByMeterId } = prepared;

    const resolvedPropertyIds = new Set<number>();
    const resolvedCommunityIds = new Set<number>();
    let duplicateReadingCount = 0;
    const extraAnomalies = {
      total: 0,
      bySeverity: { [AnomalySeverity.CRITICAL]: 0, [AnomalySeverity.HIGH]: 0, [AnomalySeverity.MEDIUM]: 0, [AnomalySeverity.LOW]: 0 } as Record<AnomalySeverity, number>,
    };
    const outcome: PersistOutcome = { duplicateReadingCount: 0, conflictCount: 0, checkFlagged: 0, extraAnomalies, resolvedPropertyIds, resolvedCommunityIds };
    if (rows.length === 0) return outcome;

    // Reading-level duplicate check (defense in depth alongside the DB unique constraint on meter_readings(sub_meter_id, reading_date)): for every row that
    // resolved to a real subMeter, skip it if a reading already exists for that (subMeterId, readingDate) pair — from a prior batch or earlier in this one.
    // Soft-deleted readings count too: they still occupy the unique key. Rows that did not resolve to a subMeter are untouched by this check.
    const candidateSubMeterIds = new Set<number>();
    for (const row of rows) {
      const meterId = row.meter_id?.trim();
      const hierarchy = meterId ? hierarchyByMeterId.get(meterId) : undefined;
      if (hierarchy) candidateSubMeterIds.add(hierarchy.subMeterId);
    }

    const existingByPair = new Map<string, { id: number | null; value: string | null; deleted: boolean }>();
    if (candidateSubMeterIds.size > 0) {
      const existingReadings = await manager
        .getRepository(MeterReading)
        .createQueryBuilder('mr')
        .withDeleted()
        .select('mr.sub_meter_id', 'subMeterId')
        // A string, exactly as the row's own reading_date is: the raw DATE column comes back as a JS Date, which never equals the key below.
        .addSelect("DATE_FORMAT(mr.reading_date, '%Y-%m-%d')", 'readingDate')
        .addSelect('mr.id', 'id')
        .addSelect('mr.reading_value', 'readingValue')
        .addSelect('mr.deleted_at', 'deletedAt')
        .where('mr.sub_meter_id IN (:...subMeterIds)', { subMeterIds: [...candidateSubMeterIds] })
        .getRawMany<{ subMeterId: number; readingDate: string; id?: number; readingValue?: string | null; deletedAt?: Date | null }>();
      for (const r of existingReadings) {
        existingByPair.set(`${r.subMeterId}::${r.readingDate}`, { id: r.id ?? null, value: r.readingValue ?? null, deleted: !!r.deletedAt });
      }
    }

    const readingEntities: MeterReading[] = [];
    const entityPairKeys: string[] = [];
    /** The INPUT row each entity came from (rows skipped as duplicates leave gaps): trace refs are indexed by input row, not by entity. */
    const entityRowIndex: number[] = [];
    const pendingConflicts: PendingConflict[] = [];
    const inBatch = new Map<string, { value: string | null; index: number }>();

    // What the automatic checks compare each reading with: the limits, and each meter's accepted readings from before the dates in this batch.
    const today = todayInBusinessZone();
    const checkSettings = await this.checks.loadSettings();
    const fileDates = rows.map((r) => (isValidIsoDate(r.reading_date?.trim() ?? '') ? (r.reading_date as string).trim() : fallbackDate)).sort();
    const histories = await this.checks.loadHistories(manager, [...candidateSubMeterIds], fileDates[0]);

    rows.forEach((row, index) => {
      const meterId = row.meter_id?.trim() ?? '';
      const hierarchy = meterId ? hierarchyByMeterId.get(meterId) : undefined;

      const rawDate = row.reading_date?.trim() ?? '';
      const resolvedReadingDate = isValidIsoDate(rawDate) ? rawDate : fallbackDate;
      // Only a value the DECIMAL(14,4) column can hold is stored; anything else (text, an out-of-range number) is kept as NULL and reported through the
      // anomaly below — a cell the database would reject must never abort the whole batch.
      const parsedValue = parseReadingNumber(row.reading_value);

      if (hierarchy) {
        const pairKey = `${hierarchy.subMeterId}::${resolvedReadingDate}`;
        const stored = existingByPair.get(pairKey);
        const earlier = inBatch.get(pairKey);
        if (stored || earlier) {
          // Already have a reading for this sub-meter + date — skip without overwriting and without inserting a second row. Never a "winner" or a merge:
          // the same value is an idempotent duplicate; a DIFFERENT value is quarantined as a conflict for review (decision D8).
          duplicateReadingCount += 1;
          if (parsedValue.ok) {
            const incoming = formatReadingValue(parsedValue.value);
            const existingValue = stored ? stored.value : earlier ? earlier.value : null;
            if (!(stored?.deleted) && !sameValue(existingValue, incoming)) {
              pendingConflicts.push({
                pairKey,
                subMeterId: hierarchy.subMeterId,
                meterCode: clampText(meterId, METER_ID_MAX_LENGTH),
                readingDate: resolvedReadingDate,
                existingReadingId: stored ? stored.id : null,
                existingValue,
                incomingValue: incoming,
                unit: clampText(row.unit?.trim(), UNIT_LABEL_MAX_LENGTH) || null,
                rowRef: trace?.rowRefs?.[index] ?? null,
              });
            }
          }
          return;
        }
        // Track within this batch too, so two rows in the same file for the same sub-meter + date don't both insert.
        inBatch.set(pairKey, { value: parsedValue.ok ? formatReadingValue(parsedValue.value) : null, index });

        resolvedPropertyIds.add(hierarchy.propertyId);
        resolvedCommunityIds.add(hierarchy.communityId);
      }

      const worstError = worstErrorByRow.get(index + 1);

      // The unit is the one the meter measured ON THE READING'S DATE (its assignment history), not merely its current one.
      const unitOnTheDay = hierarchy ? unitOnDate(hierarchy.assignments ?? [], resolvedReadingDate, hierarchy.unitId) : null;

      // The row-level validation has the first word (malformed data); a row that passes it is compared with the meter's own history and mapping.
      let finding: ReadingCheckFinding | null = null;
      if (!worstError) {
        const history: HistoricReading[] = hierarchy ? (histories.get(hierarchy.subMeterId) ?? []).filter((h) => h.date < resolvedReadingDate) : [];
        finding = evaluateReading({
          meterCode: meterId,
          readingDate: resolvedReadingDate,
          value: parsedValue.ok ? parsedValue.value : null,
          known: !!hierarchy,
          mapped: unitOnTheDay !== null,
          history,
          commissioning: hierarchy?.commissioning ?? null,
          today,
          settings: checkSettings,
        });
      }
      const anomaly = worstError
        ? { code: toAnomalyCode(worstError), severity: worstError.severity, message: clampText(worstError.message, ANOMALY_MESSAGE_MAX_LENGTH) }
        : finding
          ? { code: finding.code, severity: finding.severity, message: clampText(finding.message, ANOMALY_MESSAGE_MAX_LENGTH) }
          : null;
      if (finding) {
        extraAnomalies.total += 1;
        extraAnomalies.bySeverity[finding.severity] += 1;
      }
      const validationStatus = anomaly ? ReadingValidationStatus.ANOMALY : ReadingValidationStatus.CLEAN;
      const isAutoApproved = !anomaly;

      // a CLEAN reading becomes part of the meter's history for the later rows of this same batch (a batch may carry several days)
      if (!anomaly && hierarchy && parsedValue.ok) {
        const list = histories.get(hierarchy.subMeterId) ?? [];
        list.push({ date: resolvedReadingDate, value: parsedValue.value });
        list.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
        histories.set(hierarchy.subMeterId, list);
      }

      const observed = trace?.observedAt?.[index];
      readingEntities.push(
        manager.create(MeterReading, {
          meterId: clampText(meterId, METER_ID_MAX_LENGTH),
          readingDate: resolvedReadingDate,
          readingValue: parsedValue.ok ? formatReadingValue(parsedValue.value) : null,
          unit: clampText(row.unit?.trim(), UNIT_LABEL_MAX_LENGTH) || null,
          validationStatus,
          anomalyCode: anomaly?.code ?? null,
          anomalySeverity: anomaly?.severity ?? null,
          anomalyMessage: anomaly?.message ?? null,
          approvalStatus: isAutoApproved ? ReadingApprovalStatus.APPROVED : ReadingApprovalStatus.PENDING,
          approvedAt: isAutoApproved ? processingStartedAt : null,
          approvedBy: isAutoApproved ? 'SYSTEM' : null,
          sourceFile: sourceFile ?? null,
          source: trace?.sourceId ? ({ id: trace.sourceId } as ReadingSource) : null,
          rawPayload: trace?.rawPayloadId ? ({ id: trace.rawPayloadId } as ReadingRawPayload) : null,
          sourceRowRef: trace?.rowRefs?.[index] ? clampText(trace.rowRefs[index] as string, 100) : null,
          observedAt: observed ? new Date(observed) : null,
          subMeter: hierarchy ? ({ id: hierarchy.subMeterId } as SubMeter) : null,
          propertyUnit: unitOnTheDay ? ({ id: unitOnTheDay } as Unit) : null,
          property: hierarchy ? ({ id: hierarchy.propertyId } as Property) : null,
          community: hierarchy ? ({ id: hierarchy.communityId } as Community) : null,
        }),
      );
      entityPairKeys.push(hierarchy ? `${hierarchy.subMeterId}::${resolvedReadingDate}` : '');
      entityRowIndex.push(index);
    });

    if (readingEntities.length > 0) {
      try {
        await manager.save(MeterReading, readingEntities);
      } catch (err) {
        if (!this.isDuplicateKeyError(err)) throw err;
        // The pre-query above is a best-effort check, not a lock — a concurrent ingestion run for the same sub-meter + reading date can still race past it and
        // reach this bulk insert first. The DB's own UNIQUE(sub_meter_id, reading_date) is the real backstop and rejects the whole bulk statement; falling
        // back to one-row-at-a-time here (only on this rare path) lets every genuinely-new row still insert — only the row(s) that lost the race are skipped,
        // exactly like a pre-detected duplicate.
        this.logger.warn(`Bulk insert hit a duplicate-key conflict for "${fileName}" (concurrent ingestion race) — retrying ${readingEntities.length} row(s) individually so non-conflicting rows still insert`);
        for (let i = 0; i < readingEntities.length; i++) {
          const entity = readingEntities[i];
          try {
            await manager.save(MeterReading, entity);
          } catch (rowErr) {
            if (!this.isDuplicateKeyError(rowErr)) throw rowErr;
            duplicateReadingCount += 1;
            await this.noteRaceConflict(manager, entity, entityPairKeys[i], trace?.rowRefs?.[entityRowIndex[i]] ?? null, pendingConflicts);
          }
        }
      }
    }

    outcome.conflictCount = await this.saveConflicts(manager, pendingConflicts, readingEntities, entityPairKeys, trace, sourceFile ?? null);
    outcome.duplicateReadingCount = duplicateReadingCount;
    outcome.checkFlagged = extraAnomalies.total;
    return outcome;
  }

  /** A row that lost an insert race: compare it with the reading that won, so a different value is still quarantined. Never throws. */
  private async noteRaceConflict(manager: EntityManager, entity: MeterReading, pairKey: string, rowRef: string | null, pending: PendingConflict[]): Promise<void> {
    try {
      if (!pairKey || entity.readingValue === null || entity.readingValue === undefined || !entity.subMeter) return;
      // A plain SELECT would read this transaction's snapshot (REPEATABLE READ), which does not contain a reading the winner committed after it began: the
      // loser's value would be dropped without a trace. A shared-lock read is a CURRENT read, so it sees the winner.
      const winner = await manager
        .getRepository(MeterReading)
        .createQueryBuilder('mr')
        .withDeleted()
        .setLock('pessimistic_read')
        .where('mr.sub_meter_id = :subMeterId AND mr.reading_date = :readingDate', { subMeterId: entity.subMeter.id, readingDate: entity.readingDate })
        .getOne();
      if (winner && (winner.deletedAt || sameValue(winner.readingValue, entity.readingValue))) return;
      // Even if the winner cannot be read, the value is quarantined (with no known stored value) rather than lost: a reviewer can see it.
      pending.push({
        pairKey,
        subMeterId: entity.subMeter.id,
        meterCode: entity.meterId,
        readingDate: entity.readingDate,
        existingReadingId: winner ? winner.id : null,
        existingValue: winner ? (winner.readingValue ?? null) : null,
        incomingValue: entity.readingValue,
        unit: entity.unit ?? null,
        rowRef,
      });
    } catch (err) {
      this.logger.warn(`Could not compare a duplicate-key loser with the stored reading: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Stores the quarantined values (idempotently: the same conflicting value delivered again adds nothing) and returns how many were NEW. */
  private async saveConflicts(
    manager: EntityManager,
    pending: PendingConflict[],
    saved: MeterReading[],
    pairKeys: string[],
    trace: CoreTrace | undefined,
    sourceFile: SftpIngestionLog | null,
  ): Promise<number> {
    if (pending.length === 0) return 0;
    // an "existing" reading that was inserted earlier in this same batch has its id only now
    const idByPair = new Map<string, number>();
    saved.forEach((entity, i) => {
      if (pairKeys[i] && entity.id) idByPair.set(pairKeys[i], entity.id);
    });
    let created = 0;
    for (const c of pending) {
      const existingId = c.existingReadingId ?? idByPair.get(c.pairKey) ?? null;
      try {
        const result = await manager
          .getRepository(ReadingConflict)
          .createQueryBuilder()
          .insert()
          .into(ReadingConflict)
          .values({
            subMeter: { id: c.subMeterId } as SubMeter,
            meterCode: c.meterCode,
            readingDate: c.readingDate,
            existingReading: existingId ? ({ id: existingId } as MeterReading) : null,
            existingValue: c.existingValue,
            incomingValue: c.incomingValue,
            incomingUnit: c.unit,
            incomingRowRef: c.rowRef ? clampText(c.rowRef, 100) : null,
            source: trace?.sourceId ? ({ id: trace.sourceId } as ReadingSource) : null,
            rawPayload: trace?.rawPayloadId ? ({ id: trace.rawPayloadId } as ReadingRawPayload) : null,
            sourceFileId: sourceFile?.id ?? null,
          } as never)
          .orIgnore()
          .execute();
        created += result.raw?.affectedRows ?? (result.identifiers.length > 0 ? 1 : 0);
      } catch (err) {
        // Quarantining is a record ABOUT a skipped value: failing to write it must never roll back the readings of the whole batch.
        this.logger.error(`Could not quarantine the conflicting value ${c.incomingValue} for ${c.meterCode} on ${c.readingDate}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return created;
  }

  // Same idiom as MeterService's toCommitFailure/toDuplicateKeyException — MySQL's ER_DUP_ENTRY, recognized either by TypeORM's wrapped driver error code or by its message text.
  isDuplicateKeyError(err: unknown): boolean {
    const message = err instanceof Error ? err.message : String(err);
    return /duplicate entry/i.test(message) || (err as { code?: string })?.code === MYSQL_ERROR_CODE.DUP_ENTRY;
  }
}
