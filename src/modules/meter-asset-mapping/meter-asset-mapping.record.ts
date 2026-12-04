import { MeterMappingRecord } from './entities/meter-mapping-record.entity';
import { FINDING_CODE, MAPPING_OUTCOME, MAPPING_RELATIONSHIP, MAPPING_STATUS, MappingMethod, MAX_IDENTIFIER_LENGTH } from './meter-asset-mapping.constants';
import { Evaluation, Finding, MappingRow } from './meter-asset-mapping.rules';

/** The provider's row as the record keeps it — what a retry evaluates again. */
export function rowOfRecord(record: MeterMappingRecord): MappingRow {
  return {
    rowRef: record.rowRef ?? `record ${record.id}`,
    masterMeterReference: record.masterMeterReference,
    propertyReference: record.propertyReference,
    subMeterReference: record.subMeterReference,
    unitReference: record.unitReference,
    mappingReference: record.mappingReference,
  };
}

export const awaitingApproval = (why: string): Finding => ({ relationship: MAPPING_RELATIONSHIP.SUB_UNIT, code: FINDING_CODE.AWAITING_APPROVAL, message: why });

/**
 * What a record becomes from an evaluation that WRITES NOTHING (the mapping itself is made by `MeterAssetMappingApplyService`, which is the only thing that sets MAPPED for a new assignment):
 *   - ALREADY_MAPPED: CCB holds exactly what the row says — the record is MAPPED (verified by the file), no write;
 *   - MATCHED that a person must still approve (`approval` says why): REVIEW_REQUIRED, open;
 *   - anything else: the evaluation's outcome, open — an exception.
 * A MATCHED evaluation with no approval pending is left as it is; the caller makes the mapping.
 */
export function settleEvaluation(record: MeterMappingRecord, evaluation: Evaluation, options: { approval?: string; method: MappingMethod; now: Date }): void {
  record.masterMeterId = evaluation.resolved.masterMeterId;
  record.propertyId = evaluation.resolved.propertyId;
  record.subMeterId = evaluation.resolved.subMeterId;
  record.unitId = evaluation.resolved.unitId;
  record.verified = evaluation.verified;
  if (evaluation.outcome === MAPPING_OUTCOME.ALREADY_MAPPED) {
    record.outcome = MAPPING_OUTCOME.ALREADY_MAPPED;
    record.status = MAPPING_STATUS.MAPPED;
    record.method = record.method ?? options.method;
    record.assignmentId = evaluation.assignmentId;
    record.findings = [];
    record.verifiedAt = record.verifiedAt ?? options.now;
    return;
  }
  record.assignmentId = null;
  record.method = null;
  record.verifiedAt = null;
  if (evaluation.outcome === MAPPING_OUTCOME.MATCHED && options.approval !== undefined) {
    record.outcome = MAPPING_OUTCOME.REVIEW_REQUIRED;
    record.status = MAPPING_STATUS.PENDING_REVIEW;
    record.findings = [awaitingApproval(options.approval)];
    return;
  }
  record.outcome = evaluation.outcome;
  record.status = MAPPING_STATUS.PENDING_REVIEW;
  record.findings = evaluation.findings;
}

/**
 * The row's references as the record stores them. A reference longer than an identifier can be (MAX_IDENTIFIER_LENGTH) is an INVALID row — and it must still be recorded, with the reason, so it is
 * kept clipped to the column: the finding says it was too long, the record key and content hash are over the full text.
 */
export function copyRow(record: MeterMappingRecord, row: MappingRow): void {
  const clip = (value: string | null): string | null => (value === null ? null : value.slice(0, MAX_IDENTIFIER_LENGTH));
  record.rowRef = row.rowRef.slice(0, 40);
  record.mappingReference = clip(row.mappingReference);
  record.masterMeterReference = clip(row.masterMeterReference);
  record.propertyReference = clip(row.propertyReference);
  record.subMeterReference = clip(row.subMeterReference);
  record.unitReference = clip(row.unitReference);
}
