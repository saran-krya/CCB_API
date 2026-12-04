import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'crypto';
import { DataSource, In, Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AUDIT_MODULE } from '../../audit/audit.constants';
import { IntegrationSource } from '../integration/entities/integration-source.entity';
import { User } from '../user/entities/user.entity';
import { MeterMappingImport, MappingImportSummary } from './entities/meter-mapping-import.entity';
import { MappingOverrides, MeterMappingRecord } from './entities/meter-mapping-record.entity';
import { applyFinding, MeterAssetMappingApplyService } from './meter-asset-mapping-apply.service';
import {
  APPLY_MODE,
  ApplyMode,
  FINDING_CODE,
  IMPORT_CHANNEL,
  ImportChannel,
  MAPPING_AUDIT_ACTION,
  MAPPING_METHOD,
  MAPPING_OUTCOME,
  MAPPING_STATUS,
  MappingMethod,
  MappingOutcome,
  MappingStatus,
  MAX_PREVIEW_ROWS,
} from './meter-asset-mapping.constants';
import { FieldMappingInput, parseMappingFile, parseMappingRecords, ParsedMapping } from './meter-asset-mapping.parser';
import { awaitingApproval, copyRow, settleEvaluation } from './meter-asset-mapping.record';
import { saveRecordIfStatus } from './meter-asset-mapping.record-writer';
import { Evaluation, evaluateRow, FileEntry, Finding, flagConflicts, foldReference, groupRows, PlannedPlacement, withPlacements } from './meter-asset-mapping.rules';
import { MeterAssetResolverService } from './meter-asset-resolver.service';

export interface RunImportInput {
  meterSourceId: number;
  masterDataSourceId: number;
  channel: ImportChannel;
  /** The file (channel `file`). */
  content?: Buffer;
  fileName?: string | null;
  /** The posted records (channel `api`). */
  records?: readonly unknown[];
  fieldMapping?: FieldMappingInput;
  applyMode?: ApplyMode;
  /** true: read, match and report — nothing is written. */
  dryRun: boolean;
  userId: number | null;
}

/** What the run does (or, for a preview, would do) with one mapping. */
export type PlannedAction = 'map' | 'confirm' | 'review' | 'exception' | 'unchanged';

export interface ImportRowResult {
  rowRef: string;
  /** Later rows of the file that repeat this mapping exactly. */
  repeatedRowRefs: string[];
  masterMeterReference: string | null;
  propertyReference: string | null;
  subMeterReference: string | null;
  unitReference: string | null;
  mappingReference: string | null;
  outcome: MappingOutcome;
  action: PlannedAction;
  findings: Finding[];
  recordId: number | null;
}

export interface ImportResult {
  dryRun: boolean;
  importId: number | null;
  /** The earlier import of the very same content for this pair of providers, if any. */
  repeatOfImportId: number | null;
  summary: MappingImportSummary;
  /** The mappings of the file, problems first, at most MAX_PREVIEW_ROWS; the summary counts cover every row. */
  rows: ImportRowResult[];
  truncatedRows: number;
}

interface Work {
  entry: FileEntry;
  existing: MeterMappingRecord | null;
  /** The status the record had BEFORE this run touched it (building the record from the evaluation changes the object the status is read from). */
  previousStatus: MappingStatus | null;
  unchanged: boolean;
  overrides: MappingOverrides | null;
  evaluation: Evaluation | null;
  /** Why a MATCHED mapping is not made by the run itself (review mode, or a person's resolution), or undefined when the run makes it. */
  approval?: string;
  outcome: MappingOutcome;
  action: PlannedAction;
  /** What the row's result says: the evaluation's reasons, or the awaiting-approval note, or what a refused write left. */
  findings: Finding[];
  record: MeterMappingRecord | null;
}

const sha256 = (content: Buffer | string): string => createHash('sha256').update(content).digest('hex');
const SAVE_CHUNK = 200;
/** The width of `meter_mapping_imports.file_name`. */
const FILE_NAME_MAX_LENGTH = 255;

const emptySummary = (): MappingImportSummary => ({
  totalRows: 0,
  repeatedRows: 0,
  mappings: 0,
  matched: 0,
  alreadyMapped: 0,
  unmatched: 0,
  ambiguous: 0,
  invalid: 0,
  duplicate: 0,
  reviewRequired: 0,
  applied: 0,
  unchanged: 0,
  failed: 0,
  ignoredColumns: [],
});

type CountKey = 'matched' | 'alreadyMapped' | 'unmatched' | 'ambiguous' | 'invalid' | 'duplicate' | 'reviewRequired';
const SUMMARY_KEY: Record<MappingOutcome, CountKey> = {
  [MAPPING_OUTCOME.MATCHED]: 'matched',
  [MAPPING_OUTCOME.ALREADY_MAPPED]: 'alreadyMapped',
  [MAPPING_OUTCOME.UNMATCHED]: 'unmatched',
  [MAPPING_OUTCOME.AMBIGUOUS]: 'ambiguous',
  [MAPPING_OUTCOME.INVALID]: 'invalid',
  [MAPPING_OUTCOME.DUPLICATE]: 'duplicate',
  [MAPPING_OUTCOME.REVIEW_REQUIRED]: 'reviewRequired',
};

/** The most a problem-first listing keeps: exceptions before everything else, in file order inside each group. */
const PROBLEM_ORDER: Record<PlannedAction, number> = { exception: 0, review: 1, map: 2, confirm: 3, unchanged: 4 };

/**
 * The meter asset mapping import: reads a provider's file (or posted records) through the field mapping, matches every row with the engine, and — unless it is a preview — records the mappings, makes the
 * ones that matched uniquely (each in its own transaction, together with its record and audit entry) and routes everything else to the exception queue with a reason.
 *
 * Idempotent by construction: a mapping row is identified by the provider's mapping id (else its four references); importing the same file again finds the same records, leaves the ones already made (or
 * refused by a person) alone and re-evaluates the open ones. Nothing here ever changes a mapping CCB already holds — a row that contradicts one is an exception, not an overwrite — and the sub meter → unit
 * assignment is only ever written by `MeterAssignmentService`, through the apply service.
 */
@Injectable()
export class MeterAssetMappingImportService {
  private readonly logger = new Logger(MeterAssetMappingImportService.name);
  /** One import per meter provider at a time (per process): two runs over the same rows would only race each other. */
  private readonly running = new Set<number>();

  constructor(
    @InjectRepository(MeterMappingRecord) private readonly records: Repository<MeterMappingRecord>,
    @InjectRepository(MeterMappingImport) private readonly imports: Repository<MeterMappingImport>,
    @InjectRepository(IntegrationSource) private readonly sources: Repository<IntegrationSource>,
    private readonly dataSource: DataSource,
    private readonly resolver: MeterAssetResolverService,
    private readonly apply: MeterAssetMappingApplyService,
    private readonly audit: AuditService,
  ) {}

  /** Both providers must exist and carry the kind of data the file's references name: meters on one side, communities / properties / units on the other. */
  private async assertSources(meterSourceId: number, masterDataSourceId: number): Promise<{ meter: IntegrationSource; masterData: IntegrationSource }> {
    const [meter, masterData] = await Promise.all([this.sources.findOne({ where: { id: meterSourceId } }), this.sources.findOne({ where: { id: masterDataSourceId } })]);
    if (!meter) throw new NotFoundException(`Integration source ${meterSourceId} (the meter provider) was not found.`);
    if (!masterData) throw new NotFoundException(`Integration source ${masterDataSourceId} (the master-data provider) was not found.`);
    const supports = (source: IntegrationSource, ...entities: string[]) => (source.supportedEntities ?? []).some((e) => entities.includes(e));
    if (!supports(meter, 'master_meters', 'sub_meters')) throw new BadRequestException(`"${meter.name}" does not synchronize master meters or sub meters, so it cannot be the meter provider.`);
    if (!supports(masterData, 'properties', 'units')) throw new BadRequestException(`"${masterData.name}" does not synchronize properties or units, so it cannot be the master-data provider.`);
    return { meter, masterData };
  }

  async run(input: RunImportInput): Promise<ImportResult> {
    const applyMode = input.applyMode ?? APPLY_MODE.AUTO;
    const { meter, masterData } = await this.assertSources(input.meterSourceId, input.masterDataSourceId);
    const parsed: ParsedMapping =
      input.channel === IMPORT_CHANNEL.API
        ? parseMappingRecords(input.records ?? [], input.fieldMapping)
        : await parseMappingFile(input.content ?? Buffer.alloc(0), input.fileName ?? null, input.fieldMapping);
    const fileHash = input.channel === IMPORT_CHANNEL.API ? sha256(JSON.stringify(input.records)) : sha256(input.content as Buffer);

    if (!input.dryRun) {
      if (this.running.has(meter.id)) throw new ConflictException(`An import for "${meter.name}" is already running. Wait for it to finish.`);
      this.running.add(meter.id);
    }
    try {
      return await this.process(input, applyMode, parsed, fileHash, meter, masterData);
    } finally {
      if (!input.dryRun) this.running.delete(meter.id);
    }
  }

  private async process(input: RunImportInput, applyMode: ApplyMode, parsed: ParsedMapping, fileHash: string, meter: IntegrationSource, masterData: IntegrationSource): Promise<ImportResult> {
    const entries = groupRows(parsed.rows);
    const summary = emptySummary();
    summary.totalRows = parsed.rows.length;
    summary.repeatedRows = entries.reduce((n, e) => n + e.repeats.length, 0);
    summary.mappings = entries.length;
    summary.ignoredColumns = parsed.ignoredColumns;

    // ── what CCB already knows of these mappings ────────────────────────────────────────────────────────────────────────────────────
    const existing = new Map<string, MeterMappingRecord>();
    for (let i = 0; i < entries.length; i += 500) {
      const keys = entries.slice(i, i + 500).map((e) => e.key);
      for (const record of await this.records.find({ where: { meterSourceId: meter.id, recordKey: In(keys) } })) existing.set(record.recordKey, record);
    }
    const work: Work[] = entries.map((entry) => {
      const found = existing.get(entry.key) ?? null;
      const sameRow = found !== null && found.contentHash === entry.hash && found.masterDataSourceId === masterData.id;
      return {
        entry,
        existing: found,
        previousStatus: found?.status ?? null,
        // a mapping that was made, or refused by a person, and whose row has not changed is left exactly as it is
        unchanged: sameRow && (found.status === MAPPING_STATUS.MAPPED || found.status === MAPPING_STATUS.REJECTED),
        // a person's choice for a reference stands for as long as the row says the same thing
        overrides: sameRow ? found.overrides : null,
        evaluation: null,
        outcome: found?.outcome ?? MAPPING_OUTCOME.UNMATCHED,
        action: 'unchanged',
        findings: found?.findings ?? [],
        record: found,
      };
    });

    // ── match ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────
    const toEvaluate = work.filter((w) => !w.unchanged);
    const facts = await this.resolver.factsFor(
      { meterSourceId: meter.id, masterDataSourceId: masterData.id },
      toEvaluate.map((w) => ({ row: w.entry.row, key: w.entry.key, overrides: w.overrides })),
    );
    // contradictions inside the file are judged on the RECORDS the references resolved to (one property named by its code in one row and by its alias in another is ONE property), among the
    // mappings that are being evaluated now; the text only stands in for a reference that resolved to nothing
    flagConflicts(
      toEvaluate.map((w) => w.entry),
      (entry, field) => {
        const text = entry.row[field];
        if (text === null) return null;
        const row = facts.get(entry.key);
        const lookup = row && { masterMeterReference: row.masterMeter, propertyReference: row.property, subMeterReference: row.subMeter, unitReference: row.unit }[field];
        return lookup && lookup.state === 'found' ? `id:${field}:${lookup.entity.id}` : `t:${field}:${foldReference(text)}`;
      },
    );
    const classify = (w: Work, evaluation: Evaluation): void => {
      w.evaluation = evaluation;
      const chosenByPerson = w.overrides !== null && Object.keys(w.overrides).length > 0;
      if (evaluation.outcome === MAPPING_OUTCOME.MATCHED && (applyMode === APPLY_MODE.REVIEW || chosenByPerson)) {
        w.approval = chosenByPerson ? 'A person resolved a reference of this row by hand; the mapping is made when it is approved.' : 'The import was run to review first; the mapping is made when it is approved.';
        w.outcome = MAPPING_OUTCOME.REVIEW_REQUIRED;
        w.action = 'review';
        w.findings = [awaitingApproval(w.approval)];
      } else {
        w.outcome = evaluation.outcome;
        w.action = evaluation.outcome === MAPPING_OUTCOME.MATCHED ? 'map' : evaluation.outcome === MAPPING_OUTCOME.ALREADY_MAPPED ? 'confirm' : 'exception';
        w.findings = evaluation.findings;
      }
    };
    for (const w of toEvaluate) classify(w, evaluateRow(w.entry.row, facts.get(w.entry.key)!, w.entry.conflicts));

    // A file may give a master meter's property in one row and its sub meters' units in others, in any order. The rows blocked ONLY because their master meter has not been placed yet are judged again as if
    // the placements the other rows of this run are about to make were done (the rows that place are made first, below).
    const plannedPlacements = new Map<number, PlannedPlacement>();
    for (const w of toEvaluate) {
      const place = (w.evaluation as Evaluation).place;
      const property = facts.get(w.entry.key)?.property;
      if (w.action === 'map' && place && property?.state === 'found') plannedPlacements.set(place.masterMeterId, { propertyId: place.propertyId, propertyName: property.entity.label });
    }
    if (plannedPlacements.size > 0) {
      for (const w of toEvaluate) {
        if (w.outcome !== MAPPING_OUTCOME.INVALID || !w.findings.some((f) => f.code === FINDING_CODE.MASTER_METER_NOT_PLACED)) continue;
        classify(w, evaluateRow(w.entry.row, withPlacements(facts.get(w.entry.key)!, plannedPlacements), w.entry.conflicts));
      }
    }

    if (input.dryRun) {
      this.tally(summary, work);
      return { dryRun: true, importId: null, repeatOfImportId: await this.repeatOf(meter.id, masterData.id, fileHash), ...this.listRows(work, summary) };
    }

    // ── record ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────
    const repeatOfImportId = await this.repeatOf(meter.id, masterData.id, fileHash);
    const run = await this.imports.save(
      this.imports.create({
        meterSource: { id: meter.id } as IntegrationSource,
        masterDataSource: { id: masterData.id } as IntegrationSource,
        channel: input.channel,
        // an uploaded file's name is the client's text: clipped to the column, so a very long one cannot turn a valid import into an error
        fileName: input.channel === IMPORT_CHANNEL.FILE ? (input.fileName ?? null)?.slice(0, FILE_NAME_MAX_LENGTH) ?? null : null,
        fileHash,
        repeatOfImportId,
        fieldMapping: parsed.fieldMapping,
        applyMode,
        summary: null,
        performedBy: input.userId === null ? null : ({ id: input.userId } as User),
        completedAt: null,
      }),
    );
    const now = new Date();
    const method = input.channel === IMPORT_CHANNEL.API ? MAPPING_METHOD.API : MAPPING_METHOD.PROVIDER_IMPORT;
    const label = `${meter.name}${input.fileName ? ` — ${input.fileName}` : ''}`;

    // rows left alone: only note that this import saw them
    const untouched = work.filter((w) => w.unchanged && w.existing).map((w) => (w.existing as MeterMappingRecord).id);
    for (let i = 0; i < untouched.length; i += 1000) await this.records.update({ id: In(untouched.slice(i, i + 1000)) }, { importId: run.id, lastSeenAt: now });
    summary.unchanged = untouched.length;

    // rows that write nothing: saved in chunks, one transaction per chunk
    const plain: Work[] = [];
    const toMake: Work[] = [];
    for (const w of toEvaluate) (w.action === 'map' ? toMake : plain).push(w);
    // the rows that place a master meter are made first: the rows that put its sub meters on units depend on the property it then stands at
    toMake.sort((a, b) => Number((b.evaluation as Evaluation).place !== null) - Number((a.evaluation as Evaluation).place !== null));
    for (const w of plain) w.record = this.buildRecord(w, run.id, meter.id, masterData.id, now, method);
    for (let i = 0; i < plain.length; i += SAVE_CHUNK) await this.savePlain(plain.slice(i, i + SAVE_CHUNK), run.id, input.userId, summary);

    // rows that are made: one transaction EACH (the assignment, the record and its audit entry commit together)
    const madeSubMeters = new Set<number>();
    const madeUnits = new Set<number>();
    for (const w of toMake) {
      const planned = (w.evaluation as Evaluation).assign;
      // an earlier mapping of THIS run put the same meter, or the same unit, to use: what CCB holds is no longer what the file was evaluated against, so the row is judged again — the same pair under
      // another mapping id is then found already in place (not an exception that needs a person), a different partner is a conflict
      if (planned && (madeSubMeters.has(planned.subMeterId) || madeUnits.has(planned.unitId))) {
        const facts = await this.resolver.factsFor({ meterSourceId: meter.id, masterDataSourceId: masterData.id }, [{ row: w.entry.row, key: w.entry.key, overrides: w.overrides }]);
        const again = evaluateRow(w.entry.row, facts.get(w.entry.key)!, w.entry.conflicts);
        w.evaluation = again;
        w.outcome = again.outcome;
        w.findings = again.findings;
        w.action = again.outcome === MAPPING_OUTCOME.MATCHED ? 'map' : again.outcome === MAPPING_OUTCOME.ALREADY_MAPPED ? 'confirm' : 'exception';
        if (again.outcome !== MAPPING_OUTCOME.MATCHED) {
          w.record = this.buildRecord(w, run.id, meter.id, masterData.id, now, method);
          await this.savePlain([w], run.id, input.userId, summary);
          continue;
        }
      }
      const record = this.buildRecord(w, run.id, meter.id, masterData.id, now, method);
      w.record = record;
      const result = await this.apply.make({
        record,
        evaluation: w.evaluation as Evaluation,
        method,
        auditAction: MAPPING_AUDIT_ACTION.AUTO_MAP,
        actorId: input.userId,
        note: `Provider mapping import #${run.id} (${label}), ${w.entry.row.rowRef}`,
        importId: run.id,
        previousStatus: w.previousStatus,
      });
      if (result.ok) {
        w.outcome = MAPPING_OUTCOME.MATCHED;
        summary.applied += 1;
        const made = (w.evaluation as Evaluation).assign;
        if (made) {
          madeSubMeters.add(made.subMeterId);
          madeUnits.add(made.unitId);
        }
        continue;
      }
      // refused or rolled back: nothing was written for the mapping; the record is saved as an open exception that says why
      const finding = applyFinding(result, w.evaluation as Evaluation);
      w.outcome = result.kind === 'refused' ? MAPPING_OUTCOME.INVALID : MAPPING_OUTCOME.REVIEW_REQUIRED;
      w.action = 'exception';
      w.findings = [finding];
      if (result.kind === 'failed') summary.failed += 1;
      const open = this.buildRecord(w, run.id, meter.id, masterData.id, now, method);
      open.outcome = w.outcome;
      open.status = MAPPING_STATUS.PENDING_REVIEW;
      open.findings = [finding];
      open.method = null;
      open.assignmentId = null;
      open.verifiedAt = null;
      w.record = open;
      await this.savePlain([w], run.id, input.userId, summary);
    }

    this.tally(summary, work);
    run.summary = summary;
    run.completedAt = new Date();
    await this.imports.save(run);
    await this.audit.record({
      moduleName: AUDIT_MODULE.METER_ASSET_MAPPING,
      entityId: run.id,
      action: MAPPING_AUDIT_ACTION.IMPORT,
      oldValue: null,
      newValue: { meterSourceId: meter.id, masterDataSourceId: masterData.id, channel: input.channel, fileName: input.fileName ?? null, applyMode, repeatOfImportId, summary },
      performedBy: input.userId ?? undefined,
    });
    this.logger.log(`Meter asset mapping import ${run.id}: ${summary.mappings} mappings, ${summary.applied} made, ${summary.unmatched + summary.ambiguous + summary.invalid + summary.duplicate} exceptions`);
    return { dryRun: false, importId: run.id, repeatOfImportId, ...this.listRows(work, summary) };
  }

  /** The record a row becomes from its evaluation. A changed row starts a new decision: a person's earlier decision was about the old row. */
  private buildRecord(w: Work, importId: number, meterSourceId: number, masterDataSourceId: number, now: Date, method: MappingMethod): MeterMappingRecord {
    const record = w.existing ?? new MeterMappingRecord();
    const changed = w.existing !== null && w.existing.contentHash !== w.entry.hash;
    record.meterSourceId = meterSourceId;
    record.masterDataSourceId = masterDataSourceId;
    record.importId = importId;
    record.recordKey = w.entry.key;
    record.contentHash = w.entry.hash;
    copyRow(record, w.entry.row);
    record.overrides = w.overrides;
    if (!w.existing || changed) {
      record.decidedById = null;
      record.decidedAt = null;
      record.decisionReason = null;
    }
    record.firstSeenAt = record.firstSeenAt ?? now;
    record.lastSeenAt = now;
    // the evaluation's resolved records, outcome, status and findings (the mapping itself, when there is one to make, is applied afterwards)
    settleEvaluation(record, w.evaluation as Evaluation, { approval: w.approval, method, now });
    return record;
  }

  /** Saves records that write no mapping, and the CONFIRM audit entry of a mapping the file found already in place. */
  private async savePlain(works: Work[], importId: number, userId: number | null, summary: MappingImportSummary): Promise<void> {
    try {
      await this.dataSource.transaction(async (m) => {
        for (const w of works) {
          const previousStatus = w.previousStatus;
          const record = w.record as MeterMappingRecord;
          // an existing record is written only while its status is still what this run read: a decision made meanwhile (a person approving or rejecting it) is never overwritten by this run's copy
          await saveRecordIfStatus(m, record, previousStatus);
          if (record.status === MAPPING_STATUS.MAPPED && previousStatus !== MAPPING_STATUS.MAPPED) {
            await this.audit.record(
              {
                moduleName: AUDIT_MODULE.METER_ASSET_MAPPING,
                entityId: record.id,
                action: MAPPING_AUDIT_ACTION.CONFIRM,
                oldValue: { status: previousStatus },
                newValue: { status: record.status, importId, subMeterId: record.subMeterId, unitId: record.unitId, assignmentId: record.assignmentId, verified: record.verified },
                performedBy: userId ?? undefined,
              },
              m,
            );
          }
        }
      });
    } catch (error) {
      // one record of the chunk could not be saved (a concurrent import took its key, say): the chunk rolled back as a whole; save its records one by one so only the culprit is lost
      this.logger.warn(`A chunk of ${works.length} mapping records could not be saved together (${error instanceof Error ? error.message : String(error)}); saving them one by one.`);
      if (works.length === 1) {
        summary.failed += 1;
        return;
      }
      for (const w of works) await this.savePlain([w], importId, userId, summary);
    }
  }

  private async repeatOf(meterSourceId: number, masterDataSourceId: number, fileHash: string): Promise<number | null> {
    const earlier = await this.imports.findOne({ where: { meterSource: { id: meterSourceId }, masterDataSource: { id: masterDataSourceId }, fileHash }, order: { id: 'DESC' }, select: { id: true } });
    return earlier?.id ?? null;
  }

  private tally(summary: MappingImportSummary, work: Work[]): void {
    for (const w of work) summary[SUMMARY_KEY[w.outcome]] += 1;
  }

  private listRows(work: Work[], summary: MappingImportSummary): { summary: MappingImportSummary; rows: ImportRowResult[]; truncatedRows: number } {
    const ordered = work
      .map((w, index) => ({ w, index }))
      .sort((a, b) => PROBLEM_ORDER[a.w.action] - PROBLEM_ORDER[b.w.action] || a.index - b.index)
      .map(({ w }) => w);
    const shown = ordered.slice(0, MAX_PREVIEW_ROWS).map<ImportRowResult>((w) => ({
      rowRef: w.entry.row.rowRef,
      repeatedRowRefs: w.entry.repeats.map((r) => r.rowRef),
      masterMeterReference: w.entry.row.masterMeterReference,
      propertyReference: w.entry.row.propertyReference,
      subMeterReference: w.entry.row.subMeterReference,
      unitReference: w.entry.row.unitReference,
      mappingReference: w.entry.row.mappingReference,
      outcome: w.outcome,
      action: w.action,
      findings: w.findings,
      recordId: w.record?.id ?? null,
    }));
    return { summary, rows: shown, truncatedRows: Math.max(0, ordered.length - shown.length) };
  }
}
