import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, FindOptionsWhere, Repository } from 'typeorm';
import { AuditService } from '../../../audit/audit.service';
import { AUDIT_ACTION, AUDIT_MODULE } from '../../../audit/audit.constants';
import { SORT_ORDER } from '../../../common/constants/sort.constants';
import { Actor, actorUserId } from '../../../common/security/actor';
import { isDuplicateKeyError } from '../../../common/utils/db-error.util';
import { LovService } from '../../lov/lov.service';
import { findListEntry } from '../../meter/meter-master-data.service';
import { METER_LOV_FIELDS, MeterLovField } from '../../meter/meter-origin.constants';
import { CreateValueMappingDto, ListValueIssuesQueryDto, ListValueMappingsQueryDto, SaveValueMappingResponseDto, UpdateValueMappingDto, ValueIssueResponseDto, ValueMappingResponseDto } from '../dto/external-value-mapping.dto';
import { ExternalValueIssue, ExternalValueIssueReason } from '../entities/external-value-issue.entity';
import { ExternalValueMapping, VALUE_MAPPING_ENTITY_TYPES, ValueMappingEntityType } from '../entities/external-value-mapping.entity';
import { IntegrationSource } from '../entities/integration-source.entity';

type ListField = (typeof METER_LOV_FIELDS)[number];

/** One word of a source that could not be turned into a CCB list value, with the sentence a person reads. */
export interface ExternalValueProblem {
  field: MeterLovField;
  fieldLabel: string;
  /** The word as the source sent it (trimmed). */
  externalValue: string;
  reason: ExternalValueIssueReason;
  message: string;
}

/**
 * Thrown for a record whose list values cannot be resolved: it names every such value. Deliberately NOT a BadRequestException: the record's data is not wrong — the administrator has not said what the
 * word means yet — so the engine files it as a RETRYABLE failure, and it is brought in by a retry once the mapping exists.
 */
export class ExternalValueMappingError extends Error {
  constructor(readonly problems: readonly ExternalValueProblem[]) {
    super(problems.map((problem) => problem.message).join(' '));
    this.name = 'ExternalValueMappingError';
  }
}

const LIST_FIELD_BY_NAME: ReadonlyMap<string, ListField> = new Map(METER_LOV_FIELDS.map((entry) => [entry.field, entry]));
const MESSAGE_MAX = 500;

const unmapped = (label: string, value: string): string =>
  `${label} "${value}" has no mapping for this source and is not a value of the ${label.toLowerCase()} list. Map it to a CCB ${label.toLowerCase()} in this source's value mappings, then retry.`;
const inactiveMapping = (label: string, value: string, code: string): string =>
  `${label} "${value}" is mapped to "${code}", but that mapping is switched off. Switch it on, or add an active mapping, then retry.`;
const invalidCode = (label: string, value: string, code: string): string =>
  `${label} "${value}" is mapped to "${code}", which is not an active value of the ${label.toLowerCase()} list. Reactivate that list value or change the mapping, then retry.`;

const textOf = (value: unknown): string | null => {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  return text === '' ? null : text;
};

/** Pure: the list values a source sent, exactly as sent (trimmed) — `null` when it sent none. This is what `entity_source_mappings.external_values` keeps beside the CCB codes. */
export function listValuesOf(fields: Record<string, unknown>): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const { field } of METER_LOV_FIELDS) {
    const text = textOf(fields[field]);
    if (text !== null) out[field] = text;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Pure: what the mapping row keeps after a source sent `fields`: a list value it sent replaces the one kept, one it sent blank is forgotten, one it did not send stays as it was (a source that does not own
 * or send a field says nothing about it).
 */
export function mergeListValues(previous: Record<string, string> | null | undefined, fields: Record<string, unknown>): Record<string, string> | null {
  const merged: Record<string, string> = { ...(previous ?? {}) };
  for (const { field } of METER_LOV_FIELDS) {
    if (fields[field] === undefined) continue;
    const text = textOf(fields[field]);
    if (text === null) delete merged[field];
    else merged[field] = text;
  }
  return Object.keys(merged).length > 0 ? merged : null;
}

/**
 * External value mappings: what a source's words for a meter's type, size, communication type and unit of measure mean in CCB's managed lists. The resolver used by the synchronization, and the
 * administrator's operations on the mappings.
 *
 * THE RULE of `resolve`, for every list field a source sent (and owns):
 *   1. an ACTIVE mapping for the word wins: the word becomes the mapping's CCB code — which must still be an active value of the list;
 *   2. otherwise a word that already IS an active value of the list (its code or its label, any case) resolves to that value — exactly what every integration did before mappings existed, so an
 *      existing source that sends "DN20" or "kWh" needs no mapping;
 *   3. anything else is a problem, reported with the word and why. Nothing is guessed, nothing is created, nothing is stored: the record fails (retryable) and the word is listed for an administrator.
 * A blank value is left to the caller (it clears the field), and so is a value of a type a list cannot hold (the meter handler names it).
 */
@Injectable()
export class ExternalValueMappingService {
  constructor(
    @InjectRepository(ExternalValueMapping) private readonly mappings: Repository<ExternalValueMapping>,
    @InjectRepository(ExternalValueIssue) private readonly issues: Repository<ExternalValueIssue>,
    @InjectRepository(IntegrationSource) private readonly sources: Repository<IntegrationSource>,
    private readonly lov: LovService,
    private readonly audit: AuditService,
  ) {}

  // ── resolution (the synchronization) ─────────────────────────────────────────────────────────────

  /** `fields` with every list value that resolved replaced by its CCB code; the values that did not are in `problems` (and left as they were). Reads only. */
  async resolve(sourceId: number, entityType: string, fields: Record<string, unknown>): Promise<{ fields: Record<string, unknown>; problems: ExternalValueProblem[] }> {
    const out: Record<string, unknown> = { ...fields };
    const problems: ExternalValueProblem[] = [];
    const wanted = METER_LOV_FIELDS.flatMap((def) => {
      const text = textOf(fields[def.field]);
      return text === null ? [] : [{ def, text }];
    });
    if (wanted.length === 0 || !(VALUE_MAPPING_ENTITY_TYPES as readonly string[]).includes(entityType)) return { fields: out, problems };

    // one query for every word of the record: (field, word) pairs, compared by the database exactly as its unique key is
    const rows = await this.mappings
      .createQueryBuilder('m')
      .where('m.source = :sourceId AND m.entityType = :entityType', { sourceId, entityType })
      .andWhere(
        new Brackets((qb) => {
          wanted.forEach(({ def, text }, index) => qb.orWhere(`(m.fieldName = :field${index} AND m.externalValue = :value${index})`, { [`field${index}`]: def.field, [`value${index}`]: text }));
        }),
      )
      .getMany();

    for (const { def, text } of wanted) {
      const row = rows.find((candidate) => candidate.fieldName === def.field);
      const active = await this.lov.findByCategory(def.category, false);
      if (row?.isActive) {
        const hit = active.find((entry) => entry.code === row.lovCode);
        if (hit) out[def.field] = hit.code;
        else problems.push({ field: def.field, fieldLabel: def.label, externalValue: text, reason: 'invalid_code', message: invalidCode(def.label, text, row.lovCode) });
        continue;
      }
      const direct = findListEntry(active, text);
      if (direct) {
        out[def.field] = direct.code;
        continue;
      }
      problems.push(
        row
          ? { field: def.field, fieldLabel: def.label, externalValue: text, reason: 'inactive_mapping', message: inactiveMapping(def.label, text, row.lovCode) }
          : { field: def.field, fieldLabel: def.label, externalValue: text, reason: 'unmapped', message: unmapped(def.label, text) },
      );
    }
    return { fields: out, problems };
  }

  /** Files the unresolved words of one failed record in the administrator's list (one row per word, counted). Never throws into the sync: the caller logs a failure to record. */
  async recordIssues(sourceId: number, entityType: string, problems: readonly ExternalValueProblem[], externalId: string, executionId: number | null): Promise<void> {
    if (!(VALUE_MAPPING_ENTITY_TYPES as readonly string[]).includes(entityType)) return;
    const type = entityType as ValueMappingEntityType;
    const now = new Date();
    for (const problem of problems) {
      const existing = await this.issues.findOne({ where: { source: { id: sourceId }, entityType: type, fieldName: problem.field, externalValue: problem.externalValue } });
      if (existing) {
        existing.occurrences += 1;
        existing.reason = problem.reason;
        existing.message = problem.message.slice(0, MESSAGE_MAX);
        existing.lastSeenAt = now;
        existing.lastExternalId = externalId;
        existing.lastExecutionId = executionId;
        await this.issues.save(existing);
        continue;
      }
      await this.issues.save(
        this.issues.create({
          source: { id: sourceId } as IntegrationSource,
          entityType: type,
          fieldName: problem.field,
          externalValue: problem.externalValue,
          reason: problem.reason,
          message: problem.message.slice(0, MESSAGE_MAX),
          occurrences: 1,
          firstSeenAt: now,
          lastSeenAt: now,
          lastExternalId: externalId,
          lastExecutionId: executionId,
        }),
      );
    }
  }

  // ── what an administrator sees and does ──────────────────────────────────────────────────────────

  async list(sourceId: number, query: ListValueMappingsQueryDto): Promise<ValueMappingResponseDto[]> {
    await this.requireSource(sourceId);
    const where: FindOptionsWhere<ExternalValueMapping> = { source: { id: sourceId } };
    if (query.entityType) where.entityType = query.entityType;
    if (query.fieldName) where.fieldName = query.fieldName;
    if (query.isActive !== undefined) where.isActive = query.isActive;
    const rows = await this.mappings.find({ where, order: { entityType: SORT_ORDER.ASC, fieldName: SORT_ORDER.ASC, externalValue: SORT_ORDER.ASC } });
    return this.toResponses(sourceId, rows);
  }

  async create(sourceId: number, dto: CreateValueMappingDto, actor: Actor): Promise<SaveValueMappingResponseDto> {
    await this.requireSource(sourceId);
    const def = this.fieldOf(dto.fieldName);
    if (dto.lovCategory !== undefined && dto.lovCategory !== def.category) {
      throw new BadRequestException(`${def.label} values map to the ${def.category} list, not ${dto.lovCategory}.`);
    }
    const externalValue = dto.externalValue.trim();
    if (externalValue === '') throw new BadRequestException('The external value cannot be blank.');
    const isActive = dto.isActive ?? true;
    const lovCode = await this.requireListCode(def, dto.lovCode, isActive);

    const duplicate = await this.mappings.findOne({ where: { source: { id: sourceId }, entityType: dto.entityType, fieldName: def.field, externalValue } });
    if (duplicate) throw new ConflictException(`"${externalValue}" is already mapped for ${def.label.toLowerCase()} on this source (to "${duplicate.lovCode}"). Change that mapping instead.`);
    const userId = actorUserId(actor) ?? null;
    let saved: ExternalValueMapping;
    try {
      saved = await this.mappings.save(
        this.mappings.create({ source: { id: sourceId } as IntegrationSource, entityType: dto.entityType, fieldName: def.field, externalValue, lovCategory: def.category, lovCode, isActive, createdBy: userId, updatedBy: userId }),
      );
    } catch (error) {
      if (isDuplicateKeyError(error)) throw new ConflictException(`"${externalValue}" is already mapped for ${def.label.toLowerCase()} on this source.`);
      throw error;
    }
    const cleared = isActive ? await this.clearIssue(sourceId, saved) : 0;
    await this.auditChange(sourceId, AUDIT_ACTION.CREATE, actor, { valueMapping: this.summary(saved) });
    return { ...(await this.toResponses(sourceId, [saved]))[0], clearedOccurrences: cleared };
  }

  async update(sourceId: number, mappingId: number, dto: UpdateValueMappingDto, actor: Actor): Promise<SaveValueMappingResponseDto> {
    const row = await this.requireMapping(sourceId, mappingId);
    if (dto.lovCode === undefined && dto.isActive === undefined) throw new BadRequestException('Nothing to change: send a new CCB code or isActive.');
    const def = this.fieldOf(row.fieldName);
    const before = this.summary(row);
    const isActive = dto.isActive ?? row.isActive;
    // a mapping that is (or becomes) active must point at an active list value; switching one off only needs the value to exist
    const lovCode = dto.lovCode !== undefined || (isActive && !row.isActive) ? await this.requireListCode(def, dto.lovCode ?? row.lovCode, isActive) : row.lovCode;
    row.lovCode = lovCode;
    row.isActive = isActive;
    row.updatedBy = actorUserId(actor) ?? null;
    const saved = await this.mappings.save(row);
    const cleared = saved.isActive ? await this.clearIssue(sourceId, saved) : 0;
    await this.auditChange(sourceId, AUDIT_ACTION.UPDATE, actor, { valueMapping: { before, after: this.summary(saved) } });
    return { ...(await this.toResponses(sourceId, [saved]))[0], clearedOccurrences: cleared };
  }

  async remove(sourceId: number, mappingId: number, actor: Actor): Promise<void> {
    const row = await this.requireMapping(sourceId, mappingId);
    await this.mappings.delete({ id: row.id });
    await this.auditChange(sourceId, AUDIT_ACTION.DELETE, actor, { valueMapping: this.summary(row) });
  }

  /**
   * The words of this source CCB could not resolve, each with the reason it gives NOW. A word that has become resolvable since (a mapping was saved, the list gained the value) is dropped from the list
   * here, so what comes back is exactly what still needs an administrator.
   */
  async listIssues(sourceId: number, query: ListValueIssuesQueryDto): Promise<ValueIssueResponseDto[]> {
    await this.requireSource(sourceId);
    const where: FindOptionsWhere<ExternalValueIssue> = { source: { id: sourceId } };
    if (query.entityType) where.entityType = query.entityType;
    if (query.fieldName) where.fieldName = query.fieldName;
    const rows = await this.issues.find({ where, order: { lastSeenAt: SORT_ORDER.DESC }, take: 200 });
    const out: ValueIssueResponseDto[] = [];
    for (const row of rows) {
      const def = this.fieldOf(row.fieldName);
      const { problems } = await this.resolve(sourceId, row.entityType, { [row.fieldName]: row.externalValue });
      if (problems.length === 0) {
        await this.issues.delete({ id: row.id });
        continue;
      }
      const now = problems[0];
      out.push({
        id: row.id,
        sourceId,
        entityType: row.entityType,
        fieldName: row.fieldName,
        fieldLabel: def.label,
        lovCategory: def.category,
        externalValue: row.externalValue,
        reason: now.reason,
        message: now.message,
        occurrences: row.occurrences,
        firstSeenAt: row.firstSeenAt.toISOString(),
        lastSeenAt: row.lastSeenAt.toISOString(),
        lastExternalId: row.lastExternalId ?? null,
      });
    }
    return out;
  }

  /** An administrator decides that a word will not be mapped: it leaves the list. The records that carried it stay in the retry queue until they are dismissed or fixed. */
  async dismissIssue(sourceId: number, issueId: number, actor: Actor): Promise<void> {
    const row = await this.issues.findOne({ where: { id: issueId, source: { id: sourceId } } });
    if (!row) throw new NotFoundException('Unmapped value not found');
    await this.issues.delete({ id: row.id });
    await this.auditChange(sourceId, AUDIT_ACTION.DELETE, actor, { dismissedUnmappedValue: { entityType: row.entityType, fieldName: row.fieldName, externalValue: row.externalValue } });
  }

  // ── internals ────────────────────────────────────────────────────────────────────────────────────

  private fieldOf(name: string): ListField {
    const def = LIST_FIELD_BY_NAME.get(name);
    if (!def) throw new BadRequestException(`"${name}" is not a field with a list of values.`);
    return def;
  }

  private async requireSource(sourceId: number): Promise<void> {
    if (!(await this.sources.findOne({ where: { id: sourceId }, select: { id: true } }))) throw new NotFoundException('Integration source not found');
  }

  private async requireMapping(sourceId: number, mappingId: number): Promise<ExternalValueMapping> {
    const row = await this.mappings.findOne({ where: { id: mappingId, source: { id: sourceId } } });
    if (!row) throw new NotFoundException('Value mapping not found');
    return row;
  }

  /** The code of an existing value of the field's CCB list (as the list spells it). A value that is not on the list is refused — a mapping never adds one; `mustBeActive`: and it has to be active. */
  private async requireListCode(def: ListField, code: string, mustBeActive: boolean): Promise<string> {
    const wanted = code.trim().toLowerCase();
    const hit = (await this.lov.findByCategory(def.category, true)).find((entry) => entry.code.toLowerCase() === wanted);
    if (!hit) {
      throw new BadRequestException(`"${code.trim()}" is not a value of the ${def.label.toLowerCase()} list (${def.category}). Add it to the list first: a mapping never creates a list value.`);
    }
    if (mustBeActive && !hit.isActive) {
      throw new BadRequestException(`"${hit.code}" is not active in the ${def.label.toLowerCase()} list. Reactivate it first, or choose an active value.`);
    }
    return hit.code;
  }

  /** The word has a usable mapping now: its row leaves the administrator's list. Returns how many times it had been met. */
  private async clearIssue(sourceId: number, mapping: ExternalValueMapping): Promise<number> {
    const issue = await this.issues.findOne({ where: { source: { id: sourceId }, entityType: mapping.entityType, fieldName: mapping.fieldName, externalValue: mapping.externalValue } });
    if (!issue) return 0;
    await this.issues.delete({ id: issue.id });
    return issue.occurrences;
  }

  private summary(row: ExternalValueMapping): Record<string, unknown> {
    return { id: row.id, entityType: row.entityType, fieldName: row.fieldName, externalValue: row.externalValue, lovCategory: row.lovCategory, lovCode: row.lovCode, isActive: row.isActive };
  }

  private async auditChange(sourceId: number, action: string, actor: Actor, newValue: Record<string, unknown>): Promise<void> {
    await this.audit.record({ moduleName: AUDIT_MODULE.INTEGRATION_SOURCES, entityId: sourceId, action, newValue }, undefined, actor);
  }

  private async toResponses(sourceId: number, rows: readonly ExternalValueMapping[]): Promise<ValueMappingResponseDto[]> {
    const categories = [...new Set(rows.map((row) => row.lovCategory))];
    const lists = new Map<string, Array<{ code: string; label: string; isActive: boolean }>>();
    for (const category of categories) lists.set(category, await this.lov.findByCategory(category, true));
    return rows.map((row) => {
      const entry = lists.get(row.lovCategory)?.find((candidate) => candidate.code === row.lovCode);
      return {
        id: row.id,
        sourceId,
        entityType: row.entityType,
        fieldName: row.fieldName,
        fieldLabel: LIST_FIELD_BY_NAME.get(row.fieldName)?.label ?? row.fieldName,
        externalValue: row.externalValue,
        lovCategory: row.lovCategory,
        lovCode: row.lovCode,
        lovLabel: entry?.label ?? null,
        lovCodeActive: entry?.isActive ?? false,
        isActive: row.isActive,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
    });
  }
}
