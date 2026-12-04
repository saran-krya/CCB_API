import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, Repository } from 'typeorm';
import { AuditService } from '../../../audit/audit.service';
import { AUDIT_ACTION, AUDIT_MODULE } from '../../../audit/audit.constants';
import { Actor, actorUserId } from '../../../common/security/actor';
import { PaginatedResult } from '../../../common/interfaces/paginated-result.interface';
import { paginate } from '../../../common/utils/pagination.util';
import { applySort } from '../../../common/utils/sort.util';
import type { DuplicateCandidate } from '../../meter/meter-duplicate.service';
import { METER_FIELD_LABEL, MeterKind, ownedMeterFields } from '../../meter/meter-origin.constants';
import { MasterMeterSyncHandler, MeterSyncHandler, SubMeterSyncHandler } from '../../meter/meter-sync.handlers';
import { BulkResolveMeterReviewsDto, BulkReviewItem, BulkReviewResult, METER_REVIEW_RESOLUTION, METER_REVIEW_SORT_COLUMNS, ListMeterReviewsQueryDto, MeterFieldDiffDto, MeterReviewCandidateDto, MeterReviewResponseDto, ResolveMeterReviewDto } from '../dto/meter-review.dto';
import { EntitySourceMapping, MappedEntityType } from '../entities/entity-source-mapping.entity';
import { IntegrationSource } from '../entities/integration-source.entity';
import { MeterSyncReview, MeterSyncReviewEntityType, MeterSyncReviewStatus } from '../entities/meter-sync-review.entity';
import { PARENT_FIELD_NAME } from '../integration.constants';
import { MeterReviewAccess } from '../integration-source-access';
import { ExternalValueMappingService, listValuesOf } from '../value-mapping/external-value-mapping.service';

export interface HoldMeterInput {
  source: IntegrationSource;
  entityType: MappedEntityType;
  externalId: string;
  externalUpdatedAt?: Date | null;
  payload: Record<string, unknown>;
  context: Record<string, unknown> | null;
  payloadHash: string;
  parentEntityId: number | null;
  candidates: DuplicateCandidate[];
  executionId: number;
}

const KIND_OF: Record<MeterSyncReviewEntityType, MeterKind> = { master_meters: MeterKind.MASTER, sub_meters: MeterKind.SUB };

/** How many linkable candidates one decision screen compares field by field. */
const DIFFED_CANDIDATES = 10;

const EVIDENCE_LABEL: Record<string, string> = {
  serial_number: 'same serial number',
  serial_number_other_category: 'same serial number on a meter of the other kind',
  dtu_id: 'same DTU id',
  property_mbus: 'same M-Bus address in the property',
  property_master: 'the property already has a master meter',
  master_mbus: 'same M-Bus address under the master meter',
  linked_meter_deleted: 'the CCB meter this record was linked to has been deleted',
};

/** Pure: the one-line reason shown on the sync record and the review list. */
export function describeCandidates(candidates: readonly DuplicateCandidate[]): string {
  const top = candidates[0];
  if (!top) return 'Possible duplicate of an existing meter.';
  const label = `${top.kind} meter ${top.code ?? `#${top.id}`}`;
  const why = top.evidence.map((e) => EVIDENCE_LABEL[e] ?? e).join(', ');
  const more = candidates.length > 1 ? ` (and ${candidates.length - 1} more)` : '';
  return top.evidence.includes('linked_meter_deleted')
    ? `The CCB ${label} this external record was linked to no longer exists${more}. Held for review; nothing was created or changed.`
    : `Possible duplicate of ${label}${more}: ${why}. Held for review; nothing was created or changed.`;
}

const sameValue = (a: unknown, b: unknown): boolean => {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  return typeof a === 'object' || typeof b === 'object' ? JSON.stringify(a) === JSON.stringify(b) : String(a) === String(b);
};

/** Pure: how the fields a source owns compare between a CCB meter and what the source sent. Only the fields the source SENT are compared: one it did not send is left alone by every sync. */
export function diffOwnedFields(owned: readonly string[], current: Record<string, unknown>, incoming: Record<string, unknown>): MeterFieldDiffDto[] {
  return owned
    .filter((field) => field in incoming)
    .map((field) => ({
      field,
      label: METER_FIELD_LABEL[field] ?? field,
      ccbValue: current[field] ?? null,
      sourceValue: incoming[field] ?? null,
      differs: !sameValue(current[field], incoming[field]),
    }));
}

/**
 * The review queue for external meters that look like meters CCB already holds. The engine puts a record here instead of creating it (`hold`); an administrator then decides:
 *   link    maps the external record to one of the listed CCB meters of the SAME kind. The decision writes a mapping only — no field of the CCB meter — and the CCB meter keeps its origin.
 *           From then on the source owns the fields listed on the review: the next time the source sends a CHANGE for this meter, those fields are overwritten with the source's values (a field
 *           where CCB and the source differ today stays as it is until then). The decision screen shows both values side by side and says so.
 *   create  creates the external record as a separate EXTERNAL meter. Refused while a unique identifier (a serial number included, on either kind of meter) still collides with a listed meter.
 *   reject  keeps the record out of the inventory. It stays on file and later syncs skip it.
 * Who may decide: running a sync (INTEGRATION_SOURCE_SYNC) opens the queue and rejecting; CREATE additionally needs METER_INVENTORY_CREATE and LINK METER_MAPPING — checked here, with the access the
 * controller worked out from the live permission set. A decision that creates a meter writes the meter, its mapping and the decision in ONE transaction.
 * Every decision is audited with who, when, what and why. None of them installs, assigns or removes a meter, or touches a reading.
 */
@Injectable()
export class MeterSyncReviewService {
  constructor(
    @InjectRepository(MeterSyncReview) private readonly reviews: Repository<MeterSyncReview>,
    @InjectRepository(EntitySourceMapping) private readonly mappings: Repository<EntitySourceMapping>,
    private readonly masterMeterSync: MasterMeterSyncHandler,
    private readonly subMeterSync: SubMeterSyncHandler,
    private readonly audit: AuditService,
    private readonly valueMappings: ExternalValueMappingService,
  ) {}

  private handlerFor(entityType: MeterSyncReviewEntityType): MeterSyncHandler {
    return entityType === 'master_meters' ? this.masterMeterSync : this.subMeterSync;
  }

  findForRecord(sourceId: number, entityType: MappedEntityType, externalId: string): Promise<MeterSyncReview | null> {
    return this.reviews.findOne({ where: { source: { id: sourceId }, entityType: entityType as MeterSyncReviewEntityType, externalId } });
  }

  /** Records (or refreshes) the review for an external meter. A record that arrives again while pending replaces what was kept, so the administrator always decides on the latest data. */
  async hold(input: HoldMeterInput): Promise<MeterSyncReview> {
    const existing = await this.findForRecord(input.source.id, input.entityType, input.externalId);
    const row = existing ?? this.reviews.create({ source: input.source, entityType: input.entityType as MeterSyncReviewEntityType, externalId: input.externalId });
    Object.assign(row, {
      externalUpdatedAt: input.externalUpdatedAt ?? null,
      executionId: input.executionId,
      payload: input.payload,
      context: input.context,
      payloadHash: input.payloadHash,
      parentEntityId: input.parentEntityId,
      candidates: input.candidates,
      status: MeterSyncReviewStatus.PENDING,
      resolvedEntityId: null,
      resolvedBy: null,
      resolvedAt: null,
      resolutionNote: null,
    });
    return this.reviews.save(row);
  }

  /** The record no longer matches anything and the engine created it normally: a pending review for it is closed. */
  async markCreatedIfPending(sourceId: number, entityType: MappedEntityType, externalId: string, entityId: number): Promise<void> {
    const existing = await this.findForRecord(sourceId, entityType, externalId);
    if (!existing || existing.status !== MeterSyncReviewStatus.PENDING) return;
    existing.status = MeterSyncReviewStatus.CREATED;
    existing.resolvedEntityId = entityId;
    existing.resolvedAt = new Date();
    existing.resolutionNote = 'Created automatically: it no longer matched an existing meter.';
    await this.reviews.save(existing);
  }

  async list(sourceId: number, query: ListMeterReviewsQueryDto): Promise<PaginatedResult<MeterReviewResponseDto>> {
    const qb = this.reviews.createQueryBuilder('r').leftJoin('r.source', 's').addSelect(['s.id', 's.name']).where('r.source = :sourceId', { sourceId });
    if (query.status) qb.andWhere('r.status = :status', { status: query.status });
    applySort(qb, METER_REVIEW_SORT_COLUMNS, query, { key: 'updatedAt' });
    const result = await paginate(qb, query);
    return { ...result, items: result.items.map((row) => this.toResponse(row)) };
  }

  /**
   * One review for its decision screen: what the source sent, the CCB meters it may duplicate and, for each meter of the same kind that can be linked, how the fields the source owns compare — so the
   * administrator sees what a link leaves as it is and what the source may overwrite later. Nothing is written.
   */
  async getOne(id: number): Promise<MeterReviewResponseDto> {
    const review = await this.load(id, true);
    const response = this.toResponse(review);
    if (review.status !== MeterSyncReviewStatus.PENDING) return response;

    const handler = this.handlerFor(review.entityType);
    const kind = KIND_OF[review.entityType];
    const owned = ownedMeterFields(kind, review.source.ownershipRules);
    const sentRaw = Object.fromEntries(Object.entries(review.payload ?? {}).filter(([field]) => owned.includes(field)));
    // the source's list words as CCB codes (through its value mappings); one with no mapping is a problem of the source's data, said once, and left out of the comparison
    const resolution = await this.valueMappings.resolve(review.source.id, review.entityType, sentRaw);
    const sent = Object.fromEntries(Object.entries(resolution.fields).filter(([field]) => !resolution.problems.some((problem) => problem.field === field)));
    const preview = await handler.preview(sent);

    const candidates: MeterReviewCandidateDto[] = [];
    let diffed = 0;
    for (const candidate of review.candidates ?? []) {
      const comparable = candidate.kind === kind && !candidate.evidence.includes('linked_meter_deleted') && diffed < DIFFED_CANDIDATES;
      const current = comparable ? await handler.currentValues(candidate.id) : null;
      if (current) diffed++;
      candidates.push(current ? { ...candidate, fieldDiffs: diffOwnedFields(owned, current, preview.values) } : candidate);
    }
    return { ...response, candidates, ownedFields: owned, sourceProblems: [...resolution.problems.map((problem) => problem.message), ...preview.errors] };
  }

  /** How many external meters of this source wait for a decision (the source page's badge). */
  countPending(sourceId: number): Promise<number> {
    return this.reviews.count({ where: { source: { id: sourceId }, status: MeterSyncReviewStatus.PENDING } });
  }

  /**
   * One decision for many held meters of ONE source, with a preview first. Without `confirm` nothing is written: each review is judged exactly as the single decision would judge it and reported as
   * "would apply" or "left for a person" with the reason. With `confirm` each applicable review is decided through `resolve` — the same permissions, the same checks, the same transaction and audit entry
   * as deciding it by hand — and one that fails does not stop the others. Reject needs no meter permission; create needs METER_INVENTORY_CREATE; link needs METER_MAPPING (checked once, up front).
   * A link is bulk-applied only where it is unambiguous (exactly one meter of the same kind that still exists); a create only where nothing blocks it.
   */
  async bulkResolve(sourceId: number, dto: BulkResolveMeterReviewsDto, actor: Actor, access: MeterReviewAccess): Promise<BulkReviewResult> {
    if (dto.resolution === METER_REVIEW_RESOLUTION.CREATE && !access.createMeter) {
      throw new ForbiddenException('Creating meters from reviews needs the METER_INVENTORY_CREATE permission, which running a sync does not include.');
    }
    if (dto.resolution === METER_REVIEW_RESOLUTION.LINK && !access.mapMeter) {
      throw new ForbiddenException('Linking external meters to CCB meters needs the METER_MAPPING permission, which running a sync does not include.');
    }
    const ids = [...new Set(dto.reviewIds)];
    const rows = await this.reviews.find({ where: { id: In(ids), source: { id: sourceId } } });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const items: BulkReviewItem[] = [];
    for (const id of ids) {
      const review = byId.get(id);
      if (!review) {
        items.push({ reviewId: id, externalId: null, outcome: 'skipped', reason: 'Not a review of this source.' });
        continue;
      }
      const verdict = await this.judgeForBulk(review, dto.resolution);
      if (!verdict.ok) {
        items.push({ reviewId: id, externalId: review.externalId, outcome: 'skipped', reason: verdict.reason });
        continue;
      }
      if (!dto.confirm) {
        items.push({ reviewId: id, externalId: review.externalId, outcome: 'would_apply', ...(verdict.candidateId !== undefined ? { candidateId: verdict.candidateId } : {}) });
        continue;
      }
      try {
        await this.resolve(id, { resolution: dto.resolution, ...(verdict.candidateId !== undefined ? { candidateId: verdict.candidateId } : {}), ...(dto.note ? { note: dto.note } : {}) }, actor, access);
        items.push({ reviewId: id, externalId: review.externalId, outcome: 'applied', ...(verdict.candidateId !== undefined ? { candidateId: verdict.candidateId } : {}) });
      } catch (error) {
        items.push({ reviewId: id, externalId: review.externalId, outcome: 'failed', reason: error instanceof Error ? error.message : 'The decision could not be saved.' });
      }
    }
    const count = (outcome: string) => items.filter((item) => item.outcome === outcome).length;
    return {
      confirmed: !!dto.confirm,
      resolution: dto.resolution,
      items,
      counts: { applicable: count('would_apply') + count('applied'), applied: count('applied'), skipped: count('skipped'), failed: count('failed') },
    };
  }

  /** Whether one review can be decided in bulk, and for a link which meter it goes to. Read-only. */
  private async judgeForBulk(review: MeterSyncReview, resolution: string): Promise<{ ok: true; candidateId?: number } | { ok: false; reason: string }> {
    if (review.status !== MeterSyncReviewStatus.PENDING) return { ok: false, reason: 'Already decided.' };
    if (resolution === METER_REVIEW_RESOLUTION.REJECT) return { ok: true };
    const handler = this.handlerFor(review.entityType);
    if (resolution === METER_REVIEW_RESOLUTION.LINK) {
      const kind = KIND_OF[review.entityType];
      const linkable = (review.candidates ?? []).filter((c) => c.kind === kind && !c.evidence.includes('linked_meter_deleted'));
      if (linkable.length !== 1) return { ok: false, reason: linkable.length === 0 ? 'No CCB meter of the same kind to link to.' : linkable.length + ' CCB meters could be linked: choose one by hand.' };
      try {
        await handler.findOneEntity(linkable[0].id);
      } catch {
        return { ok: false, reason: 'The CCB meter it would be linked to no longer exists.' };
      }
      return { ok: true, candidateId: linkable[0].id };
    }
    const blocking = (await handler.findDuplicateCandidates(review.payload ?? {}, review.parentEntityId)).filter((c) => c.blocksCreate);
    return blocking.length > 0 ? { ok: false, reason: describeCandidates(blocking).replace(/ Held for review.*$/, '') } : { ok: true };
  }

  async resolve(id: number, dto: ResolveMeterReviewDto, actor: Actor, access: MeterReviewAccess): Promise<MeterReviewResponseDto> {
    const review = await this.load(id);
    if (review.status !== MeterSyncReviewStatus.PENDING) throw new ConflictException('This review was already resolved.');
    // Running a sync opens the queue; it does not carry the meter permissions. Creating a meter is inventory management, and linking is meter mapping.
    if (dto.resolution === METER_REVIEW_RESOLUTION.CREATE && !access.createMeter) {
      throw new ForbiddenException('Creating a meter from a review needs the METER_INVENTORY_CREATE permission, which running a sync does not include.');
    }
    if (dto.resolution === METER_REVIEW_RESOLUTION.LINK && !access.mapMeter) {
      throw new ForbiddenException('Linking an external meter to a CCB meter needs the METER_MAPPING permission, which running a sync does not include.');
    }
    const handler = this.handlerFor(review.entityType);
    const kind = KIND_OF[review.entityType];
    const entityType = review.entityType as MappedEntityType;
    const candidates = review.candidates ?? [];
    const payload = review.payload ?? {};
    let entityId: number | null = null;

    if (dto.resolution === METER_REVIEW_RESOLUTION.LINK) {
      const candidate = candidates.find((c) => c.id === dto.candidateId && c.kind === kind);
      if (!candidate) throw new BadRequestException('Choose one of the listed meters of the same kind to link to.');
      await handler.findOneEntity(candidate.id); // still there? (a 404 here is the honest answer)
      entityId = candidate.id;
      // the mapping and the decision are written together: a link is either fully made or not at all
      await this.reviews.manager.transaction(async (manager) => {
        await this.mapWithin(manager, review, entityType, candidate.id);
        this.finish(review, MeterSyncReviewStatus.LINKED, candidate.id, actor, dto);
        await manager.save(MeterSyncReview, review);
      });
    } else if (dto.resolution === METER_REVIEW_RESOLUTION.CREATE) {
      const blocking = (await handler.findDuplicateCandidates(payload, review.parentEntityId)).filter((c) => c.blocksCreate);
      if (blocking.length > 0) {
        throw new ConflictException(
          `This meter cannot be created next to ${blocking[0].kind} meter ${blocking[0].code ?? `#${blocking[0].id}`}: ${describeCandidates(blocking).replace(/ Held for review.*$/, '')} Link it to that meter, or reject it.`,
        );
      }
      // the meter is created with CCB list codes: the source's words go through its value mappings again NOW (a mapping may have changed since the record was held); a word with no mapping creates nothing
      const resolution = await this.valueMappings.resolve(review.source.id, review.entityType, payload);
      if (resolution.problems.length > 0) {
        throw new BadRequestException(`This meter was not created: ${resolution.problems.map((problem) => problem.message).join(' ')}`);
      }
      const parentField = PARENT_FIELD_NAME[entityType];
      // the meter, its mapping and the decision are ONE transaction: a failure of any of them leaves no meter behind
      const created = await handler.create(
        { ...resolution.fields, ...(parentField && review.parentEntityId !== null ? { [parentField]: review.parentEntityId } : {}), originSourceId: review.source.id },
        actorUserId(actor),
        actor,
        {
          afterCreate: async (manager, row) => {
            await this.mapWithin(manager, review, entityType, row.id);
            this.finish(review, MeterSyncReviewStatus.CREATED, row.id, actor, dto);
            await manager.save(MeterSyncReview, review);
          },
        },
      );
      entityId = created.id;
    } else {
      this.finish(review, MeterSyncReviewStatus.REJECTED, null, actor, dto);
      await this.reviews.save(review);
    }

    await this.audit.record(
      {
        moduleName: AUDIT_MODULE.INTEGRATION_SOURCES,
        entityId: review.source.id,
        action: AUDIT_ACTION.UPDATE,
        newValue: { meterReview: { id: review.id, resolution: dto.resolution, entityType: review.entityType, externalId: review.externalId, meterId: entityId, note: review.resolutionNote } },
      },
      undefined,
      actor,
    );
    if (dto.resolution === METER_REVIEW_RESOLUTION.LINK && entityId !== null) {
      // the meter's own history says where it came from and who linked it
      await this.audit.record(
        { moduleName: AUDIT_MODULE.METER, entityId, action: AUDIT_ACTION.UPDATE, newValue: { linkedToIntegrationSource: review.source.name ?? review.source.id, externalId: review.externalId } },
        undefined,
        actor,
      );
    }
    return this.toResponse(review);
  }

  /** Sets what a decision leaves on the review (not saved here: every caller saves it in its own transaction). */
  private finish(review: MeterSyncReview, status: MeterSyncReviewStatus, entityId: number | null, actor: Actor, dto: ResolveMeterReviewDto): void {
    review.status = status;
    review.resolvedEntityId = entityId;
    review.resolvedBy = actorUserId(actor) ?? null;
    review.resolvedAt = new Date();
    review.resolutionNote = dto.note?.trim() ? dto.note.trim().slice(0, 500) : null;
  }

  /**
   * Writes the mapping between the external record and the CCB meter, inside the caller's transaction. A record is never mapped twice and a CCB meter is never mapped to two records of one source. A
   * link that already exists for this external id but points at a CCB meter that NO LONGER EXISTS is a stale link: this decision replaces it (a live link is never replaced here).
   */
  private async mapWithin(manager: EntityManager, review: MeterSyncReview, entityType: MappedEntityType, entityId: number): Promise<void> {
    const sourceRef = { id: review.source.id } as IntegrationSource;
    const mappings = manager.getRepository(EntitySourceMapping);
    const current = await mappings.findOne({ where: { source: { id: sourceRef.id }, externalId: review.externalId, entityType } });
    if (current) {
      if (await this.handlerFor(review.entityType).exists(current.entityId)) throw new ConflictException('This external meter is already mapped to a CCB meter.');
      await mappings.delete({ id: current.id });
    }
    const other = await mappings.findOne({ where: { entityType, entityId, source: { id: sourceRef.id } } });
    if (other) throw new ConflictException(`That meter is already linked to this source as "${other.externalId}".`);
    const now = new Date();
    const externalValues = listValuesOf(review.payload ?? {});
    await mappings.save(
      mappings.create({
        entityType,
        entityId,
        source: sourceRef,
        externalId: review.externalId,
        externalUpdatedAt: review.externalUpdatedAt,
        lastSyncedAt: now,
        lastSeenAt: now,
        syncHash: review.payloadHash,
        externalContext: review.context,
        // the words the source sent for the meter's lists, as sent
        ...(externalValues ? { externalValues } : {}),
      }),
    );
  }

  /** `withOwnership`: also loads the source's ownership rules (the decision screen needs them; the list does not). */
  private async load(id: number, withOwnership = false): Promise<MeterSyncReview> {
    const qb = this.reviews.createQueryBuilder('r').leftJoin('r.source', 's').addSelect(withOwnership ? ['s.id', 's.name', 's.ownershipRules'] : ['s.id', 's.name']).where('r.id = :id', { id });
    const review = await qb.getOne();
    if (!review) throw new NotFoundException('Meter review not found');
    return review;
  }

  private toResponse(row: MeterSyncReview): MeterReviewResponseDto {
    return {
      id: row.id,
      sourceId: row.source.id,
      sourceName: row.source.name,
      entityType: row.entityType,
      kind: KIND_OF[row.entityType],
      externalId: row.externalId,
      externalUpdatedAt: row.externalUpdatedAt ? row.externalUpdatedAt.toISOString() : null,
      status: row.status,
      payload: row.payload ?? {},
      context: row.context ?? null,
      candidates: row.candidates ?? [],
      parentEntityId: row.parentEntityId ?? null,
      resolvedEntityId: row.resolvedEntityId ?? null,
      resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
      resolutionNote: row.resolutionNote ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}
