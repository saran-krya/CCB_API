import { Injectable, Logger } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { Community } from '../community/entities/community.entity';
import { replacedOnOrBefore, unitOnDate } from '../meter/meter-mapping.rules';
import { findBilledReadings, ReadingBillingKey } from '../meter/meter-reading-billing';
import { Property } from '../property/entities/property.entity';
import { MeterHierarchyResolverService, ResolvedMeterHierarchy } from '../sftp/meter-hierarchy-resolver.service';
import { MeterReading, ReadingAnomalyCode, ReadingApprovalStatus, ReadingValidationStatus } from '../sftp/entities/meter-reading.entity';
import { SftpIngestionLog } from '../sftp/entities/sftp-ingestion-log.entity';
import { ReadingCheckContextService } from '../sftp/reading-check-context.service';
import { evaluateReadingChecks, FINDING_WEIGHTS, HistoricReading, ReadingCheckFinding } from '../sftp/reading-checks';
import { assessRisk } from '../sftp/reading-risk';
import { MeterReadingFinding } from './entities/meter-reading-finding.entity';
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
  /** The communities / properties the source is set up to deliver for (its expectation scope). A meter outside them is flagged VAL-016; absent or empty = no scope. */
  scope?: { communityIds: number[]; propertyIds: number[] } | null;
}

/** The identity of an unlinked reading for the purpose of "the same one again": the meter identifier as received, the day and the value at the 4 decimals the column holds. */
const heldKey = (meterId: string, date: string, value: string | number): string => `${meterId}::${date}::${Number(value).toFixed(4)}`;

/** Why a meter lies outside the source's scope, or null when it is inside (or the source has no scope). */
export function outOfScopeMessage(scope: CoreTrace['scope'], meterCode: string, hierarchy: Pick<ResolvedMeterHierarchy, 'propertyId' | 'communityId'> | undefined): string | null {
  if (!scope || !hierarchy) return null;
  const hasCommunities = scope.communityIds.length > 0;
  const hasProperties = scope.propertyIds.length > 0;
  if (!hasCommunities && !hasProperties) return null;
  const inside = (hasProperties && scope.propertyIds.includes(hierarchy.propertyId)) || (hasCommunities && scope.communityIds.includes(hierarchy.communityId));
  return inside
    ? null
    : `Meter ${meterCode} belongs to property ${hierarchy.propertyId} (community ${hierarchy.communityId}), outside the communities and properties this source is set up for — the identifier may be mapped to the wrong meter`;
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
  /** Readings held back because their meter lies outside the source's scope: stored UNLINKED (no meter, no unit, no property), waiting for a person — nothing is billed from them. */
  quarantinedCount: number;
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
    const outcome: PersistOutcome = { quarantinedCount: 0, duplicateReadingCount: 0, conflictCount: 0, checkFlagged: 0, extraAnomalies, resolvedPropertyIds, resolvedCommunityIds };
    let quarantinedCount = 0;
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
    // The unlinked readings this source already holds for the meters and days of this batch: a reading that will be stored unlinked is still a reading a source may deliver again (an
    // overlapping pull, a re-sent file), and the same one held twice is a duplicate like any other.
    const heldBefore = await this.loadHeldUnlinked(manager, rows, hierarchyByMeterId, trace);
    const heldInBatch = new Set<string>();

    // What the automatic checks compare each reading with: the limits, and each meter's accepted readings from before the dates in this batch.
    const today = todayInBusinessZone();
    const checkSettings = await this.checks.loadSettings();
    const fileDates = rows.map((r) => (isValidIsoDate(r.reading_date?.trim() ?? '') ? (r.reading_date as string).trim() : fallbackDate)).sort();
    const histories = await this.checks.loadHistories(manager, [...candidateSubMeterIds], fileDates[0]);
    const riskSettings = await this.checks.loadRiskSettings();
    const eventsByMeter = await this.checks.loadVerifiedEvents(manager, [...candidateSubMeterIds]);

    // Which of this batch's readings fall inside a period an issued bill already covers (VAL-013): one query for the whole batch, keyed by the row's position.
    const billingKeys: ReadingBillingKey[] = [];
    rows.forEach((row, index) => {
      const hierarchy = row.meter_id?.trim() ? hierarchyByMeterId.get(row.meter_id.trim()) : undefined;
      if (!hierarchy) return;
      const date = isValidIsoDate(row.reading_date?.trim() ?? '') ? (row.reading_date as string).trim() : fallbackDate;
      const unitId = unitOnDate(hierarchy.assignments ?? [], date, hierarchy.unitId);
      if (unitId !== null) billingKeys.push({ id: index, unitId, readingDate: date });
    });
    const billedByRow = billingKeys.length > 0 ? await findBilledReadings(manager, billingKeys) : new Map<number, { billReference: string | null; periodStart: string; periodEnd: string }>();
    /** The findings of each saved reading, in the order the entities are saved (stored in `meter_reading_findings` once the readings have ids). */
    const entityFindings: ReadingCheckFinding[][] = [];

    rows.forEach((row, index) => {
      const meterId = row.meter_id?.trim() ?? '';
      const hierarchy = meterId ? hierarchyByMeterId.get(meterId) : undefined;

      const rawDate = row.reading_date?.trim() ?? '';
      const resolvedReadingDate = isValidIsoDate(rawDate) ? rawDate : fallbackDate;
      // Only a value the DECIMAL(14,4) column can hold is stored; anything else (text, an out-of-range number) is kept as NULL and reported through the
      // anomaly below — a cell the database would reject must never abort the whole batch.
      const parsedValue = parseReadingNumber(row.reading_value);

      // A meter outside the communities / properties this source is set up for is NEVER linked: the source is probably mapped to the wrong meter, and a reading linked to it would be
      // approved, flagged or billed as that meter's own. It is held unlinked (like a reading of an unknown meter) for a person to decide, and the same one is never held twice.
      const outOfScope = hierarchy ? outOfScopeMessage(trace?.scope, meterId, hierarchy) : null;
      if (trace?.sourceId && meterId && isValidIsoDate(rawDate) && parsedValue.ok && (!hierarchy || outOfScope)) {
        const key = heldKey(meterId, resolvedReadingDate, parsedValue.value);
        if (heldBefore.has(key) || heldInBatch.has(key)) {
          duplicateReadingCount += 1;
          return;
        }
        heldInBatch.add(key);
      }
      if (hierarchy && outOfScope) {
        const held: ReadingCheckFinding = { code: ReadingAnomalyCode.OUT_OF_SCOPE_METER, severity: AnomalySeverity.MEDIUM, message: clampText(outOfScope, ANOMALY_MESSAGE_MAX_LENGTH), points: FINDING_WEIGHTS[ReadingAnomalyCode.OUT_OF_SCOPE_METER].points, blocking: true };
        const rowError = worstErrorByRow.get(index + 1);
        const heldFindings: ReadingCheckFinding[] = [held];
        if (rowError) {
          const code = toAnomalyCode(rowError);
          heldFindings.push({ code, severity: rowError.severity, message: clampText(rowError.message, ANOMALY_MESSAGE_MAX_LENGTH), points: FINDING_WEIGHTS[code].points, blocking: FINDING_WEIGHTS[code].blocking });
        }
        const heldAssessment = assessRisk(heldFindings, riskSettings);
        readingEntities.push(
          manager.create(MeterReading, {
            meterId: clampText(meterId, METER_ID_MAX_LENGTH),
            readingDate: resolvedReadingDate,
            readingValue: parsedValue.ok ? formatReadingValue(parsedValue.value) : null,
            unit: clampText(row.unit?.trim(), UNIT_LABEL_MAX_LENGTH) || null,
            validationStatus: ReadingValidationStatus.ANOMALY,
            anomalyCode: held.code,
            anomalySeverity: held.severity,
            anomalyMessage: held.message,
            riskScore: heldAssessment.score,
            riskLevel: heldAssessment.level,
            // never auto-approved (the finding is blocking): a person decides, after the source's scope or its identifier is corrected
            approvalStatus: ReadingApprovalStatus.PENDING,
            approvedAt: null,
            approvedBy: null,
            reviewNote: null,
            sourceFile: sourceFile ?? null,
            source: trace?.sourceId ? ({ id: trace.sourceId } as ReadingSource) : null,
            rawPayload: trace?.rawPayloadId ? ({ id: trace.rawPayloadId } as ReadingRawPayload) : null,
            sourceRowRef: trace?.rowRefs?.[index] ? clampText(trace.rowRefs[index] as string, 100) : null,
            observedAt: trace?.observedAt?.[index] ? new Date(trace.observedAt[index] as string) : null,
            subMeter: null,
            propertyUnit: null,
            property: null,
            community: null,
          }),
        );
        entityPairKeys.push('');
        entityRowIndex.push(index);
        entityFindings.push(heldFindings);
        quarantinedCount += 1;
        extraAnomalies.total += 1;
        extraAnomalies.bySeverity[held.severity] += 1;
        return;
      }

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

      // The row-level validation has the first word (malformed data); a row that passes it is compared with the meter's own history and mapping — every check that applies is
      // reported (a reading can be both a spike AND in a billed period), each with its risk points.
      let findings: ReadingCheckFinding[] = [];
      if (worstError) {
        const code = toAnomalyCode(worstError);
        findings = [{ code, severity: worstError.severity, message: clampText(worstError.message, ANOMALY_MESSAGE_MAX_LENGTH), points: FINDING_WEIGHTS[code].points, blocking: FINDING_WEIGHTS[code].blocking }];
      } else {
        const history: HistoricReading[] = hierarchy ? (histories.get(hierarchy.subMeterId) ?? []).filter((h) => h.date < resolvedReadingDate) : [];
        findings = evaluateReadingChecks({
          meterCode: meterId,
          readingDate: resolvedReadingDate,
          value: parsedValue.ok ? parsedValue.value : null,
          known: !!hierarchy,
          mapped: unitOnTheDay !== null,
          history,
          commissioning: hierarchy?.commissioning ?? null,
          today,
          settings: checkSettings,
          events: hierarchy ? (eventsByMeter.get(hierarchy.subMeterId) ?? []).filter((e) => e.eventDate <= resolvedReadingDate) : [],
          replacedOn: hierarchy && unitOnTheDay === null ? replacedOnOrBefore(hierarchy.assignments ?? [], resolvedReadingDate) : null,
          billed: billedByRow.get(index) ?? null,
          meterUnitOfMeasure: hierarchy?.unitOfMeasure ?? null,
          readingUnit: row.unit?.trim() || null,
          outOfScope: outOfScopeMessage(trace?.scope, meterId, hierarchy),
        });
      }
      const finding: ReadingCheckFinding | null = findings[0] ?? null;
      const assessment = assessRisk(findings, riskSettings);
      const anomaly = finding ? { code: finding.code, severity: finding.severity, message: clampText(finding.message, ANOMALY_MESSAGE_MAX_LENGTH) } : null;
      if (finding && !worstError) {
        extraAnomalies.total += 1;
        extraAnomalies.bySeverity[finding.severity] += 1;
      }
      const validationStatus = anomaly ? ReadingValidationStatus.ANOMALY : ReadingValidationStatus.CLEAN;
      // a reading with no finding is approved by the system, as it always was; one WITH findings only when none is blocking and its risk is within the administrator's limit
      const isAutoApproved = assessment.autoApprove;

      // an ACCEPTED reading becomes part of the meter's history for the later rows of this same batch (a batch may carry several days)
      if (isAutoApproved && hierarchy && parsedValue.ok && !worstError) {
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
          riskScore: assessment.score,
          riskLevel: assessment.level,
          approvalStatus: isAutoApproved ? ReadingApprovalStatus.APPROVED : ReadingApprovalStatus.PENDING,
          approvedAt: isAutoApproved ? processingStartedAt : null,
          approvedBy: isAutoApproved ? 'SYSTEM' : null,
          // a reading that carried findings and was still approved by the system says why, so nobody has to guess
          reviewNote: isAutoApproved && findings.length > 0 ? clampText(`Approved by the system: low risk (score ${assessment.score}, within the limit of ${riskSettings.autoApproveMaxScore}), no blocking finding`, 500) : null,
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
      entityFindings.push(findings);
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

    await this.saveFindings(manager, readingEntities, entityFindings);
    outcome.conflictCount = await this.saveConflicts(manager, pendingConflicts, readingEntities, entityPairKeys, trace, sourceFile ?? null);
    outcome.duplicateReadingCount = duplicateReadingCount;
    outcome.quarantinedCount = quarantinedCount;
    outcome.checkFlagged = extraAnomalies.total;
    return outcome;
  }

  /**
   * The unlinked readings (no meter) that `trace.sourceId` already holds for the meters and days of this batch, as `meter::date::value` keys. Only well-formed rows that are going to be stored unlinked are
   * looked up; soft-deleted ones count (a reviewer's decision stands). Nothing for the legacy SFTP path, which has no source id here.
   */
  private async loadHeldUnlinked(manager: EntityManager, rows: Record<string, string>[], hierarchyByMeterId: Map<string, ResolvedMeterHierarchy>, trace: CoreTrace | undefined): Promise<Set<string>> {
    const held = new Set<string>();
    const sourceId = trace?.sourceId;
    if (!sourceId) return held;
    const meterIds = new Set<string>();
    let first: string | null = null;
    let last: string | null = null;
    for (const row of rows) {
      const meterId = row.meter_id?.trim() ?? '';
      const date = row.reading_date?.trim() ?? '';
      if (!meterId || !isValidIsoDate(date) || !parseReadingNumber(row.reading_value).ok) continue;
      const hierarchy = hierarchyByMeterId.get(meterId);
      if (hierarchy && !outOfScopeMessage(trace?.scope, meterId, hierarchy)) continue; // it will be linked: the meter-and-day key is its duplicate check
      meterIds.add(meterId);
      if (first === null || date < first) first = date;
      if (last === null || date > last) last = date;
    }
    if (meterIds.size === 0 || first === null || last === null) return held;
    const ids = [...meterIds];
    for (let i = 0; i < ids.length; i += 500) {
      const found = await manager
        .getRepository(MeterReading)
        .createQueryBuilder('mr')
        .withDeleted()
        .select('mr.meter_id', 'meterId')
        .addSelect("DATE_FORMAT(mr.reading_date, '%Y-%m-%d')", 'readingDate')
        .addSelect('mr.reading_value', 'readingValue')
        .where('mr.source_id = :sourceId', { sourceId })
        .andWhere('mr.sub_meter_id IS NULL')
        .andWhere('mr.meter_id IN (:...ids)', { ids: ids.slice(i, i + 500) })
        .andWhere('mr.reading_date BETWEEN :first AND :last', { first, last })
        .getRawMany<{ meterId: string; readingDate: string; readingValue: string | null }>();
      for (const r of found) if (r.readingValue !== null && r.readingValue !== undefined) held.add(heldKey(r.meterId, r.readingDate, r.readingValue));
    }
    return held;
  }

  /**
   * Keeps EVERY finding of every saved reading (the reading itself holds only the worst in `anomaly_code`), so the reasons behind its risk score are never lost. A reading that lost an
   * insert race has no id and is skipped. Writing the explanation is never allowed to lose readings: a failure is logged and the batch still commits.
   */
  private async saveFindings(manager: EntityManager, saved: MeterReading[], findings: ReadingCheckFinding[][]): Promise<void> {
    const rows: Array<Partial<MeterReadingFinding>> = [];
    saved.forEach((reading, i) => {
      if (!reading.id) return;
      for (const f of findings[i] ?? []) {
        rows.push({ reading: { id: reading.id } as MeterReading, code: f.code, severity: f.severity, riskPoints: f.points, blocking: f.blocking, message: clampText(f.message, ANOMALY_MESSAGE_MAX_LENGTH), details: f.details ?? null });
      }
    });
    if (rows.length === 0) return;
    try {
      await manager.getRepository(MeterReadingFinding).insert(rows as never);
    } catch (err) {
      this.logger.error(`Could not store the findings of ${rows.length} reading finding(s): ${err instanceof Error ? err.message : String(err)}`);
    }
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
