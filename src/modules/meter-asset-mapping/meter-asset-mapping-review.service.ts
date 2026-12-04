import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AUDIT_MODULE } from '../../audit/audit.constants';
import { ApproveMappingDto, RejectMappingDto, ResolveReferenceDto, ResolvableReference, RetryMappingsDto } from './dto/meter-asset-mapping.dto';
import { MeterMappingImport } from './entities/meter-mapping-import.entity';
import { MappingOverrides, MeterMappingRecord } from './entities/meter-mapping-record.entity';
import { applyFinding, MeterAssetMappingApplyService } from './meter-asset-mapping-apply.service';
import {
  APPLY_MODE,
  FINDING_CODE,
  IMPORT_CHANNEL,
  MAPPING_AUDIT_ACTION,
  MAPPING_METHOD,
  MAPPING_OUTCOME,
  MAPPING_STATUS,
  MappingMethod,
  MappingStatus,
} from './meter-asset-mapping.constants';
import { rowOfRecord, settleEvaluation } from './meter-asset-mapping.record';
import { saveRecordIfStatus } from './meter-asset-mapping.record-writer';
import { Evaluation, evaluateRow } from './meter-asset-mapping.rules';
import { MeterAssetResolverService } from './meter-asset-resolver.service';

/** How many open mappings one "retry all" call re-evaluates: the rest stay open and a second call takes them (the answer says how many remain). */
export const RETRY_BATCH_LIMIT = 1_000;

const OVERRIDE_KEY: Record<ResolvableReference, keyof MappingOverrides> = {
  masterMeter: 'masterMeterId',
  property: 'propertyId',
  subMeter: 'subMeterId',
  unit: 'unitId',
};
const ROW_FIELD: Record<ResolvableReference, 'masterMeterReference' | 'propertyReference' | 'subMeterReference' | 'unitReference'> = {
  masterMeter: 'masterMeterReference',
  property: 'propertyReference',
  subMeter: 'subMeterReference',
  unit: 'unitReference',
};

export interface RetryOutcome {
  processed: number;
  mapped: number;
  confirmed: number;
  awaitingApproval: number;
  stillOpen: number;
  failed: number;
  /** Open mappings beyond this call's batch. */
  remaining: number;
}

/**
 * The exception workflow: what an authorized person can do with a mapping record — resolve a reference by choosing the right existing record, retry the matching after master data was corrected, approve a
 * valid mapping, reject a provider's mapping with a reason. Every action re-evaluates the record against what CCB holds NOW (never against what it held at import time), writes through the same apply service
 * the import uses, and leaves an audit entry with who, when, the previous state, the new state and the reason.
 *
 * A mapping that holds is never undone here: taking a meter off a unit, or replacing it, is Meter Lifecycle's controlled workflow (history preserved), not a button on a provider's row.
 */
@Injectable()
export class MeterAssetMappingReviewService {
  constructor(
    @InjectRepository(MeterMappingRecord) private readonly records: Repository<MeterMappingRecord>,
    @InjectRepository(MeterMappingImport) private readonly imports: Repository<MeterMappingImport>,
    private readonly dataSource: DataSource,
    private readonly resolver: MeterAssetResolverService,
    private readonly apply: MeterAssetMappingApplyService,
    private readonly audit: AuditService,
  ) {}

  private async load(id: number): Promise<MeterMappingRecord> {
    const record = await this.records.findOne({ where: { id } });
    if (!record) throw new NotFoundException('Mapping record not found.');
    return record;
  }

  private async evaluate(record: MeterMappingRecord, overrides: MappingOverrides | null): Promise<Evaluation> {
    const row = rowOfRecord(record);
    const facts = await this.resolver.factsFor(
      { meterSourceId: record.meterSourceId, masterDataSourceId: record.masterDataSourceId },
      [{ row, key: record.recordKey, overrides }],
    );
    return evaluateRow(row, facts.get(record.recordKey)!);
  }

  private snapshot(record: MeterMappingRecord) {
    return {
      outcome: record.outcome,
      status: record.status,
      masterMeterId: record.masterMeterId,
      propertyId: record.propertyId,
      subMeterId: record.subMeterId,
      unitId: record.unitId,
      overrides: record.overrides,
      assignmentId: record.assignmentId,
    };
  }

  /**
   * Saves the record and its audit entry together. The record is written only while its status is still what the caller read (`before.status`): a decision somebody else took meanwhile is never
   * overwritten by this caller's copy — the caller gets a 409 and looks at the record again.
   */
  private async saveWithAudit(record: MeterMappingRecord, action: string, before: { status: MappingStatus }, reason: string | null, actorId: number | null, extra: Record<string, unknown> = {}): Promise<void> {
    await this.dataSource.transaction(async (m) => {
      await saveRecordIfStatus(m, record, before.status);
      await this.audit.record(
        { moduleName: AUDIT_MODULE.METER_ASSET_MAPPING, entityId: record.id, action, oldValue: before, newValue: { ...this.snapshot(record), reason, ...extra }, performedBy: actorId ?? undefined },
        m,
      );
    });
  }

  // ── resolve ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Chooses the CCB record a reference of the row means. The choice is kept with the mapping (it stands while the row says the same thing), the mapping is evaluated again with it, and — a person having
   * decided a reference — a mapping that now fits is NOT made by this call: it becomes REVIEW_REQUIRED and is made when approved.
   */
  async resolve(id: number, dto: ResolveReferenceDto, actorId: number | null): Promise<MeterMappingRecord> {
    const record = await this.load(id);
    if (record.status !== MAPPING_STATUS.PENDING_REVIEW) throw new BadRequestException('Only an open mapping can be resolved.');
    if (record[ROW_FIELD[dto.reference]] === null) throw new BadRequestException(`The row gives no ${dto.reference} reference, so there is nothing to resolve.`);
    if (!(await this.resolver.exists(dto.reference, dto.entityId))) throw new NotFoundException(`No ${dto.reference} with id ${dto.entityId} exists.`);

    const before = this.snapshot(record);
    const overrides: MappingOverrides = { ...(record.overrides ?? {}), [OVERRIDE_KEY[dto.reference]]: dto.entityId };
    const evaluation = await this.evaluate(record, overrides);
    record.overrides = overrides;
    settleEvaluation(record, evaluation, { approval: 'A person resolved a reference of this row by hand; the mapping is made when it is approved.', method: MAPPING_METHOD.MANUAL_RESOLUTION, now: new Date() });
    record.decidedById = actorId;
    record.decidedAt = new Date();
    record.decisionReason = dto.reason;
    await this.saveWithAudit(record, MAPPING_AUDIT_ACTION.RESOLVE, before, dto.reason, actorId, { resolvedReference: dto.reference, chosenId: dto.entityId });
    return record;
  }

  // ── retry ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * Evaluates the mapping again against what CCB holds now — after the master data was corrected, a unit synchronized, a meter taken off a unit. A mapping that now fits is made AUTOMATICALLY, as the
   * import would have — unless a person's choice, a conflict inside the file, or an import run to review first says it must be approved.
   */
  async retry(id: number, actorId: number | null): Promise<MeterMappingRecord> {
    const record = await this.load(id);
    if (record.status === MAPPING_STATUS.MAPPED) throw new BadRequestException('This mapping already holds; there is nothing to retry.');
    return this.retryRecord(record, actorId);
  }

  private async retryRecord(record: MeterMappingRecord, actorId: number | null): Promise<MeterMappingRecord> {
    const before = this.snapshot(record);
    const run = await this.imports.findOne({ where: { id: record.importId }, select: { id: true, channel: true, applyMode: true } });
    const method: MappingMethod = run?.channel === IMPORT_CHANNEL.API ? MAPPING_METHOD.API : MAPPING_METHOD.PROVIDER_IMPORT;
    const wasReopened = record.status === MAPPING_STATUS.REJECTED;
    const conflictedInFile = (record.findings ?? []).some((f) => f.code === FINDING_CODE.CONFLICTING_ROWS);
    const chosenByPerson = record.overrides !== null && Object.keys(record.overrides).length > 0;
    const evaluation = await this.evaluate(record, record.overrides);

    let approval: string | undefined;
    if (evaluation.outcome === MAPPING_OUTCOME.MATCHED) {
      if (run?.applyMode === APPLY_MODE.REVIEW) approval = 'The import was run to review first; the mapping is made when it is approved.';
      else if (chosenByPerson) approval = 'A person resolved a reference of this row by hand; the mapping is made when it is approved.';
      else if (conflictedInFile) approval = 'The file contradicted itself about this mapping; a person must choose before it is made.';
      else if (wasReopened) approval = 'A person had refused this mapping; reopening it needs an approval.';
    }
    record.decidedById = null;
    record.decidedAt = null;
    record.decisionReason = null;
    record.lastSeenAt = new Date();
    settleEvaluation(record, evaluation, { approval, method, now: new Date() });

    if (evaluation.outcome === MAPPING_OUTCOME.MATCHED && approval === undefined) {
      const result = await this.apply.make({
        record,
        evaluation,
        method,
        auditAction: MAPPING_AUDIT_ACTION.AUTO_MAP,
        actorId,
        note: `Provider mapping retried after correction (record ${record.id}${record.rowRef ? `, ${record.rowRef}` : ''})`,
        importId: record.importId,
        previousStatus: before.status,
      });
      if (result.ok) return record;
      const finding = applyFinding(result, evaluation);
      record.outcome = result.kind === 'refused' ? MAPPING_OUTCOME.INVALID : MAPPING_OUTCOME.REVIEW_REQUIRED;
      record.status = MAPPING_STATUS.PENDING_REVIEW;
      record.findings = [finding];
    }
    await this.saveWithAudit(record, MAPPING_AUDIT_ACTION.RETRY, before, null, actorId);
    return record;
  }

  /** Re-evaluates the open mappings (of a provider, of an import, or all), at most RETRY_BATCH_LIMIT of them per call. */
  async retryOpen(dto: RetryMappingsDto, actorId: number | null): Promise<RetryOutcome> {
    const qb = this.records.createQueryBuilder('r').where('r.status = :status', { status: MAPPING_STATUS.PENDING_REVIEW });
    if (dto.meterSourceId) qb.andWhere('r.meterSourceId = :meterSourceId', { meterSourceId: dto.meterSourceId });
    if (dto.importId) qb.andWhere('r.importId = :importId', { importId: dto.importId });
    const total = await qb.getCount();
    const batch = await qb.orderBy('r.id', 'ASC').take(RETRY_BATCH_LIMIT).getMany();
    const outcome: RetryOutcome = { processed: 0, mapped: 0, confirmed: 0, awaitingApproval: 0, stillOpen: 0, failed: 0, remaining: Math.max(0, total - batch.length) };
    for (const record of batch) {
      outcome.processed += 1;
      try {
        const settled = await this.retryRecord(record, actorId);
        if (settled.status === MAPPING_STATUS.MAPPED) {
          if (settled.outcome === MAPPING_OUTCOME.ALREADY_MAPPED) outcome.confirmed += 1;
          else outcome.mapped += 1;
        } else if (settled.outcome === MAPPING_OUTCOME.REVIEW_REQUIRED) outcome.awaitingApproval += 1;
        else outcome.stillOpen += 1;
      } catch {
        outcome.failed += 1;
      }
    }
    return outcome;
  }

  // ── approve / reject ─────────────────────────────────────────────────────────────────────────────────────────────────────────

  /** Makes a valid mapping that waits for approval. It is evaluated once more first: approving a mapping that stopped being valid is refused, and the record shows why. */
  async approve(id: number, dto: ApproveMappingDto, actorId: number | null): Promise<MeterMappingRecord> {
    const record = await this.load(id);
    if (record.status !== MAPPING_STATUS.PENDING_REVIEW) throw new BadRequestException('Only an open mapping can be approved.');
    if (record.outcome !== MAPPING_OUTCOME.REVIEW_REQUIRED) {
      throw new BadRequestException(`Only a valid mapping that waits for approval can be approved; this one is ${record.outcome.replace('_', ' ')}. Resolve its reasons first, then retry.`);
    }
    const before = this.snapshot(record);
    const evaluation = await this.evaluate(record, record.overrides);
    const reason = dto.reason?.trim() || null;

    if (evaluation.outcome === MAPPING_OUTCOME.MATCHED) {
      const result = await this.apply.make({
        record,
        evaluation,
        method: MAPPING_METHOD.MANUAL_RESOLUTION,
        auditAction: MAPPING_AUDIT_ACTION.APPROVE,
        actorId,
        note: `Approved by a person (record ${record.id}${record.rowRef ? `, ${record.rowRef}` : ''})${reason ? `: ${reason}` : ''}`,
        importId: record.importId,
        decision: { reason },
        previousStatus: before.status,
      });
      if (result.ok) return record;
      record.outcome = result.kind === 'refused' ? MAPPING_OUTCOME.INVALID : MAPPING_OUTCOME.REVIEW_REQUIRED;
      record.findings = [applyFinding(result, evaluation)];
      await saveRecordIfStatus(this.dataSource.manager, record, before.status);
      throw new ConflictException(result.message);
    }
    if (evaluation.outcome === MAPPING_OUTCOME.ALREADY_MAPPED) {
      settleEvaluation(record, evaluation, { method: MAPPING_METHOD.MANUAL_RESOLUTION, now: new Date() });
      record.decidedById = actorId;
      record.decidedAt = new Date();
      record.decisionReason = reason;
      await this.saveWithAudit(record, MAPPING_AUDIT_ACTION.APPROVE, before, reason, actorId);
      return record;
    }
    // no longer valid: show why, and refuse
    settleEvaluation(record, evaluation, { method: MAPPING_METHOD.MANUAL_RESOLUTION, now: new Date() });
    await saveRecordIfStatus(this.dataSource.manager, record, before.status);
    throw new ConflictException(`This mapping is no longer valid: ${evaluation.findings.map((f) => f.message).join(' ')}`);
  }

  /** Refuses a provider's mapping, with a reason. The refusal stands while the provider's row stays the same; a changed row is evaluated again. */
  async reject(id: number, dto: RejectMappingDto, actorId: number | null): Promise<MeterMappingRecord> {
    const record = await this.load(id);
    if (record.status === MAPPING_STATUS.MAPPED) {
      throw new BadRequestException('A mapping that holds cannot be rejected here. To take the meter off its unit, or to replace it, use Meter Lifecycle: the assignment history is kept.');
    }
    if (record.status === MAPPING_STATUS.REJECTED) throw new BadRequestException('This mapping is already rejected.');
    const before = this.snapshot(record);
    record.status = MAPPING_STATUS.REJECTED;
    record.method = null;
    record.decidedById = actorId;
    record.decidedAt = new Date();
    record.decisionReason = dto.reason.trim();
    await this.saveWithAudit(record, MAPPING_AUDIT_ACTION.REJECT, before, record.decisionReason, actorId);
    return record;
  }
}
