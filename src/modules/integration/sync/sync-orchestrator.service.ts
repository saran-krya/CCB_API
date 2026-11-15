import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import { Repository } from 'typeorm';
import { CronTime } from 'cron';
import { CommunityService } from '../../community/community.service';
import { DevelopmentService } from '../../development/development.service';
import { PhaseService } from '../../phase/phase.service';
import { PropertyService } from '../../property/property.service';
import { UnitService } from '../../unit/unit.service';
import { Actor, SYSTEM_ACTOR } from '../../../common/security/actor';
import { decryptSecret } from '../../../common/utils/encryption.util';
import { isDuplicateKeyError } from '../../../common/utils/db-error.util';
import { GenericRestAdapter } from '../adapters/generic-rest.adapter';
import { MockAdapter } from '../adapters/mock.adapter';
import { NormalizedExternalRecord, ProviderAdapter } from '../adapters/provider-adapter.interface';
import { IntegrationSource, IntegrationSourceType } from '../entities/integration-source.entity';
import { EntitySourceMapping, MappedEntityType } from '../entities/entity-source-mapping.entity';
import { SyncSourceLock } from '../entities/sync-source-lock.entity';
import { SyncExecution, SyncExecutionStatus, SyncTriggerType, SyncType } from '../entities/sync-execution.entity';
import { ConflictResolution, SyncRecordAction, SyncRecordResult } from '../entities/sync-record-result.entity';
import { OWNABLE_FIELDS_BY_ENTITY, PARENT_ENTITY_TYPE, REQUIRED_FIELDS_BY_ENTITY } from '../integration.constants';

/** Thrown for a record that will fail identically on every retry with the SAME external data (a required
 *  field is genuinely missing/empty) — the external record itself needs to change, or the source's field
 *  mapping does; retrying alone never helps. */
class MissingRequiredFieldError extends Error {}

/** Thrown when a record's parent has not been synced yet — unlike a missing field, this is purely a
 *  SEQUENCING problem: the exact same record succeeds once its parent exists, with no change to the
 *  external data at all. Deliberately a DIFFERENT class from `MissingRequiredFieldError` so
 *  `SyncRecordResult.retryable` tells them apart — this is exactly what "Retry Failed Records" (sync the
 *  parent, then retry) depends on. */
class UnresolvedParentError extends Error {}

interface HierarchyService {
  create(dto: Record<string, unknown>, actorId?: number, actor?: Actor): Promise<{ id: number }>;
  update(id: number, dto: Record<string, unknown>, actorId?: number, actor?: Actor): Promise<{ id: number }>;
  findOneEntity(id: number): Promise<Record<string, unknown> & { id: number }>;
}

interface RunSyncOptions {
  syncType: SyncType;
  /** Defaults to the source's own `supportedEntities`. Always processed in hierarchy order (Community before
   *  Development before Phase before Property before Unit) regardless of the order given here — a child
   *  can never be processed before the parent it might reference. */
  entityTypes?: MappedEntityType[];
  triggerType: SyncTriggerType;
  /** The administrator who clicked a manual sync action. Omit for scheduled/webhook runs. */
  triggeredByUserId?: number;
}

const PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 500;
const PAGE_FETCH_RETRY_DELAYS_MS = [500, 1500, 4500];
/** A lock older than this is treated as abandoned (the process that claimed it crashed or was killed before
 *  ever reaching the `finally` that releases it) and may be forcibly reclaimed, rather than permanently
 *  blocking all future syncs for that source. Generous on purpose — long enough that no real, healthy sync
 *  of a reasonably-sized dataset should ever still be running at this age. */
export const STALE_LOCK_MS = 60 * 60 * 1000;
const HIERARCHY_ORDER: MappedEntityType[] = [
  MappedEntityType.COMMUNITY,
  MappedEntityType.DEVELOPMENT,
  MappedEntityType.PHASE,
  MappedEntityType.PROPERTY,
  MappedEntityType.UNIT,
];
const PARENT_FIELD_NAME: Partial<Record<MappedEntityType, string>> = {
  [MappedEntityType.DEVELOPMENT]: 'communityId',
  [MappedEntityType.PHASE]: 'developmentId',
  [MappedEntityType.UNIT]: 'propertyId',
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** `syncFrequency`'s friendly presets resolve by simple arithmetic; anything else is treated as a raw cron
 *  expression ("custom supported schedule") via the real `cron` package `@nestjs/schedule` itself depends on
 *  — not a hand-rolled parser. An unparseable value yields `null` (no schedule) rather than throwing.
 *
 *  Uses `CronTime.getNextDateFrom(from)`, not `CronJob(...).nextDate()` — `CronJob`'s own `nextDate()` always
 *  computes relative to the real wall-clock instant it's called at, silently ignoring any `from` passed to
 *  THIS function entirely. That's indistinguishable from correct at the one call site that matters today
 *  (both `create()`/`update()` pass "now", and `runClaimedSync` passes `finishedAt`, which is itself always
 *  "now" at the moment it's set) but is a real contract violation of this function's own signature — and
 *  would silently miscompute for any future caller that legitimately anchors to a non-"now" instant (e.g. a
 *  backfill recomputing schedules from a past completion time). `CronTime` is the same package's lower-level
 *  primitive `CronJob` itself is built on, so the two share identical field-parsing/timezone semantics —
 *  confirmed empirically to return bit-for-bit the same instant as `CronJob(...).nextDate()` when both are
 *  anchored to the same "now". */
export function computeNextScheduledSync(syncFrequency: string | null | undefined, from: Date): Date | null {
  if (!syncFrequency || syncFrequency === 'manual' || syncFrequency === 'webhook') return null;
  if (syncFrequency === 'every_15_minutes') return new Date(from.getTime() + 15 * 60 * 1000);
  if (syncFrequency === 'hourly') return new Date(from.getTime() + 60 * 60 * 1000);
  if (syncFrequency === 'daily') return new Date(from.getTime() + 24 * 60 * 60 * 1000);
  try {
    return new CronTime(syncFrequency).getNextDateFrom(from).toJSDate();
  } catch {
    return null;
  }
}

/**
 * Phase 2 ("Integration Synchronization Engine" — see docs/SOURCE_REGISTRY_FOUNDATION.md). The one place
 * that actually writes synced data: External Source -> ProviderAdapter (normalizes) -> HERE (validate,
 * resolve parents, apply field ownership, detect conflicts) -> the five EXISTING hierarchy services (create/
 * update, reusing all their validation/audit logic unchanged) -> Database -> SyncExecution/SyncRecordResult.
 *
 * Deliberately sequential, never parallel, within one run: one `IntegrationSource` has at most one RUNNING
 * `SyncExecution` at a time (enforced below), and records within it are processed one at a time in hierarchy
 * order. This trades raw throughput for the much simpler correctness argument a sync engine actually needs —
 * no cross-record race on the same CCB entity, no need for row-level locking beyond what each entity
 * service's own `save()` already does.
 *
 * **Conflict rule** (`findConflictingSource`): before applying field F (which THIS source is allowed to own)
 * to a CCB record, check every OTHER enabled source that also has a live mapping to the SAME CCB record. If
 * one of them is ALSO configured to own field F, the incoming value is never applied silently — it is
 * recorded as a conflict (`SyncRecordResult.action = 'conflict'`, `conflictResolution: 'pending'`) for an
 * administrator to reconcile. A source with no contender for a field it owns just updates it normally; this
 * only fires when two sources are BOTH configured to own the same field on the same record.
 */
@Injectable()
export class SyncOrchestratorService {
  constructor(
    @InjectRepository(IntegrationSource) private readonly sources: Repository<IntegrationSource>,
    @InjectRepository(EntitySourceMapping) private readonly mappings: Repository<EntitySourceMapping>,
    @InjectRepository(SyncExecution) private readonly executions: Repository<SyncExecution>,
    @InjectRepository(SyncRecordResult) private readonly recordResults: Repository<SyncRecordResult>,
    @InjectRepository(SyncSourceLock) private readonly sourceLocks: Repository<SyncSourceLock>,
    private readonly genericRestAdapter: GenericRestAdapter,
    private readonly mockAdapter: MockAdapter,
    private readonly communityService: CommunityService,
    private readonly developmentService: DevelopmentService,
    private readonly phaseService: PhaseService,
    private readonly propertyService: PropertyService,
    private readonly unitService: UnitService,
  ) {}

  private hierarchyServiceFor(entityType: MappedEntityType): HierarchyService {
    // Each concrete service's create/update/findOneEntity signatures differ only in their DTO/entity type —
    // the orchestrator's fields are validated against OWNABLE_FIELDS_BY_ENTITY/REQUIRED_FIELDS_BY_ENTITY
    // before they ever reach here, so this uniform dynamic-dispatch cast is safe despite the loose typing.
    const map: Record<MappedEntityType, unknown> = {
      [MappedEntityType.COMMUNITY]: this.communityService,
      [MappedEntityType.DEVELOPMENT]: this.developmentService,
      [MappedEntityType.PHASE]: this.phaseService,
      [MappedEntityType.PROPERTY]: this.propertyService,
      [MappedEntityType.UNIT]: this.unitService,
    };
    return map[entityType] as HierarchyService;
  }

  private adapterFor(source: IntegrationSource): ProviderAdapter {
    return source.sourceType === IntegrationSourceType.TEST_MOCK ? this.mockAdapter : this.genericRestAdapter;
  }

  async runSync(sourceId: number, options: RunSyncOptions): Promise<SyncExecution> {
    const source = await this.sources.findOne({
      where: { id: sourceId },
      select: {
        id: true, name: true, code: true, sourceType: true, providerKey: true, enabled: true,
        supportedEntities: true, fieldMapping: true, ownershipRules: true, syncDirection: true,
        syncFrequency: true, authConfigEncrypted: true, isSystem: true, lastSyncedAt: true,
        nextScheduledSyncAt: true, updatedBy: true, createdAt: true, updatedAt: true,
      },
    });
    if (!source) throw new NotFoundException('Integration source not found');
    if (!source.enabled) throw new ConflictException('Cannot sync a disabled source. Enable it first.');
    if (source.sourceType === IntegrationSourceType.INTERNAL_MANUAL) {
      throw new ConflictException('The built-in Manual source has no external counterpart to sync from.');
    }

    // The real, atomic "one sync running per source" guard — see SyncSourceLock's own doc comment for why a
    // plain findOne-for-a-RUNNING-row check (the earlier version of this method) is NOT atomic and can let
    // two genuinely concurrent callers both proceed, each creating real, duplicate CCB entities before
    // either one's EntitySourceMapping insert (the only thing that WAS uniquely constrained) ever ran.
    await this.claimSourceLock(sourceId);
    try {
      return await this.runClaimedSync(source, options);
    } finally {
      await this.releaseSourceLock(sourceId);
    }
  }

  /** Attempts to atomically claim the lock row for `sourceId`. A plain `insert()` either succeeds (no row
   *  existed) or throws a duplicate-key error (one already does) — there is no separate read-then-write step
   *  for a race to land inside. On a duplicate-key failure, re-reads the existing lock and forcibly reclaims
   *  it ONLY if it is old enough to be abandoned (`STALE_LOCK_MS`) — the reclaim itself is an
   *  `UPDATE ... WHERE source_id = ? AND locked_at = ?`, which is equally atomic (it can only ever actually
   *  update 0 or 1 row): if some OTHER caller reclaimed or refreshed the same stale lock a moment earlier,
   *  this caller's `affected` count comes back 0 and it correctly backs off instead of proceeding anyway. */
  private async claimSourceLock(sourceId: number): Promise<void> {
    const now = new Date();
    try {
      await this.sourceLocks.insert({ sourceId, lockedAt: now });
      return;
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
    }

    const existing = await this.sourceLocks.findOne({ where: { sourceId } });
    if (existing && now.getTime() - existing.lockedAt.getTime() > STALE_LOCK_MS) {
      const result = await this.sourceLocks
        .createQueryBuilder()
        .update(SyncSourceLock)
        .set({ lockedAt: now })
        .where('source_id = :sourceId AND locked_at = :existingLockedAt', { sourceId, existingLockedAt: existing.lockedAt })
        .execute();
      if ((result.affected ?? 0) > 0) return;
    }
    throw new ConflictException('A sync is already running for this source.');
  }

  private async releaseSourceLock(sourceId: number): Promise<void> {
    await this.sourceLocks.delete({ sourceId });
  }

  /** The actual sync run, assumed to hold `sourceId`'s lock for its entire duration — split out from
   *  `runSync` only so the lock's acquire/release wraps this cleanly in one try/finally. */
  private async runClaimedSync(source: IntegrationSource, options: RunSyncOptions): Promise<SyncExecution> {
    // "Sync Selected Entities" may only narrow to a SUBSET of what this source is actually configured to
    // supply — never request an entity type outside supportedEntities, regardless of what the caller asks.
    const supported = (source.supportedEntities ?? []) as MappedEntityType[];
    const requested = options.entityTypes?.length ? options.entityTypes.filter((t) => supported.includes(t)) : supported;
    const entityTypes = HIERARCHY_ORDER.filter((t) => requested.includes(t));
    if (entityTypes.length === 0) {
      throw new BadRequestException('This source has no supported entities configured to sync.');
    }

    const authConfig = source.authConfigEncrypted
      ? (JSON.parse(decryptSecret(source.authConfigEncrypted)) as Record<string, unknown>)
      : {};
    const adapter = this.adapterFor(source);

    let execution = await this.executions.save(this.executions.create({
      source,
      triggerType: options.triggerType,
      syncType: options.syncType,
      entityTypes,
      status: SyncExecutionStatus.RUNNING,
      startedAt: new Date(),
      triggeredBy: options.triggeredByUserId ?? null,
      checkpoint: {},
      // Explicit, not left to the column's DB-level default: this in-memory object is incremented
      // (`execution.recordsCreated++` etc.) immediately after this call, before any round-trip could
      // repopulate a server-computed default onto it — relying on the default here would silently start
      // every counter at `undefined` and poison every increment to NaN.
      recordsFetched: 0, recordsCreated: 0, recordsUpdated: 0, recordsSkipped: 0, recordsFailed: 0,
    }));

    const actor: Actor = options.triggeredByUserId
      ? { kind: 'user', id: options.triggeredByUserId, roleNames: [] }
      : { kind: 'system' };

    try {
      for (const entityType of entityTypes) {
        await this.syncOneEntityType(source, entityType, adapter, authConfig, options.syncType, execution, actor);
      }
      execution.status = execution.recordsFailed === 0
        ? SyncExecutionStatus.SUCCEEDED
        : (execution.recordsCreated + execution.recordsUpdated + execution.recordsSkipped > 0
          ? SyncExecutionStatus.PARTIALLY_FAILED
          : SyncExecutionStatus.FAILED);
    } catch (error) {
      execution.status = SyncExecutionStatus.FAILED;
      execution.errorSummary = this.truncate(error instanceof Error ? error.message : 'Unknown error while fetching from the source.');
    }

    const finishedAt = new Date();
    execution.finishedAt = finishedAt;
    execution = await this.executions.save(execution);

    if (execution.status !== SyncExecutionStatus.FAILED) {
      source.lastSyncedAt = finishedAt;
    }
    source.nextScheduledSyncAt = computeNextScheduledSync(source.syncFrequency, finishedAt);
    await this.sources.save(source);

    return execution;
  }

  /** Re-runs a full sync scoped to only the entity types that had retryable failures on `executionId`. A
   *  targeted "retry just these external ids" was deliberately not built — no adapter contract (including
   *  the generic REST one) offers "fetch by id list", so inventing one here would be exactly the kind of
   *  fabricated capability this phase's spec forbids. The full re-fetch is safe and cheap: every
   *  already-successful record is skipped immediately via its unchanged `syncHash`. */
  async retryFailedRecords(executionId: number, triggeredByUserId?: number): Promise<SyncExecution> {
    const original = await this.executions.findOne({ where: { id: executionId }, relations: { source: true } });
    if (!original) throw new NotFoundException('Sync execution not found');

    const failed = await this.recordResults.find({
      where: { execution: { id: executionId }, action: SyncRecordAction.FAILED, retryable: true },
    });
    if (failed.length === 0) throw new BadRequestException('This execution has no retryable failed records.');

    const entityTypes = [...new Set(failed.map((r) => r.entityType))];
    return this.runSync(original.source.id, {
      syncType: SyncType.FULL,
      entityTypes,
      triggerType: SyncTriggerType.MANUAL,
      triggeredByUserId,
    });
  }

  /** The webhook path's entry point — called by `SyncWebhookController` AFTER signature verification and
   *  duplicate-event rejection have already passed. Reuses the exact same `processRecord` the polling path
   *  uses (field mapping, ownership, conflict detection, create-or-update through the real hierarchy
   *  services) for ONE record, wrapped in its own single-record `SyncExecution` so it shows up in the same
   *  sync history as every polled run — "event processing history" from the spec is this table, not a
   *  second one. Always attributed to the system actor: a webhook delivery is never a human's action. */
  async processWebhookEvent(sourceId: number, entityType: MappedEntityType, payload: Record<string, unknown>): Promise<SyncExecution> {
    const source = await this.sources.findOne({ where: { id: sourceId } });
    if (!source) throw new NotFoundException('Integration source not found');
    if (!source.enabled) throw new ConflictException('Cannot process a webhook for a disabled source.');

    const adapter = this.adapterFor(source);
    if (!adapter.supportsWebhook) {
      throw new BadRequestException('This source\'s connector does not support webhook delivery.');
    }
    if (!(source.supportedEntities ?? []).includes(entityType)) {
      throw new BadRequestException(`This source is not configured to support ${entityType}.`);
    }

    // Same real lock runSync uses — a webhook delivery writes through the identical create-or-update path a
    // poll sync does, so the two must never run concurrently for the same source either (see
    // SyncSourceLock's own doc comment). A sender that gets the resulting ConflictException will see it as
    // an ordinary failed delivery and retry later, by design — there is no reason to make a webhook wait
    // for a lock a poll sync might hold for a long time.
    await this.claimSourceLock(sourceId);
    try {
      let execution = await this.executions.save(this.executions.create({
        source,
        triggerType: SyncTriggerType.WEBHOOK,
        syncType: SyncType.INCREMENTAL,
        entityTypes: [entityType],
        status: SyncExecutionStatus.RUNNING,
        startedAt: new Date(),
        checkpoint: {},
        recordsFetched: 0, recordsCreated: 0, recordsUpdated: 0, recordsSkipped: 0, recordsFailed: 0,
      }));

      const record = adapter.normalizeWebhookPayload(entityType, payload);
      execution.recordsFetched = 1;
      await this.processRecord(source, entityType, record, execution, SYSTEM_ACTOR);

      const finishedAt = new Date();
      execution.status = execution.recordsFailed > 0 ? SyncExecutionStatus.FAILED : SyncExecutionStatus.SUCCEEDED;
      execution.finishedAt = finishedAt;
      execution = await this.executions.save(execution);

      if (execution.status !== SyncExecutionStatus.FAILED) {
        source.lastSyncedAt = finishedAt;
        await this.sources.save(source);
      }

      return execution;
    } finally {
      await this.releaseSourceLock(sourceId);
    }
  }

  private async syncOneEntityType(
    source: IntegrationSource,
    entityType: MappedEntityType,
    adapter: ProviderAdapter,
    authConfig: Record<string, unknown>,
    syncType: SyncType,
    execution: SyncExecution,
    actor: Actor,
  ): Promise<void> {
    const updatedSince = await this.resolveUpdatedSince(source, entityType, syncType, adapter);
    let cursor: string | null = null;
    let hasMore = true;

    while (hasMore) {
      const page = await this.fetchPageWithRetry(adapter, {
        authConfig, entityType, pageSize: Math.min(PAGE_SIZE, MAX_PAGE_SIZE), cursor, updatedSince,
      });
      execution.recordsFetched += page.records.length;

      for (const record of page.records) {
        await this.processRecord(source, entityType, record, execution, actor);
      }

      cursor = page.nextCursor;
      hasMore = page.hasMore;
      execution.checkpoint = {
        ...execution.checkpoint,
        [entityType]: { cursor, updatedSince: updatedSince?.toISOString() ?? null },
      };
      // Persisted only after every record in this page has already been durably written above — "persist
      // synchronization checkpoints only after successful processing".
      await this.executions.save(execution);
    }
  }

  /** The incremental high-water mark MUST be measured in the EXTERNAL system's own clock
   *  (`externalUpdatedAt`), never CCB's (`lastSyncedAt`/`source.lastSyncedAt`) — the two can drift (network
   *  latency, a paused/resumed run, clock skew), and comparing a CCB timestamp against the adapter's own
   *  `externalUpdatedAt` filter would silently skip or re-fetch the wrong records. No prior mapping has an
   *  `externalUpdatedAt` yet (nothing has ever synced for this source/entityType) -> `null`, i.e. this first
   *  "incremental" request honestly becomes a full fetch rather than guessing a cutoff in the wrong clock. */
  private async resolveUpdatedSince(
    source: IntegrationSource,
    entityType: MappedEntityType,
    syncType: SyncType,
    adapter: ProviderAdapter,
  ): Promise<Date | null> {
    if (syncType === SyncType.FULL || !adapter.supportsIncremental) return null;
    const latest = await this.mappings
      .createQueryBuilder('m')
      .select('MAX(m.externalUpdatedAt)', 'max')
      .where('m.source = :sourceId', { sourceId: source.id })
      .andWhere('m.entityType = :entityType', { entityType })
      .getRawOne<{ max: Date | null }>();
    return latest?.max ?? null;
  }

  private async fetchPageWithRetry(adapter: ProviderAdapter, params: Parameters<ProviderAdapter['fetchPage']>[0]) {
    let lastError: unknown;
    for (let attempt = 0; attempt <= PAGE_FETCH_RETRY_DELAYS_MS.length; attempt++) {
      try {
        return await adapter.fetchPage(params);
      } catch (error) {
        lastError = error;
        if (attempt < PAGE_FETCH_RETRY_DELAYS_MS.length) await sleep(PAGE_FETCH_RETRY_DELAYS_MS[attempt]);
      }
    }
    throw lastError;
  }

  private async processRecord(
    source: IntegrationSource,
    entityType: MappedEntityType,
    record: NormalizedExternalRecord,
    execution: SyncExecution,
    actor: Actor,
  ): Promise<void> {
    try {
      const mappedFields = this.applyFieldMapping(record.fields, source.fieldMapping as Record<string, string> | null);
      const allowed = this.allowedFieldsFor(source, entityType);
      const relevantFields = Object.fromEntries(Object.entries(mappedFields).filter(([key]) => allowed.has(key)));
      // Hashed over the OWNED subset, not the full mapped payload: hashing the full payload would hide a
      // real, pending change whenever an administrator GRANTS this source ownership of a field whose
      // upstream value has not otherwise changed since the last sync -- the full-payload hash would still
      // match (nothing upstream moved), so the newly-owned field would silently never get applied until
      // some unrelated field happened to change too. Hashing the already-filtered subset means a change to
      // WHAT is owned is itself a hash change, exactly like a change to a value is.
      const payloadHash = this.hashPayload(relevantFields);
      const existingMapping = await this.mappings.findOne({
        where: { source: { id: source.id }, externalId: record.externalId, entityType },
      });

      if (existingMapping && existingMapping.syncHash === payloadHash) {
        await this.saveResult(execution, entityType, record.externalId, existingMapping.entityId, SyncRecordAction.SKIPPED);
        execution.recordsSkipped++;
        return;
      }

      if (existingMapping) {
        await this.updateExisting(source, entityType, record, existingMapping, relevantFields, payloadHash, execution, actor);
      } else {
        await this.createNew(source, entityType, record, relevantFields, payloadHash, execution, actor);
      }
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        // Another mapping already claims this (entityType, source, externalId) — a benign race or a
        // reprocessed page, never a reason to fail the record.
        await this.saveResult(execution, entityType, record.externalId, null, SyncRecordAction.SKIPPED);
        execution.recordsSkipped++;
        return;
      }
      const message = error instanceof Error ? error.message : 'Unknown error processing this record.';
      const retryable = !(error instanceof MissingRequiredFieldError || error instanceof BadRequestException
        || error instanceof ConflictException || error instanceof NotFoundException);
      await this.saveResult(execution, entityType, record.externalId, null, SyncRecordAction.FAILED, { errorMessage: this.truncate(message), retryable });
      execution.recordsFailed++;
    }
  }

  private async createNew(
    source: IntegrationSource,
    entityType: MappedEntityType,
    record: NormalizedExternalRecord,
    fields: Record<string, unknown>,
    payloadHash: string,
    execution: SyncExecution,
    actor: Actor,
  ): Promise<void> {
    this.validateRequiredFields(entityType, fields);
    const parentFields = await this.resolveParentFields(source, entityType, record.parentExternalId);
    const createDto = { ...fields, ...parentFields };

    const created = await this.hierarchyServiceFor(entityType).create(createDto, undefined, actor);

    await this.mappings.save(this.mappings.create({
      entityType,
      entityId: created.id,
      source,
      externalId: record.externalId,
      externalUpdatedAt: record.externalUpdatedAt ?? null,
      lastSyncedAt: new Date(),
      syncHash: payloadHash,
    }));

    await this.saveResult(execution, entityType, record.externalId, created.id, SyncRecordAction.CREATED);
    execution.recordsCreated++;
  }

  private async updateExisting(
    source: IntegrationSource,
    entityType: MappedEntityType,
    record: NormalizedExternalRecord,
    mapping: EntitySourceMapping,
    fields: Record<string, unknown>,
    payloadHash: string,
    execution: SyncExecution,
    actor: Actor,
  ): Promise<void> {
    const current = await this.hierarchyServiceFor(entityType).findOneEntity(mapping.entityId);

    const updateDto: Record<string, unknown> = {};
    const conflicts: NonNullable<SyncRecordResult['conflictDetails']> = [];
    for (const [field, value] of Object.entries(fields)) {
      const currentValue = (current as Record<string, unknown>)[field];
      if (this.valuesEqual(currentValue, value)) continue;
      const contender = await this.findConflictingSource(entityType, mapping.entityId, field, source.id);
      if (contender) {
        conflicts.push({ field, ccbValue: currentValue, externalValue: value, conflictingSourceId: contender.id });
      } else {
        updateDto[field] = value;
      }
    }

    if (Object.keys(updateDto).length > 0) {
      await this.hierarchyServiceFor(entityType).update(mapping.entityId, updateDto, undefined, actor);
    }

    mapping.externalUpdatedAt = record.externalUpdatedAt ?? mapping.externalUpdatedAt;
    mapping.lastSyncedAt = new Date();
    mapping.syncHash = payloadHash;
    await this.mappings.save(mapping);

    if (conflicts.length > 0) {
      await this.saveResult(execution, entityType, record.externalId, mapping.entityId, SyncRecordAction.CONFLICT, {
        conflictDetails: conflicts, conflictResolution: ConflictResolution.PENDING,
      });
      if (Object.keys(updateDto).length > 0) execution.recordsUpdated++;
    } else if (Object.keys(updateDto).length > 0) {
      await this.saveResult(execution, entityType, record.externalId, mapping.entityId, SyncRecordAction.UPDATED);
      execution.recordsUpdated++;
    } else {
      await this.saveResult(execution, entityType, record.externalId, mapping.entityId, SyncRecordAction.SKIPPED);
      execution.recordsSkipped++;
    }
  }

  /** Resolves `parentExternalId` to the real CCB foreign-key field(s) this entity type's `create()` needs,
   *  via the SAME `EntitySourceMapping` table — "validate parent references before creating... records".
   *  Property is the one hierarchy level with two legitimate parent shapes in CCB's own data model (always
   *  a Community, OPTIONALLY also a Phase — see `property.service.ts`'s own `'phaseId' in dto'` handling),
   *  so a Property record's parent may resolve against either a synced Phase or a synced Community directly. */
  private async resolveParentFields(
    source: IntegrationSource,
    entityType: MappedEntityType,
    parentExternalId?: string,
  ): Promise<Record<string, unknown>> {
    const parentType = PARENT_ENTITY_TYPE[entityType];
    if (!parentType) return {};
    if (!parentExternalId) {
      // The record itself never declared a parent at all -- a genuine data problem, not sequencing; no
      // amount of re-syncing fixes this without the external record changing.
      throw new MissingRequiredFieldError(`${entityType} record is missing its required parent reference.`);
    }

    if (entityType === MappedEntityType.PROPERTY) {
      const phaseMapping = await this.mappings.findOne({
        where: { source: { id: source.id }, externalId: parentExternalId, entityType: MappedEntityType.PHASE },
      });
      if (phaseMapping) {
        const phase = await this.phaseService.findOneEntity(phaseMapping.entityId) as unknown as { id: number; development: { community: { id: number } } };
        return { communityId: phase.development.community.id, phaseId: phase.id };
      }
      const communityMapping = await this.mappings.findOne({
        where: { source: { id: source.id }, externalId: parentExternalId, entityType: MappedEntityType.COMMUNITY },
      });
      if (communityMapping) return { communityId: communityMapping.entityId };
      throw new UnresolvedParentError(`Parent community/phase (external id "${parentExternalId}") has not been synced yet.`);
    }

    const mapping = await this.mappings.findOne({
      where: { source: { id: source.id }, externalId: parentExternalId, entityType: parentType },
    });
    if (!mapping) {
      throw new UnresolvedParentError(`Parent ${parentType} (external id "${parentExternalId}") has not been synced yet.`);
    }
    const fieldName = PARENT_FIELD_NAME[entityType];
    return fieldName ? { [fieldName]: mapping.entityId } : {};
  }

  /** `source.ownershipRules`'s meaning for one entity type, resolved identically no matter WHICH source is
   *  being asked about — this single method is the only place that decides "does this source own field F",
   *  used both for what the CURRENT source may write (`processRecord`) and for what an OTHER mapped source
   *  owns (`findConflictingSource`). Two call sites each re-deriving this independently is exactly how the
   *  earlier version of this code drifted into an asymmetric bug: `allowedFieldsFor` treated an absent
   *  ownershipRules entry as "owns everything" while `findConflictingSource` treated the SAME absent entry
   *  as "owns nothing" for an OTHER source — so two sources left at the default (encouraged, unconfigured)
   *  state could silently overwrite each other with no conflict ever recorded. Never duplicate this logic.
   *
   *  Uses explicit key PRESENCE (`in`), not truthiness/length, to tell "never configured" (-> default to the
   *  full ownable set) apart from "explicitly configured to an empty array" (-> owns nothing for this entity
   *  type, a deliberate admin choice to lock a source out entirely) — `rules.length > 0` cannot tell these
   *  two states apart (an empty array is truthy but has length 0), which silently overrode an admin's
   *  explicit "own nothing" configuration back to "owns everything". */
  private allowedFieldsFor(source: Pick<IntegrationSource, 'ownershipRules'>, entityType: MappedEntityType): Set<string> {
    const ownable = OWNABLE_FIELDS_BY_ENTITY[entityType] ?? [];
    const rules = source.ownershipRules as Record<string, string[]> | null;
    const hasExplicitEntry = rules != null && Object.prototype.hasOwnProperty.call(rules, entityType);
    const chosen = hasExplicitEntry ? (rules![entityType] ?? []) : ownable;
    return new Set(chosen.filter((field) => ownable.includes(field)));
  }

  private async findConflictingSource(
    entityType: MappedEntityType,
    ccbEntityId: number,
    field: string,
    excludeSourceId: number,
  ): Promise<IntegrationSource | null> {
    const otherMappings = await this.mappings.find({
      where: { entityType, entityId: ccbEntityId },
      relations: { source: true },
    });
    for (const candidate of otherMappings) {
      if (candidate.source.id === excludeSourceId || !candidate.source.enabled) continue;
      if (this.allowedFieldsFor(candidate.source, entityType).has(field)) return candidate.source;
    }
    return null;
  }

  private applyFieldMapping(rawFields: Record<string, unknown>, fieldMapping: Record<string, string> | null): Record<string, unknown> {
    if (!fieldMapping || Object.keys(fieldMapping).length === 0) return rawFields;
    const mapped: Record<string, unknown> = {};
    for (const [externalKey, ccbKey] of Object.entries(fieldMapping)) {
      if (externalKey in rawFields) mapped[ccbKey] = rawFields[externalKey];
    }
    return mapped;
  }

  private validateRequiredFields(entityType: MappedEntityType, fields: Record<string, unknown>): void {
    const required = REQUIRED_FIELDS_BY_ENTITY[entityType] ?? [];
    const missing = required.filter((field) => fields[field] === undefined || fields[field] === null || fields[field] === '');
    if (missing.length > 0) {
      throw new MissingRequiredFieldError(`Missing required field(s) for ${entityType}: ${missing.join(', ')}.`);
    }
  }

  private valuesEqual(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (a == null || b == null) return false;
    // A DB DECIMAL/NUMERIC column (unitSize, numberOfFloors, ...) commonly comes back from the driver as a
    // STRING ("850.00"), while an external payload sends a plain JSON number (850) -- comparing those as
    // numbers first means a formatting difference (trailing zeros, "850" vs "850.0") is never mistaken for
    // a real value change (which would otherwise falsely re-apply the field, and falsely re-trigger
    // findConflictingSource on every single sync, forever, for any field shaped this way).
    if (typeof a !== 'object' && typeof b !== 'object') {
      const numA = Number(a);
      const numB = Number(b);
      if (!Number.isNaN(numA) && !Number.isNaN(numB) && String(a).trim() !== '' && String(b).trim() !== '') {
        return numA === numB;
      }
    }
    return String(a) === String(b);
  }

  private hashPayload(fields: Record<string, unknown>): string {
    const sorted = Object.keys(fields).sort().reduce<Record<string, unknown>>((acc, key) => {
      acc[key] = fields[key];
      return acc;
    }, {});
    return createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
  }

  private truncate(message: string): string {
    return message.length > 500 ? `${message.slice(0, 499)}…` : message;
  }

  private async saveResult(
    execution: SyncExecution,
    entityType: MappedEntityType,
    externalId: string,
    ccbEntityId: number | null,
    action: SyncRecordAction,
    extra: Partial<Pick<SyncRecordResult, 'errorMessage' | 'retryable' | 'conflictDetails' | 'conflictResolution'>> = {},
  ): Promise<void> {
    await this.recordResults.save(this.recordResults.create({
      execution, entityType, externalId, ccbEntityId, action, ...extra,
    }));
  }
}
