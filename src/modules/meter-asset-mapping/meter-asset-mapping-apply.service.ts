import { HttpException, Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AUDIT_MODULE } from '../../audit/audit.constants';
import { MeterAssignmentService } from '../meter/meter-assignment.service';
import { MeterPlacementService } from '../meter/meter-placement.service';
import { MeterMappingRecord } from './entities/meter-mapping-record.entity';
import { FINDING_CODE, MAPPING_OUTCOME, MAPPING_RELATIONSHIP, MAPPING_STATUS, MappingMethod, MappingStatus } from './meter-asset-mapping.constants';
import { saveRecordIfStatus } from './meter-asset-mapping.record-writer';
import { Evaluation, Finding } from './meter-asset-mapping.rules';

export type ApplyResult =
  /** `assignmentId` is null when the mapping only placed a master meter (no sub meter was put on a unit). */
  | { ok: true; assignmentId: number | null }
  /** CCB refused the write (a rule `MeterAssignmentService` enforces under its lock: the state changed since the record was evaluated). Nothing was written. */
  | { ok: false; kind: 'refused'; message: string }
  /** The transaction failed and was rolled back as a whole (the assignment, the record and its audit entry). Nothing was written. */
  | { ok: false; kind: 'failed'; message: string };

export interface ApplyInput {
  /** The record, already holding its evaluation (`resolved`, findings, hash …) — saved in the same transaction as the assignment. */
  record: MeterMappingRecord;
  evaluation: Evaluation;
  method: MappingMethod;
  /** The audit verb of the mapping: AUTO_MAP for a matched import row, APPROVE for a person's approval. */
  auditAction: string;
  actorId: number | null;
  /** Why the mapping is made, in words: shown in the assignment's notes and kept in the audit trail. */
  note: string;
  /** Set for a person's decision (approve): who, and the reason they gave. */
  decision?: { reason: string | null };
  importId: number;
  /**
   * What the record's status was BEFORE this attempt — read from the caller, because by now the record already carries the new evaluation. It is also the guard of the write: an existing record is
   * updated only while its status is still this (null: the record does not exist yet and is inserted), so a decision made meanwhile is never overwritten by a stale copy.
   */
  previousStatus: MappingStatus | null;
}

const MAX_NOTE = 500;

/**
 * The ONE place a mapping is made: the master meter's placement at its property (only when it has none yet), the sub meter → unit assignment, the record that says why, and the audit entry commit together
 * or not at all. The placement is `MeterPlacementService`'s and the assignment `MeterAssignmentService`'s — the same locks, the same rules, the same history as when a person does it by hand — so an import can never
 * do what the screens would refuse, and every mapping lands in the assignment history with its note. A refusal (the unit was taken in the meantime, the meter went inactive, the property has another master
 * meter now) leaves nothing behind and hands the reason back for the record; any other failure rolls back the same way.
 */
@Injectable()
export class MeterAssetMappingApplyService {
  private readonly logger = new Logger(MeterAssetMappingApplyService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly assignments: MeterAssignmentService,
    private readonly placements: MeterPlacementService,
    private readonly audit: AuditService,
  ) {}

  async make(input: ApplyInput): Promise<ApplyResult> {
    const { record, evaluation } = input;
    if (!evaluation.assign && !evaluation.place) return { ok: false, kind: 'refused', message: 'There is nothing to map: the row places no master meter and puts no sub meter on a unit.' };
    const { assign, place } = evaluation;
    // the transaction works on a COPY: a save that is rolled back would otherwise leave the caller's object holding the id of a row that does not exist
    const draft = Object.assign(new MeterMappingRecord(), record);
    try {
      const assignmentId = await this.dataSource.transaction(async (m) => {
        // the master meter's placement first (its sub meters stand where it stands from then on, which the assignment below needs) …
        if (place) await this.placements.placeMasterMeterWithin(m, place.masterMeterId, place.propertyId, input.actorId ?? undefined, input.note);
        // … then the assignment: MeterAssignmentService locks the meter, checks every rule and writes the history …
        const id = assign ? await this.assignments.assignWithin(m, assign.subMeterId, { unitId: assign.unitId, notes: input.note.slice(0, MAX_NOTE) }, input.actorId ?? undefined) : null;
        const now = new Date();
        draft.outcome = MAPPING_OUTCOME.MATCHED;
        draft.status = MAPPING_STATUS.MAPPED;
        draft.method = input.method;
        draft.assignmentId = id;
        draft.findings = [];
        draft.verified = { ...evaluation.verified, masterProperty: evaluation.verified.masterProperty || place !== null, subUnit: evaluation.verified.subUnit || assign !== null };
        draft.verifiedAt = now;
        if (input.decision) {
          draft.decidedById = input.actorId;
          draft.decidedAt = now;
          draft.decisionReason = input.decision.reason;
        }
        // … then the record: inserted when it is new, otherwise written only if nobody decided it since the caller read it (a MappingChangedError rolls the assignment back with it)
        await saveRecordIfStatus(m, draft, input.previousStatus);
        await this.audit.record(
          {
            moduleName: AUDIT_MODULE.METER_ASSET_MAPPING,
            entityId: draft.id,
            action: input.auditAction,
            oldValue: { status: input.previousStatus, subMeterId: assign?.subMeterId ?? null, unitId: null, ...(place ? { masterMeterId: place.masterMeterId, propertyId: null } : {}) },
            newValue: {
              status: MAPPING_STATUS.MAPPED,
              method: input.method,
              importId: input.importId,
              subMeterId: assign?.subMeterId ?? null,
              unitId: assign?.unitId ?? null,
              assignmentId: id,
              ...(place ? { masterMeterId: place.masterMeterId, propertyId: place.propertyId } : {}),
              reason: input.decision?.reason ?? null,
            },
            performedBy: input.actorId ?? undefined,
          },
          m,
        );
        return id;
      });
      Object.assign(record, draft);
      return { ok: true, assignmentId };
    } catch (error) {
      if (error instanceof HttpException) {
        const response = error.getResponse();
        const message = typeof response === 'string' ? response : ((response as { message?: string | string[] }).message ?? error.message);
        return { ok: false, kind: 'refused', message: Array.isArray(message) ? message.join('; ') : message };
      }
      this.logger.error(`Making the mapping of record ${record.id ?? '(new)'} failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`);
      return { ok: false, kind: 'failed', message: 'The mapping could not be saved and was rolled back as a whole. Nothing was written; retry it.' };
    }
  }
}

/** The finding a refused or failed write leaves on the record: the reason, in the record's own words. */
export function applyFinding(result: Extract<ApplyResult, { ok: false }>, evaluation?: Evaluation): Finding {
  const onlyPlacement = evaluation !== undefined && evaluation.place !== null && evaluation.assign === null;
  return { relationship: onlyPlacement ? MAPPING_RELATIONSHIP.MASTER_PROPERTY : MAPPING_RELATIONSHIP.SUB_UNIT, code: FINDING_CODE.APPLY_REFUSED, message: result.message };
}
