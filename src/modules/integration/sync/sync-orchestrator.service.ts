import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import { DataSource, Repository } from 'typeorm';
import { CronTime } from 'cron';
import { CommunityService } from '../../community/community.service';
import { PropertyService } from '../../property/property.service';
import { UnitService } from '../../unit/unit.service';
import { MasterMeterSyncHandler, SubMeterSyncHandler } from '../../meter/meter-sync.handlers';
import { Actor, SYSTEM_ACTOR, actorUserId } from '../../../common/security/actor';
import { decryptSecret } from '../../../common/utils/encryption.util';
import { isDuplicateKeyError } from '../../../common/utils/db-error.util';
import { ApiDefinitionService } from '../api-definition/api-definition.service';
import { ExternalFetchError, isRetryableFetchError, sanitizeExternalMessage } from '../adapters/external-fetch.error';
import { GenericRestAdapter } from '../adapters/generic-rest.adapter';
import { MockAdapter } from '../adapters/mock.adapter';
import { InvalidExternalRecord, NormalizedExternalRecord, ProviderAdapter } from '../adapters/provider-adapter.interface';
import { INGESTION_METHOD, IntegrationSource, IntegrationSourceType } from '../entities/integration-source.entity';
import { EntitySourceMapping, MappedEntityType } from '../entities/entity-source-mapping.entity';
import { FILE_IMPORT_LIMITS } from '../file-import/file-import.layout';
import { SyncExecution, SyncExecutionStatus, SyncTriggerType, SyncType } from '../entities/sync-execution.entity';
import { ConflictResolution, SyncRecordAction, SyncRecordResult } from '../entities/sync-record-result.entity';
import { CONTEXT_FIELDS_BY_ENTITY, METER_ENTITY_TYPES, OWNABLE_FIELDS_BY_ENTITY, PARENT_ENTITY_TYPE, PARENT_FIELD_NAME, REQUIRED_FIELDS_BY_ENTITY, SYNC_ORDER, ancestorEntityTypes } from '../integration.constants';
import { MeterSyncReviewStatus } from '../entities/meter-sync-review.entity';
import { MISSING_RECORD_POLICY, ConnectorSettings, effectiveMissingPolicy, effectiveOverlapMs, effectivePageSize, validateConnectorSettings } from '../provider-profile/connector-settings';
import { definitionFor, entityAvailable } from '../adapters/profile-request';
import { acceptsAnyWebhook, acceptsWebhook, apiStyleSpec, notSuppliedSyncMessage } from '../provider-profile/api-styles';
import { fieldMapperFor } from '../provider-profile/field-mapper';
import { PROFILE_LIMITS } from '../provider-profile/provider-profile.constants';
import { ProviderProfileRegistry } from '../provider-profile/provider-profile.registry';
import { PROFILE_CONNECTOR, ProviderProfile, ResolvedProfile } from '../provider-profile/provider-profile.types';
import { parseBaseUrl } from '../connection-test/connection-test.config';
import { AdoptionAmbiguityError, AdoptionCandidate, DuplicateSourceRecordError, MasterDataAdoptionService, NaturalKeyConflictError } from '../master-data/master-data-adoption.service';
import { LifecycleOutcome, MasterDataLifecycleService } from '../master-data/master-data-lifecycle.service';
import { unsuppliedDefaults, validateMasterDataFields } from '../master-data/master-data-validation';
import { MeterSyncReviewService, describeCandidates } from './meter-sync-review.service';
import { isOlderVersion } from './source-version.util';
import { currentFieldList } from './legacy-field-names';
import { applySourceEntityCode, ENTITY_CODE_SLOT } from './source-entity-code';
import { FieldUseRow, FieldUseTally, classifyProviderFields } from './field-use';
import { canonicalSerial } from '../../meter/meter-serial.util';
import type { DuplicateCandidate } from '../../meter/meter-duplicate.service';
import { MeterKind, MeterOrigin } from '../../meter/meter-origin.constants';
import { SyncFailedRecordService } from './sync-failed-record.service';
import { STALE_LOCK_MS as LOCK_STALE_MS, SyncLockService } from './sync-lock.service';
import { ExternalValueMappingError, ExternalValueMappingService, listValuesOf, mergeListValues } from '../value-mapping/external-value-mapping.service';
import { ParentFailure, ParentResolutionService } from '../parent-resolution/parent-resolution.service';

/** Thrown for a record that will fail identically on every retry with the SAME external data (a required
 *  field is genuinely missing/empty) — the external record itself needs to change, or the source's field
 *  mapping does; retrying alone never helps. */
class MissingRequiredFieldError extends Error {
  /** When the field that is missing is the reference to a parent (`missing_reference`): kept with the failure so the screens can say so. */
  constructor(message: string, readonly kind?: string) {
    super(message);
  }
}

/** A record whose values do not fit what CCB can store (too long, not a number, not an allowed word): reported with the field named, never cut off to fit. Fails identically until the source data changes. */
class RecordValidationError extends Error {}

/** The length of `entity_source_mappings.external_id` and `external_alias`: a value that does not fit is refused as a problem of that record, never cut off. */
const IDENTIFIER_MAX_LENGTH = 150;

/** Thrown when a record's parent has not been synced yet — unlike a missing field, this is purely a
 *  SEQUENCING problem: the exact same record succeeds once its parent exists, with no change to the
 *  external data at all. Deliberately a DIFFERENT class from `MissingRequiredFieldError` so
 *  `SyncRecordResult.retryable` tells them apart — this is exactly what "Retry Failed Records" (sync the
 *  parent, then retry) depends on. */
class UnresolvedParentError extends Error {
  /** Why and where (the parent reference service's own account): the preview reads it to tell a parent this very run would create from one that is simply missing. */
  constructor(message: string, readonly failure?: ParentFailure) {
    super(message);
  }
}

interface HierarchyService {
  create(dto: Record<string, unknown>, actorId?: number, actor?: Actor): Promise<{ id: number }>;
  /** `changed: false` (a meter handler) = the record already held what the source sent, so nothing was written. */
  update(id: number, dto: Record<string, unknown>, actorId?: number, actor?: Actor): Promise<{ id: number; changed?: boolean; changedFields?: string[] }>;
  findOneEntity(id: number): Promise<Record<string, unknown> & { id: number }>;
}

interface RunSyncOptions {
  syncType: SyncType;
  /** Defaults to the source's own `supportedEntities`. Always processed in hierarchy order (Community before
   *  Property before Unit) regardless of the order given here — a child
   *  can never be processed before the parent it might reference. */
  entityTypes?: MappedEntityType[];
  triggerType: SyncTriggerType;
  /** The administrator who clicked a manual sync action. Omit for scheduled/webhook runs. */
  triggeredByUserId?: number;
  /** A PREVIEW: nothing is written and nothing is recorded — a connection that cannot run is reported to the caller instead of as a failed run (see previewSync). */
  dryRun?: boolean;
  /** Retry of single records: only these external ids are processed (the provider is still read in full — it has no fetch by id), and the run never judges what is missing from the listing. */
  onlyExternalIds?: string[];
}

/** What a sync would do with one record (the preview's verdicts). */
export type PlanAction = 'create' | 'update' | 'skip' | 'conflict' | 'review' | 'failed';

/** The rows of one uploaded file, read: the readable ones as records (each says where it was in the file), and the rows that could not be read, each with its row and the reason. */
export interface ImportInput {
  entityType: MappedEntityType;
  records: NormalizedExternalRecord[];
  invalid: InvalidExternalRecord[];
  fileName: string | null;
}

export interface PreviewCounts {
  fetched: number;
  create: number;
  update: number;
  skip: number;
  conflict: number;
  review: number;
  failed: number;
}

export interface SyncPreviewEntity extends PreviewCounts {
  entityType: MappedEntityType;
  /** A few records of each kind that needs a person (conflict / review / failed), with the reason. */
  samples: Array<{ action: PlanAction; externalId: string; reason: string }>;
  /** The listing was cut short at the preview's page limit: the counts are for what was read. */
  truncated: boolean;
}

export interface SyncPreview {
  syncType: SyncType;
  entities: SyncPreviewEntity[];
  totals: PreviewCounts;
  /** Provider fields that are not simply written: unmapped, ignored or kept for reference — per entity type. */
  fieldUse: Array<{ entityType: MappedEntityType; fields: FieldUseRow[] }>;
  notes: string[];
}

/** A preview reads at most this many pages of one entity type. */
const PREVIEW_MAX_PAGES = 20;
const PREVIEW_SAMPLES_PER_ENTITY = 8;

/** Everything a run needs, resolved and validated before the lock is taken. */
interface PreparedRun {
  source: IntegrationSource;
  options: RunSyncOptions;
  resolved: ResolvedProfile & { profile: ProviderProfile };
  profile: ProviderProfile;
  entityTypes: MappedEntityType[];
  authConfig: Record<string, unknown>;
  settings: ConnectorSettings | null;
  adapter: ProviderAdapter;
  actor: Actor;
}

const PAGE_SIZE = PROFILE_LIMITS.pageSizeDefault;
const MAX_PAGE_SIZE = PROFILE_LIMITS.pageSizeMax;
const PAGE_FETCH_RETRY_DELAYS_MS = [500, 1500, 4500];
/** Kept for the callers and tests that read it: a lock whose holder never heartbeated is treated as abandoned after this (a lock with heartbeats goes stale after minutes — see sync-lock.service.ts). */
export const STALE_LOCK_MS = LOCK_STALE_MS;
/** Community -> Property -> Unit -> Master meter -> Sub meter (integration.constants.ts SYNC_ORDER): a record's parent is always synced before it. */
const HIERARCHY_ORDER: readonly MappedEntityType[] = SYNC_ORDER;
/** The master-data entity types the validation, adoption, lifecycle and parent-change steps apply to. Meters keep their own path (inventory only, review queue). */
const MASTER_DATA_TYPES: readonly MappedEntityType[] = [MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY, MappedEntityType.UNIT];
/** A parent change that was held back is flagged with this prefix, so the flag can be told from the others and cleared once the parents agree again. */
const PARENT_FLAG_PREFIX = 'Parent changed at the source: ';

/** Back-off after consecutive failed runs: 2, 4, 8 … minutes, never more than six hours. */
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;

/** JSON with the keys of every object in sorted order, so two records that say the same thing in another key order compare equal. */
function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map((key) => [key, canonicalJson((value as Record<string, unknown>)[key])]));
  }
  return value;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** How long a source that keeps failing waits before its next scheduled attempt. */
export function backoffDelayMs(consecutiveFailures: number): number {
  const exponent = Math.max(1, Math.min(consecutiveFailures, 12));
  return Math.min(BACKOFF_BASE_MS * 2 ** exponent, BACKOFF_MAX_MS);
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
 *
 * **Master data (Community, Property, Unit)** additionally goes through, in this order: validation and
 * normalization of every owned field (a value that does not fit is a named failure, never truncated); the
 * natural-key ADOPTION of a CCB record no source had mapped yet (exact code / unit number, exactly one match,
 * audited); PARENT CHANGES (a property following its community, a unit its property — a unit in use is held
 * for a person); and, after a COMPLETE listing, the LIFECYCLE of records that left the source (archived, never
 * deleted; held when in use; never when the source returned nothing or too much vanished at once). A sync
 * never decides who occupies a unit: occupancy is not a field a source may own.
 *
 * **What a run can and cannot skip.** The incremental window starts at the newest change already applied,
 * pulled back by an overlap and by the oldest record still waiting in the retry queue (`SyncFailedRecord`),
 * so a record that failed is offered again until it is processed — never stepped past for good.
 */
@Injectable()
export class SyncOrchestratorService {
  private readonly logger = new Logger(SyncOrchestratorService.name);
  /** The background runs this process started and has not seen finish (a manual sync answers at once and runs here). */
  private readonly activeRuns = new Set<Promise<unknown>>();

  constructor(
    @InjectRepository(IntegrationSource) private readonly sources: Repository<IntegrationSource>,
    @InjectRepository(EntitySourceMapping) private readonly mappings: Repository<EntitySourceMapping>,
    @InjectRepository(SyncExecution) private readonly executions: Repository<SyncExecution>,
    @InjectRepository(SyncRecordResult) private readonly recordResults: Repository<SyncRecordResult>,
    private readonly locks: SyncLockService,
    private readonly failedRecords: SyncFailedRecordService,
    private readonly adoption: MasterDataAdoptionService,
    private readonly lifecycle: MasterDataLifecycleService,
    private readonly dataSource: DataSource,
    private readonly genericRestAdapter: GenericRestAdapter,
    private readonly mockAdapter: MockAdapter,
    private readonly communityService: CommunityService,
    private readonly propertyService: PropertyService,
    private readonly unitService: UnitService,
    private readonly masterMeterSync: MasterMeterSyncHandler,
    private readonly subMeterSync: SubMeterSyncHandler,
    private readonly meterReviews: MeterSyncReviewService,
    private readonly profiles: ProviderProfileRegistry,
    private readonly valueMappings: ExternalValueMappingService,
    private readonly parents: ParentResolutionService,
    // The API definitions a source saved for itself (api-definition/). Optional: a source with none — and a construction without the service — runs on its provider profile and API style exactly as it always has.
    @Optional() private readonly apiDefinitions?: ApiDefinitionService,
  ) {}

  private hierarchyServiceFor(entityType: MappedEntityType): HierarchyService {
    // Each concrete service's create/update/findOneEntity signatures differ only in their DTO/entity type —
    // the orchestrator's fields are validated against OWNABLE_FIELDS_BY_ENTITY/REQUIRED_FIELDS_BY_ENTITY
    // before they ever reach here, so this uniform dynamic-dispatch cast is safe despite the loose typing.
    const map: Record<MappedEntityType, unknown> = {
      [MappedEntityType.COMMUNITY]: this.communityService,
      [MappedEntityType.PROPERTY]: this.propertyService,
      [MappedEntityType.UNIT]: this.unitService,
      [MappedEntityType.MASTER_METER]: this.masterMeterSync,
      [MappedEntityType.SUB_METER]: this.subMeterSync,
    };
    return map[entityType] as HierarchyService;
  }

  /** The engine a resolved provider profile runs on: the mock adapter for the test source, the ONE shared REST engine for every other source. */
  private adapterFor(resolved: ResolvedProfile): ProviderAdapter {
    return resolved.profile?.connector === PROFILE_CONNECTOR.MOCK ? this.mockAdapter : this.genericRestAdapter;
  }

  /**
   * The provider profile the source is bound to — which must be able to run. A source of a planned or unknown provider (or a version the registry no longer holds) is never synchronized: not by hand, not on
   * a schedule, not by a retry, not by a webhook. This is the one check all three entry points (`runSync`, `retryFailedRecords`, `processWebhookEvent`) make before anything else is done.
   */
  private requireRunnableProfile(source: IntegrationSource): ResolvedProfile & { profile: ProviderProfile } {
    // A source fed by uploaded files has no API to call: nothing is synchronized, scheduled, retried or pushed to it — a person uploads the next file.
    if (source.ingestionMethod === INGESTION_METHOD.FILE) throw new ConflictException('This source imports files, so there is nothing to synchronize: upload a file instead.');
    const resolved = this.profiles.resolve(source);
    if (!resolved.executable || !resolved.profile) throw new ConflictException(resolved.message ?? 'This source cannot be synchronized.');
    return resolved as ResolvedProfile & { profile: ProviderProfile };
  }

  /**
   * The profile a source RUNS on: the registry's, with the API definitions the source saved for itself laid over it (api-definition/) when it has any — then THOSE are the requests every consumer below builds
   * (`definitionFor`, `entityAvailable`) and the entity types it supplies. A source that saved none runs on the profile and API style as it always has.
   */
  private async withSavedDefinitions(profile: ProviderProfile, sourceId: number): Promise<ProviderProfile> {
    return this.apiDefinitions ? this.apiDefinitions.applyToProfile(profile, sourceId) : profile;
  }

  private async loadSource(sourceId: number): Promise<IntegrationSource> {
    const source = await this.sources.findOne({
      where: { id: sourceId },
      select: {
        id: true, name: true, code: true, sourceType: true, providerKey: true, profileVersion: true, ingestionMethod: true, enabled: true,
        supportedEntities: true, fieldMapping: true, ownershipRules: true, syncDirection: true,
        syncFrequency: true, authConfigEncrypted: true, isSystem: true, lastSyncedAt: true,
        nextScheduledSyncAt: true, updatedBy: true, createdAt: true, updatedAt: true,
        connectorSettings: true, consecutiveFailures: true, lastFailureAt: true, lastError: true, lastSyncStatus: true,
      },
    });
    if (!source) throw new NotFoundException('Integration source not found');
    return source;
  }

  /**
   * Everything that can be refused or found wrong BEFORE a lock is taken: the source must be enabled and external, its provider must be able to run, its entity types must be ones the provider supplies, and
   * its connection settings must be readable and well-formed. A refusal (disabled, manual, no entities, planned provider) is an error the caller sees. A broken configuration is different: it is a FAILED RUN —
   * recorded in the history with the reason, counted against the source (so the scheduler backs off instead of trying every minute for ever) — and is handed back as the failed execution.
   */
  private async prepare(sourceId: number, options: RunSyncOptions): Promise<PreparedRun | { failed: SyncExecution }> {
    const source = await this.loadSource(sourceId);
    if (!source.enabled) throw new ConflictException('Cannot sync a disabled source. Enable it first.');
    if (source.sourceType === IntegrationSourceType.INTERNAL_MANUAL) {
      throw new ConflictException('The built-in Manual source has no external counterpart to sync from.');
    }
    // Before the lock, before anything is read or written: the provider profile must be able to run.
    const resolved = this.requireRunnableProfile(source);
    const profile = await this.withSavedDefinitions(resolved.profile, source.id);

    // "Sync Selected Entities" may only narrow to a SUBSET of what this source is actually configured to
    // supply — never request an entity type outside supportedEntities, regardless of what the caller asks.
    const supported = (source.supportedEntities ?? []) as MappedEntityType[];
    const requested = options.entityTypes?.length ? options.entityTypes.filter((t) => supported.includes(t)) : supported;
    // A record's parent is always processed before it: the entity types of a run go in the hierarchy's own order (Community, Property, Unit — Master meter, Sub meter), whatever order they were asked for.
    const entityTypes = HIERARCHY_ORDER.filter((t) => requested.includes(t));
    if (entityTypes.length === 0) {
      throw new BadRequestException('This source has no supported entities configured to sync.');
    }
    // The provider profile and the API style the source speaks are the capability list: an entity type neither has a request for cannot be fetched, however the source was configured.
    const settings = (source.connectorSettings ?? null) as ConnectorSettings | null;
    const notSupplied = entityTypes.filter((t) => !entityAvailable(t, profile, settings));
    if (notSupplied.length > 0) {
      throw new BadRequestException(
        profile.sourceDefinitions
          ? `This source's API definitions do not cover ${notSupplied.join(', ')}, so it cannot be synchronized.`
          : notSuppliedSyncMessage(apiStyleSpec(settings?.apiStyle), notSupplied, profile),
      );
    }

    const adapter = this.adapterFor(resolved);
    const actor: Actor = options.triggeredByUserId ? { kind: 'user', id: options.triggeredByUserId, roleNames: [] } : { kind: 'system' };

    // The connection: readable, and — for a REST connection — a usable address. Anything wrong here fails the RUN, with the reason, instead of throwing at whoever happened to start it.
    let authConfig: Record<string, unknown> = {};
    let problem: string | null = null;
    if (source.authConfigEncrypted) {
      try {
        authConfig = JSON.parse(decryptSecret(source.authConfigEncrypted)) as Record<string, unknown>;
      } catch {
        problem = 'The saved connection could not be read (the encryption key may have changed, or the value is damaged). Enter the connection again.';
      }
    }
    if (!problem && profile.connector !== PROFILE_CONNECTOR.MOCK) {
      const base = parseBaseUrl(authConfig.baseUrl, { allowQuery: true });
      if (!('value' in base)) problem = `The connection has no usable Base URL: ${base.message}`;
    }
    if (!problem) {
      const invalid = validateConnectorSettings(settings);
      if (invalid) problem = `The connector settings are not valid: ${invalid}`;
    }
    if (problem && options.dryRun) throw new BadRequestException(problem);
    if (problem) return { failed: await this.recordPreflightFailure(source, options, entityTypes, problem) };

    return { source, options, resolved, profile, entityTypes, authConfig, settings, adapter, actor };
  }

  /** A run that could not even start because its configuration is broken: written to the history as a failed run and counted against the source. Returns the failed execution. */
  private async recordPreflightFailure(source: IntegrationSource, options: RunSyncOptions, entityTypes: MappedEntityType[], message: string): Promise<SyncExecution> {
    const now = new Date();
    const execution = await this.executions.save(
      this.executions.create({
        source,
        triggerType: options.triggerType,
        syncType: options.syncType,
        entityTypes,
        status: SyncExecutionStatus.FAILED,
        startedAt: now,
        finishedAt: now,
        errorSummary: this.truncate(sanitizeExternalMessage(message, [], 480)),
        checkpoint: {},
        triggeredBy: options.triggeredByUserId ?? null,
        recordsFetched: 0, recordsCreated: 0, recordsUpdated: 0, recordsSkipped: 0, recordsFailed: 0,
      }),
    );
    await this.noteSourceFailure(source, execution.errorSummary ?? message, now);
    return execution;
  }

  /** Counts one failed run (or one that could not start) against a source and moves its next scheduled attempt out by the back-off, so a broken source is not retried every minute. */
  private async noteSourceFailure(source: IntegrationSource, message: string, at: Date): Promise<void> {
    source.consecutiveFailures = (source.consecutiveFailures ?? 0) + 1;
    source.lastFailureAt = at;
    source.lastError = this.truncate(sanitizeExternalMessage(message, [], 480));
    source.lastSyncStatus = SyncExecutionStatus.FAILED;
    source.nextScheduledSyncAt = this.nextAfterRun(source, at, true);
    await this.sources.save(source);
  }

  /** For the scheduler: a scheduled run that could not start for a reason that is not "already running" (no entities configured, a provider that cannot run) is recorded the same way, so it backs off. */
  async noteScheduledStartFailure(sourceId: number, message: string): Promise<void> {
    const source = await this.sources.findOne({ where: { id: sourceId } });
    if (!source) return;
    await this.noteSourceFailure(source, message, new Date());
  }

  /** The next scheduled attempt after a run finished at `finishedAt`: the schedule's own, and — after a failed run — not before the back-off. A manual / webhook-only source has none. */
  private nextAfterRun(source: IntegrationSource, finishedAt: Date, failed: boolean): Date | null {
    const normal = computeNextScheduledSync(source.syncFrequency, finishedAt);
    if (!failed || normal === null) return normal;
    const earliest = new Date(finishedAt.getTime() + backoffDelayMs(source.consecutiveFailures ?? 1));
    return normal > earliest ? normal : earliest;
  }

  /** A synchronization the caller waits for (the scheduler, a retry, the tests). */
  async runSync(sourceId: number, options: RunSyncOptions): Promise<SyncExecution> {
    const prepared = await this.prepare(sourceId, options);
    if ('failed' in prepared) return prepared.failed;
    const execution = await this.begin(prepared);
    return this.execute(prepared, execution);
  }

  /**
   * A synchronization that runs IN THE BACKGROUND: the lock is taken and the execution row created, the RUNNING execution is returned at once, and the run continues in this process (a long sync must not hold
   * an HTTP request open until a proxy gives up on it). The run's progress is the execution row itself — the screens poll it — and the same lock, heartbeat and failure handling as a waited run protect it.
   */
  async startSync(sourceId: number, options: RunSyncOptions): Promise<SyncExecution> {
    const prepared = await this.prepare(sourceId, options);
    if ('failed' in prepared) return prepared.failed;
    const execution = await this.begin(prepared);
    const run = this.execute(prepared, execution)
      .catch((error: unknown) => {
        // `execute` records its own failures; this is only a last net for a bookkeeping error (the database itself unreachable) so a background run can never become an unhandled rejection.
        this.logger.error(`Background sync of source ${sourceId} ended abnormally: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => this.activeRuns.delete(run));
    this.activeRuns.add(run);
    return execution;
  }

  /** Resolves when every background run this process started has finished (tests, a graceful shutdown). */
  async whenIdle(): Promise<void> {
    while (this.activeRuns.size > 0) await Promise.allSettled([...this.activeRuns]);
  }

  /** Takes the lock and writes the RUNNING execution. If the execution cannot be written the lock is given back. */
  private async begin(prepared: PreparedRun): Promise<SyncExecution> {
    const { source, options, entityTypes } = prepared;
    // The real, atomic "one sync running per source" guard — see SyncSourceLock's own doc comment for why a
    // plain findOne-for-a-RUNNING-row check (the earlier version of this method) is NOT atomic and can let
    // two genuinely concurrent callers both proceed, each creating real, duplicate CCB entities before
    // either one's EntitySourceMapping insert (the only thing that WAS uniquely constrained) ever ran.
    await this.locks.claim(source.id);
    try {
      const execution = await this.executions.save(this.executions.create({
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
      await this.locks.attachExecution(source.id, execution.id).catch(() => undefined);
      return execution;
    } catch (error) {
      await this.locks.release(source.id).catch(() => undefined);
      throw error;
    }
  }

  /** The actual sync run, assumed to hold the source's lock for its entire duration; releases it at the end, whatever happened. Never throws for a failure of the run itself — that is the execution's status. */
  private async execute(prepared: PreparedRun, startedExecution: SyncExecution): Promise<SyncExecution> {
    const { source, entityTypes } = prepared;
    let execution = startedExecution;
    const stopHeartbeat = this.locks.startHeartbeat(source.id);
    /** The provider refused the credentials (HTTP 401 / 403): asking again can only lock the account, so scheduled attempts stop until a person fixes the connection. */
    let authRefused = false;
    try {
      const completeListing = new Map<MappedEntityType, ReadonlySet<string>>();
      try {
        for (const entityType of entityTypes) {
          const result = await this.syncOneEntityType(prepared, entityType, execution);
          if (result.complete) completeListing.set(entityType, result.seen);
        }
        // Records that left the source are judged only now, against listings that were COMPLETE, children before parents (a property is archived only once its units are).
        await this.reconcileLifecycle(prepared, execution, completeListing);
        execution.status = execution.recordsFailed === 0
          ? SyncExecutionStatus.SUCCEEDED
          : (execution.recordsCreated + execution.recordsUpdated + execution.recordsSkipped > 0
            ? SyncExecutionStatus.PARTIALLY_FAILED
            : SyncExecutionStatus.FAILED);
      } catch (error) {
        authRefused = error instanceof ExternalFetchError && (error.kind === 'unauthorized' || error.kind === 'forbidden');
        execution.status = SyncExecutionStatus.FAILED;
        execution.errorSummary = this.truncate(sanitizeExternalMessage(error instanceof Error ? error.message : 'Unknown error while fetching from the source.', this.secretsOf(prepared.authConfig), 480));
      }

      const finishedAt = new Date();
      execution.finishedAt = finishedAt;
      execution = await this.executions.save(execution);

      const failed = execution.status === SyncExecutionStatus.FAILED;
      source.lastSyncStatus = execution.status;
      if (failed) {
        source.consecutiveFailures = (source.consecutiveFailures ?? 0) + 1;
        source.lastFailureAt = finishedAt;
        source.lastError = authRefused
          ? 'The provider refused the credentials. Scheduled synchronization is paused (asking again can lock the account): update the connection, then run it by hand once to resume.'
          : (execution.errorSummary ?? 'The run failed.');
      } else {
        source.lastSyncedAt = finishedAt;
        source.consecutiveFailures = 0;
        if (execution.status === SyncExecutionStatus.PARTIALLY_FAILED) {
          source.lastFailureAt = finishedAt;
          source.lastError = `${execution.recordsFailed} record(s) failed in the last run.`;
        } else {
          source.lastError = null;
        }
      }
      // A refused credential is never retried on a timer: no next scheduled attempt until the connection is replaced (IntegrationSourceService.update) or a run succeeds by hand.
      source.nextScheduledSyncAt = failed && authRefused ? null : this.nextAfterRun(source, finishedAt, failed);
      await this.sources.save(source);
      return execution;
    } finally {
      stopHeartbeat();
      await this.locks.release(source.id).catch((error: unknown) => {
        this.logger.warn(`Could not release the lock of source ${source.id}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }

  /** The credentials a source holds, so a message built from anything the network returned can be scrubbed before it is stored. */
  private secretsOf(authConfig: Record<string, unknown>): string[] {
    return ['apiKey', 'bearerToken', 'basicPassword'].map((name) => authConfig?.[name]).filter((value): value is string => typeof value === 'string' && value !== '');
  }

  /** Re-runs a full sync scoped to only the entity types that had retryable failures on `executionId`. A
   *  targeted "retry just these external ids" was deliberately not built — no adapter contract (including
   *  the generic REST one) offers "fetch by id list", so inventing one here would be exactly the kind of
   *  fabricated capability this phase's spec forbids. The full re-fetch is safe and cheap: every
   *  already-successful record is skipped immediately via its unchanged `syncHash`. */
  async retryFailedRecords(executionId: number, triggeredByUserId?: number): Promise<SyncExecution> {
    const original = await this.executions.findOne({ where: { id: executionId }, relations: { source: true } });
    if (!original) throw new NotFoundException('Sync execution not found');
    // A retry is a sync: the source's provider profile must still be able to run (runSync checks again — nothing reaches the engine without passing it).
    this.requireRunnableProfile(original.source);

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

  /**
   * Retries every record that is waiting in the source's retry queue — those that failed in ANY earlier run, not only one run's — by re-reading the entity types they belong to in full (a person may have fixed
   * the mapping or the data since). Runs in the background and answers at once, like a manual sync.
   */
  async retryQueuedFailures(sourceId: number, triggeredByUserId?: number): Promise<SyncExecution> {
    const source = await this.loadSource(sourceId);
    this.requireRunnableProfile(source);
    const queued = await this.failedRecords.list(sourceId, { limit: 500 });
    if (queued.length === 0) throw new BadRequestException('This source has no failed records waiting to be retried.');
    const entityTypes = this.retryScope([...new Set(queued.map((r) => r.entityType))], source.supportedEntities as MappedEntityType[] | null);
    return this.startSync(sourceId, { syncType: SyncType.FULL, entityTypes, triggerType: SyncTriggerType.MANUAL, triggeredByUserId });
  }

  /**
   * What a retry of the queue has to read: the entity types that have queued records AND the levels of the SAME source's hierarchy above them. A unit that failed for want of its property cannot be helped by
   * reading units again when that property is new at the source — it has to be read (and created) first; the levels above are read in full too and cost nothing (an unchanged record is skipped by its hash).
   * Only types the source supplies, in the order a run processes them.
   */
  private retryScope(queuedTypes: MappedEntityType[], supported: MappedEntityType[] | null): MappedEntityType[] {
    const wanted = new Set<MappedEntityType>(queuedTypes);
    for (const type of queuedTypes) for (const above of ancestorEntityTypes(type)) wanted.add(above);
    const offered = (type: MappedEntityType): boolean => queuedTypes.includes(type) || !supported || supported.length === 0 || supported.includes(type);
    return HIERARCHY_ORDER.filter((type) => wanted.has(type) && offered(type));
  }

  /** The webhook path's entry point — called by `SyncWebhookController` AFTER signature verification and
   *  duplicate-event rejection have already passed. Reuses the exact same `processRecord` the polling path
   *  uses (field mapping, ownership, conflict detection, create-or-update through the real hierarchy
   *  services) for ONE record, wrapped in its own single-record `SyncExecution` so it shows up in the same
   *  sync history as every polled run — "event processing history" from the spec is this table, not a
   *  second one. Always attributed to the system actor: a webhook delivery is never a human's action. */
  async processWebhookEvent(sourceId: number, entityType: MappedEntityType, payload: Record<string, unknown>): Promise<SyncExecution> {
    const source = await this.loadSource(sourceId);
    if (!source.enabled) throw new ConflictException('Cannot process a webhook for a disabled source.');
    const resolved = this.requireRunnableProfile(source);
    const profile = await this.withSavedDefinitions(resolved.profile, source.id);
    const settings = (source.connectorSettings ?? null) as ConnectorSettings | null;

    const adapter = this.adapterFor(resolved);
    if (!adapter.supportsWebhook || !profile.webhook) {
      throw new BadRequestException('This source\'s connector does not support webhook delivery.');
    }
    // A table does not push records in the shape a webhook handler reads (a database change notification carries { type, table, record, old_record }, not the record): an entity type read as a table is read by schedule or by hand.
    // Which entity types those are is the API style's metadata; nothing here knows a style by name.
    // (A source with API definitions of its own states how each entity type is read: a delivery is read with the same selectors — the style's rule belongs to a source that has none.)
    const style = apiStyleSpec(settings?.apiStyle);
    if (!profile.sourceDefinitions && !acceptsWebhook(style, entityType)) {
      throw new BadRequestException(
        acceptsAnyWebhook(style)
          ? `${entityType} are read as a table by schedule or by hand; they do not take webhook deliveries.`
          : `A source whose system is ${style.systemIs} is read by schedule or by hand; it does not take webhook deliveries.`,
      );
    }
    if (!(source.supportedEntities ?? []).includes(entityType)) {
      throw new BadRequestException(`This source is not configured to support ${entityType}.`);
    }
    if (!profile.entities[entityType]) {
      throw new BadRequestException(`The provider "${profile.name}" does not supply ${entityType}.`);
    }

    // Same real lock runSync uses — a webhook delivery writes through the identical create-or-update path a
    // poll sync does, so the two must never run concurrently for the same source either (see
    // SyncSourceLock's own doc comment). A sender that gets the resulting ConflictException will see it as
    // an ordinary failed delivery and retry later, by design — there is no reason to make a webhook wait
    // for a lock a poll sync might hold for a long time.
    await this.locks.claim(sourceId);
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

      const record = adapter.normalizeWebhookPayload(entityType, payload, profile, settings);
      execution.recordsFetched = 1;
      await this.processRecord(source, entityType, record, execution, SYSTEM_ACTOR, profile, settings);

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
      await this.locks.release(sourceId);
    }
  }

  /**
   * FILE IMPORT — the rows of ONE uploaded file, of ONE entity type, into a source that is fed by files. It is the same engine as a sync, minus the fetching: each row is a `NormalizedExternalRecord` and goes through
   * `processRecord` exactly as an API record does (the source's field mapping and ownership, source-scoped identity, validation, same-source parent resolution, duplicate probe, idempotent hash, history, retry queue),
   * under the same per-source lock. What differs, on purpose: a file is a batch and not a complete listing, so what the file does NOT contain is never judged (nothing is archived), and a row that cannot be applied
   * is a failed row with its row number — never silently dropped, and never able to stop the rows after it.
   */
  private async prepareImport(sourceId: number, entityType: MappedEntityType): Promise<IntegrationSource> {
    const source = await this.loadSource(sourceId);
    if (source.ingestionMethod !== INGESTION_METHOD.FILE) throw new ConflictException('This source is read from its API: run a sync. Only a source that imports files takes an uploaded file.');
    if (!source.enabled) throw new ConflictException('Cannot import into a disabled source. Enable it first.');
    if (!(source.supportedEntities ?? []).includes(entityType)) throw new BadRequestException(`This source is not set up to import ${entityType}: add them to the data this source supplies first.`);
    return source;
  }

  /**
   * What importing the file would do with each row — create, update, skip, hold as a conflict, hold for review, or fail — and which columns would not be used. READ-ONLY: no execution, no lock, no mapping, no review, no
   * queue entry. Judged by the same decisions the import makes (`planRecord`). At most FILE_IMPORT_LIMITS.previewRows rows are evaluated (said in the result); the import itself has no such limit.
   */
  async previewImport(sourceId: number, input: ImportInput): Promise<SyncPreview> {
    const source = await this.prepareImport(sourceId, input.entityType);
    const { entityType } = input;
    const counts: PreviewCounts = { fetched: 0, create: 0, update: 0, skip: 0, conflict: 0, review: 0, failed: 0 };
    const samples: SyncPreviewEntity['samples'] = [];
    const notes: string[] = [];
    const tally = new FieldUseTally();
    const planned = new Map<MappedEntityType, Set<string>>([[entityType, new Set()]]);
    const note = (action: PlanAction, externalId: string, row: string | undefined, reason: string) => {
      // an ordinary create/update/skip needs no explanation; a create that carries one (a stale link repaired) is shown
      if ((action === 'create' && reason === '') || action === 'update' || action === 'skip' || samples.length >= FILE_IMPORT_LIMITS.previewSamples) return;
      samples.push({ action, externalId, reason: row ? `${this.rowLabel(row)}: ${reason}` : reason });
    };

    counts.fetched = input.records.length + input.invalid.length;
    for (const bad of input.invalid) {
      counts.failed++;
      note('failed', bad.externalId ?? `(no id, ${bad.row ?? 'row ?'})`, bad.row, bad.message);
    }
    const first = new Map<string, string>();
    const ambiguous = new Set<string>();
    const seen = new Set<string>();
    const signature = (record: NormalizedExternalRecord): string => JSON.stringify(canonicalJson({ f: record.fields, p: record.parentExternalId ?? null }));
    for (const record of input.records) {
      if (!first.has(record.externalId)) first.set(record.externalId, signature(record));
      else if (first.get(record.externalId) !== signature(record)) ambiguous.add(record.externalId);
    }
    let evaluated = 0;
    for (const record of input.records) {
      if (evaluated >= FILE_IMPORT_LIMITS.previewRows) {
        notes.push(`Only the first ${FILE_IMPORT_LIMITS.previewRows} rows were checked for this preview; the counts are for those. The import itself reads the whole file.`);
        break;
      }
      evaluated++;
      if (ambiguous.has(record.externalId)) {
        counts.failed++;
        note('failed', record.externalId, record.sourceRow, 'This id appears more than once in the file with different data, so none of those rows would be applied.');
        continue;
      }
      if (seen.has(record.externalId)) {
        counts.skip++;
        continue;
      }
      seen.add(record.externalId);
      const verdict = await this.planRecord(source, entityType, record, null, null, planned, tally);
      counts[verdict.action === 'failed' ? 'failed' : verdict.action]++;
      note(verdict.action, record.externalId, record.sourceRow, verdict.reason ?? '');
    }
    const entity: SyncPreviewEntity = { entityType, ...counts, samples, truncated: evaluated < input.records.length };
    const rows = tally.rows();
    return { syncType: SyncType.FULL, entities: [entity], totals: counts, fieldUse: rows.length > 0 ? [{ entityType, fields: rows }] : [], notes };
  }

  /**
   * Starts the import in the BACKGROUND and answers at once with the RUNNING execution (a file of thousands of rows takes minutes; an HTTP request held open that long is cut by every proxy). The execution is the
   * progress — the screens poll it — and the lock, the heartbeat and the failure handling are those of a sync. Refused (409) while another run of the same source holds the lock.
   */
  async startImport(sourceId: number, input: ImportInput, triggeredByUserId?: number): Promise<SyncExecution> {
    const source = await this.prepareImport(sourceId, input.entityType);
    await this.locks.claim(source.id);
    let execution: SyncExecution;
    try {
      execution = await this.executions.save(this.executions.create({
        source,
        triggerType: SyncTriggerType.FILE_IMPORT,
        // a file is a statement of the rows it holds, not a "changed since" window
        syncType: SyncType.FULL,
        entityTypes: [input.entityType],
        status: SyncExecutionStatus.RUNNING,
        startedAt: new Date(),
        triggeredBy: triggeredByUserId ?? null,
        checkpoint: { fileImport: { fileName: input.fileName, rows: input.records.length + input.invalid.length } },
        recordsFetched: 0, recordsCreated: 0, recordsUpdated: 0, recordsSkipped: 0, recordsFailed: 0,
      }));
      await this.locks.attachExecution(source.id, execution.id).catch(() => undefined);
    } catch (error) {
      await this.locks.release(source.id).catch(() => undefined);
      throw error;
    }
    const actor: Actor = triggeredByUserId ? { kind: 'user', id: triggeredByUserId, roleNames: [] } : SYSTEM_ACTOR;
    const run = this.executeImport(source, input, execution, actor)
      .catch((error: unknown) => {
        // `executeImport` records its own failures; this is only a last net for a bookkeeping error (the database itself unreachable).
        this.logger.error(`Background import into source ${sourceId} ended abnormally: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => this.activeRuns.delete(run));
    this.activeRuns.add(run);
    return execution;
  }

  /** The import run itself, assumed to hold the source's lock; releases it at the end, whatever happened. Never throws for a failure of the run — that is the execution's status. */
  private async executeImport(source: IntegrationSource, input: ImportInput, startedExecution: SyncExecution, actor: Actor): Promise<SyncExecution> {
    const { entityType } = input;
    let execution = startedExecution;
    const stopHeartbeat = this.locks.startHeartbeat(source.id);
    try {
      try {
        execution.recordsFetched = input.records.length + input.invalid.length;
        // A row that could not be read is a failed row with the reason — never dropped.
        for (const bad of input.invalid) await this.recordUnreadable(source, entityType, bad, execution, 0);
        // One id must mean one record: the same id twice with different data is settled BEFORE anything is written (neither row is applied); the very same row twice is applied once.
        const records = await this.settleDuplicateIds(source, entityType, input.records, execution);
        let done = 0;
        for (const record of records) {
          await this.processRecord(source, entityType, record, execution, actor, null, null);
          // the counters are saved as the run goes, so the screen that polls the execution sees it move
          if (++done % 100 === 0) await this.executions.save(execution);
        }
        await this.touchSeen(source.id, entityType, records.map((record) => record.externalId));
        execution.status = execution.recordsFailed === 0
          ? SyncExecutionStatus.SUCCEEDED
          : (execution.recordsCreated + execution.recordsUpdated + execution.recordsSkipped > 0 ? SyncExecutionStatus.PARTIALLY_FAILED : SyncExecutionStatus.FAILED);
      } catch (error) {
        execution.status = SyncExecutionStatus.FAILED;
        execution.errorSummary = this.truncate(sanitizeExternalMessage(error instanceof Error ? error.message : 'Unknown error while importing the file.', [], 480));
      }
      const finishedAt = new Date();
      execution.finishedAt = finishedAt;
      execution = await this.executions.save(execution);

      source.lastSyncStatus = execution.status;
      if (execution.status === SyncExecutionStatus.FAILED) {
        source.lastFailureAt = finishedAt;
        source.lastError = execution.errorSummary ?? 'The import failed.';
      } else {
        source.lastSyncedAt = finishedAt;
        if (execution.status === SyncExecutionStatus.PARTIALLY_FAILED) {
          source.lastFailureAt = finishedAt;
          source.lastError = `${execution.recordsFailed} row(s) of the last file could not be imported.`;
        } else {
          source.lastError = null;
        }
      }
      // a source that imports files is never scheduled: nothing about its next attempt, and no back-off (a bad file is not a broken connection)
      await this.sources.save(source);
      return execution;
    } finally {
      stopHeartbeat();
      await this.locks.release(source.id).catch((error: unknown) => {
        this.logger.warn(`Could not release the lock of source ${source.id}: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }

  /**
   * Retries ONE external record (a failed one, or one held for review): the provider is read for the record's entity type and only that record is processed, through exactly the path a sync uses —
   * every check, hold and permission-free safeguard of it applies. A run that is restricted this way never judges what is missing from the listing. Waits for the run (it is one record).
   */
  async retryRecord(sourceId: number, entityType: MappedEntityType, externalId: string, triggeredByUserId?: number): Promise<SyncExecution> {
    return this.runSync(sourceId, { syncType: SyncType.FULL, entityTypes: [entityType], triggerType: SyncTriggerType.MANUAL, triggeredByUserId, onlyExternalIds: [externalId] });
  }

  /**
   * A PREVIEW of a sync: what it would do with each record the provider sends — create, update, skip, hold as a conflict, hold for review, or fail — and which provider fields it would not use. It reads
   * the provider and CCB and WRITES NOTHING: no execution, no lock, no mapping, no review, no queue entry. The verdicts mirror processRecord's decisions; a record whose parent is created by this same run
   * counts as creatable. A listing longer than the preview's page limit is read only that far (said in the result).
   */
  async previewSync(sourceId: number, options: Pick<RunSyncOptions, 'syncType' | 'entityTypes'>): Promise<SyncPreview> {
    const prepared = await this.prepare(sourceId, { ...options, triggerType: SyncTriggerType.MANUAL, dryRun: true });
    if ('failed' in prepared) throw new BadRequestException('The source cannot be previewed.');
    const { source, adapter, authConfig, profile, settings, entityTypes } = prepared;
    const planned = new Map<MappedEntityType, Set<string>>();
    const entities: SyncPreviewEntity[] = [];
    const fieldUse: SyncPreview['fieldUse'] = [];
    const notes: string[] = [];

    for (const entityType of entityTypes) {
      const counts: PreviewCounts = { fetched: 0, create: 0, update: 0, skip: 0, conflict: 0, review: 0, failed: 0 };
      const samples: SyncPreviewEntity['samples'] = [];
      const tally = new FieldUseTally();
      planned.set(entityType, new Set());
      const note = (action: PlanAction, externalId: string, reason: string) => {
        // an ordinary create/update/skip needs no explanation; a create that carries one (a stale link repaired) is shown
        if (((action === 'create' && reason !== '') || (action !== 'create' && action !== 'update' && action !== 'skip')) && samples.length < PREVIEW_SAMPLES_PER_ENTITY) samples.push({ action, externalId, reason });
      };
      const updatedSince = await this.resolveUpdatedSince(source, entityType, options.syncType, adapter, profile, settings);
      // the entity type's own page size and ceilings (its definition), else the source's run settings and the engine's limits
      const limits = this.fetchLimitsFor(entityType, profile, settings);
      const pageSize = limits.pageSize;
      const previewPages = Math.min(PREVIEW_MAX_PAGES, limits.maxPages);
      let cursor: string | null = null;
      let hasMore = true;
      let pages = 0;
      let truncated = false;
      while (hasMore) {
        if (++pages > previewPages || counts.fetched >= limits.maxRecords) {
          truncated = true;
          break;
        }
        const page = await this.fetchPageWithRetry(adapter, { authConfig, entityType, pageSize, cursor, updatedSince, profile, settings });
        const invalid = page.invalid ?? [];
        counts.fetched += page.records.length + invalid.length;
        for (const bad of invalid) {
          counts.failed++;
          note('failed', bad.externalId ?? '(no id)', bad.message);
        }
        // a meter's external id is its identity: a repeat of the same record is skipped, an id that arrives with different data fails
        const seenInPage = new Map<string, string>();
        const ambiguous = new Set<string>();
        if (METER_ENTITY_TYPES.includes(entityType)) {
          const first = new Map<string, string>();
          for (const record of page.records) {
            const signature = JSON.stringify(canonicalJson({ f: record.fields, p: record.parentExternalId ?? null }));
            if (!first.has(record.externalId)) first.set(record.externalId, signature);
            else if (first.get(record.externalId) !== signature) ambiguous.add(record.externalId);
          }
        }
        for (const record of page.records) {
          if (ambiguous.has(record.externalId)) {
            counts.failed++;
            note('failed', record.externalId, 'This external id appears more than once in the response with different data, so none of it would be applied.');
            continue;
          }
          if (seenInPage.has(record.externalId) && METER_ENTITY_TYPES.includes(entityType)) {
            counts.skip++;
            continue;
          }
          seenInPage.set(record.externalId, record.externalId);
          const verdict = await this.planRecord(source, entityType, record, profile, settings, planned, tally);
          counts[verdict.action === 'failed' ? 'failed' : verdict.action]++;
          note(verdict.action, record.externalId, verdict.reason ?? '');
        }
        if (page.hasMore && (page.nextCursor === null || page.nextCursor === cursor)) {
          notes.push('The source reported more ' + entityType + ' but did not move its paging forward, so the preview stopped there.');
          truncated = true;
          break;
        }
        cursor = page.nextCursor;
        hasMore = page.hasMore;
      }
      if (truncated) {
        notes.push(
          counts.fetched >= limits.maxRecords
            ? 'Only the first ' + counts.fetched + ' ' + entityType + ' were read for this preview (the most records' + (limits.maxRecordsIsOwn ? ' set for this entity type' : ' one run reads') + ' is ' + limits.maxRecords + '); the counts are for those.'
            : 'Only the first ' + previewPages + ' pages of ' + entityType + ' were read for this preview; the counts are for those.',
        );
      }
      entities.push({ entityType, ...counts, samples, truncated });
      const rows = tally.rows();
      if (rows.length > 0) fieldUse.push({ entityType, fields: rows });
    }

    const totals: PreviewCounts = { fetched: 0, create: 0, update: 0, skip: 0, conflict: 0, review: 0, failed: 0 };
    for (const entity of entities) for (const key of Object.keys(totals) as Array<keyof PreviewCounts>) totals[key] += entity[key];
    if (options.syncType === SyncType.INCREMENTAL) notes.push('An incremental sync reads only what changed at the source since the last run, so records that did not change are not in these counts.');
    return { syncType: options.syncType, entities, totals, fieldUse, notes };
  }

  /**
   * The preview's verdict on ONE record. READ-ONLY: it follows processRecord's decisions step by step (the same mapping, ownership filter, validation, hash, existing link, version, probe and conflict
   * checks) and reports what would happen instead of doing it.
   */
  private async planRecord(
    source: IntegrationSource,
    entityType: MappedEntityType,
    record: NormalizedExternalRecord,
    profile: ProviderProfile | null,
    settings: ConnectorSettings | null,
    planned: Map<MappedEntityType, Set<string>>,
    tally: FieldUseTally,
  ): Promise<{ action: PlanAction; reason?: string }> {
    void settings;
    try {
      const masterData = MASTER_DATA_TYPES.includes(entityType);
      const isMeter = METER_ENTITY_TYPES.includes(entityType);
      const mapper = fieldMapperFor(entityType, source.fieldMapping, profile?.entities[entityType]?.defaultFieldMapping);
      const allowed = this.allowedFieldsFor(source, entityType);
      tally.add(classifyProviderFields(record.fields, mapper.rename, { allowed, ownable: OWNABLE_FIELDS_BY_ENTITY[entityType] ?? [], reference: CONTEXT_FIELDS_BY_ENTITY[entityType] ?? [], entityCode: ENTITY_CODE_SLOT[entityType] }, mapper.ruleReads));
      const applied = mapper.apply(record.fields);
      if (applied.problems.length > 0) return { action: 'failed', reason: applied.problems.join(' ') };
      // the very same code resolution a run makes (the entity's own code, read from the record's own attribute), so the preview promises what a run writes
      const mappedFields = applySourceEntityCode(entityType, applied.fields, record);
      let relevantFields = Object.fromEntries(Object.entries(mappedFields).filter(([key]) => allowed.has(key)));
      if (masterData) {
        const checked = validateMasterDataFields(entityType, relevantFields);
        if (checked.errors.length > 0) return { action: 'failed', reason: checked.errors.join(' ') };
        relevantFields = checked.fields;
      }
      const context = this.pickContext(mappedFields, CONTEXT_FIELDS_BY_ENTITY[entityType]);
      const parentPart = masterData && record.parentExternalId ? { __parent: record.parentExternalId } : {};
      const payloadHash = this.hashPayload({ ...relevantFields, ...(context ? { __context: context } : {}), ...parentPart });
      const existing = await this.mappings.findOne({ where: { source: { id: source.id }, externalId: record.externalId, entityType } });
      // a stale link (its CCB record is gone) is planned as what a run does: the record is created again and the link repaired
      const stale = existing && !(await this.linkedRecordExists(entityType, existing.entityId)) ? existing : null;

      const state = record.sourceState;
      if (masterData && state && (state.deleted || state.inactive)) {
        return existing && !stale
          ? { action: 'update', reason: 'Marked gone at the source: it would be archived or deactivated, unless it is in use.' }
          : { action: 'skip', reason: 'Marked gone at the source and not in CCB: it would not be created.' };
      }

      if (existing && !stale) {
        if (isOlderVersion(record.externalUpdatedAt, existing.externalUpdatedAt)) return { action: 'skip', reason: 'Older than the version CCB already holds.' };
        if (existing.syncHash === payloadHash) return { action: 'skip', reason: 'Unchanged since the last sync.' };
        if (isMeter) {
          if ('serialNumber' in relevantFields && canonicalSerial(relevantFields.serialNumber as string | null | undefined) === null) {
            return { action: 'failed', reason: 'The source sent a blank serial number for a meter that has one; it would be refused and the serial number kept.' };
          }
          relevantFields = await this.resolveMeterLists(source, entityType, relevantFields);
          await this.meterHandlerFor(entityType).validate(relevantFields);
        }
        const current = (await this.hierarchyServiceFor(entityType).findOneEntity(existing.entityId)) as unknown as Record<string, unknown>;
        let differing = 0;
        let conflicting = 0;
        for (const [field, value] of Object.entries(relevantFields)) {
          if (this.valuesEqual(current[field], value)) continue;
          if (await this.findConflictingSource(entityType, existing.entityId, field, source.id)) conflicting++;
          else differing++;
        }
        if (conflicting > 0) return { action: 'conflict', reason: conflicting + ' field(s) are also owned by another source that holds a different value; nothing would be applied to them until a person decides.' };
        return differing > 0 ? { action: 'update' } : { action: 'skip', reason: 'CCB already holds what the source sent.' };
      }

      // not in CCB yet
      this.validateRequiredFields(entityType, relevantFields);
      if (isMeter) {
        relevantFields = await this.resolveMeterLists(source, entityType, relevantFields);
        await this.meterHandlerFor(entityType).validate(relevantFields);
      }
      let parentFields: Record<string, unknown> = {};
      try {
        // the very same resolution a real run makes (it only reads, so a preview and a run decide identically)
        parentFields = await this.resolveParentFields(source, entityType, record.parentExternalId);
      } catch (error) {
        const parentType = PARENT_ENTITY_TYPE[entityType];
        // a parent this very run would create: one of THIS source's own records (an external id this run will map)
        const failure = error instanceof UnresolvedParentError ? error.failure : undefined;
        const createdByThisRun = !!parentType && failure?.kind === 'parent_not_synced' && failure.parentExternalId !== undefined && !!planned.get(parentType)?.has(failure.parentExternalId);
        if (!createdByThisRun) throw error;
      }
      if (isMeter) {
        const prior = await this.meterReviews.findForRecord(source.id, entityType, record.externalId);
        if (prior?.status === MeterSyncReviewStatus.REJECTED) return { action: 'skip', reason: 'An administrator rejected this external meter; it is skipped.' };
        const parentValue = Number(parentFields.masterMeterId);
        const found = await this.meterHandlerFor(entityType).findDuplicateCandidates(relevantFields, Number.isInteger(parentValue) ? parentValue : null);
        if (found.length > 0) return { action: 'review', reason: describeCandidates(found) };
      } else if (masterData) {
        const candidate = await this.adoption.findCandidate(source.id, entityType, relevantFields, parentFields);
        if (candidate) return { action: 'update', reason: 'It would be linked to the CCB record that already exists (matched by ' + candidate.matchedBy + ').' };
      }
      planned.get(entityType)?.add(record.externalId);
      return stale ? { action: 'create', reason: 'The CCB record this record was linked to no longer exists: it would be created again and the link repaired.' } : { action: 'create' };
    } catch (error) {
      return { action: 'failed', reason: this.truncate(sanitizeExternalMessage(error instanceof Error ? error.message : 'The record could not be evaluated.', [], 300)) };
    }
  }

  private async syncOneEntityType(prepared: PreparedRun, entityType: MappedEntityType, execution: SyncExecution): Promise<{ complete: boolean; seen: Set<string> }> {
    const { source, adapter, authConfig, options, profile, settings, actor } = prepared;
    const updatedSince = await this.resolveUpdatedSince(source, entityType, options.syncType, adapter, profile, settings);
    // the entity type's own page size and ceilings (its definition), else the source's run settings and the engine's limits
    const limits = this.fetchLimitsFor(entityType, profile, settings);
    const pageSize = limits.pageSize;
    const seen = new Set<string>();
    let cursor: string | null = null;
    let hasMore = true;
    let pages = 0;
    let fetched = 0;

    while (hasMore) {
      if (++pages > limits.maxPages) {
        throw new Error(`The source returned more than ${limits.maxPages} pages of ${entityType}${limits.maxPagesIsOwn ? ' (the limit set for this entity type)' : ''}; the run was stopped.`);
      }
      const page = await this.fetchPageWithRetry(adapter, {
        authConfig, entityType, pageSize, cursor, updatedSince, profile, settings,
      });
      // A provider that sends more than the record ceiling is stopped BEFORE anything of the page is written — never followed without end, and never mistaken for a complete listing.
      fetched += page.records.length + (page.invalid?.length ?? 0);
      if (fetched > limits.maxRecords) {
        throw new Error(`The source returned more than ${limits.maxRecords} ${entityType} in one run${limits.maxRecordsIsOwn ? ' (the limit set for this entity type)' : ''}; the run was stopped.`);
      }
      const only = options.onlyExternalIds ? new Set(options.onlyExternalIds) : null;
      const invalid = (page.invalid ?? []).filter((bad) => !only || (bad.externalId !== null && only.has(bad.externalId)));
      if (only) page.records = page.records.filter((record) => only.has(record.externalId));
      execution.recordsFetched += page.records.length + invalid.length;

      // A row the source sent that could not be read is a failed record with the reason — never dropped, and it still counts as "seen" (it did not vanish).
      for (const bad of invalid) {
        if (bad.externalId) seen.add(bad.externalId);
        await this.recordUnreadable(source, entityType, bad, execution, pages);
      }
      // A meter's external id is its identity: one that appears twice in one response is settled before anything is written (see settleDuplicateIds).
      const records = METER_ENTITY_TYPES.includes(entityType) ? await this.settleDuplicateIds(source, entityType, page.records, execution) : page.records;
      for (const record of records) {
        seen.add(record.externalId);
        await this.processRecord(source, entityType, record, execution, actor, profile, settings);
      }
      await this.touchSeen(source.id, entityType, page.records.map((r) => r.externalId));

      // A provider that says there is more but gives no way forward — or hands back the cursor it was just asked for — would be asked for the same page forever. Stop it, with the reason; what this
      // run already wrote stays, and is checkpointed below only for pages that moved on.
      if (page.hasMore && (page.nextCursor === null || page.nextCursor === cursor)) {
        throw new Error(`The source reported more ${entityType} but did not move its paging forward, so the run was stopped.`);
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
    // The listing is COMPLETE when no "changed since" window narrowed it and every page was read to the end (an exception above never reaches here).
    return { complete: updatedSince === null && !options.onlyExternalIds, seen };
  }

  /**
   * The incremental high-water mark MUST be measured in the EXTERNAL system's own clock
   * (`externalUpdatedAt`), never CCB's (`lastSyncedAt`/`source.lastSyncedAt`) — the two can drift (network
   * latency, a paused/resumed run, clock skew), and comparing a CCB timestamp against the adapter's own
   * `externalUpdatedAt` filter would silently skip or re-fetch the wrong records. No prior mapping has an
   * `externalUpdatedAt` yet (nothing has ever synced for this source/entityType) -> `null`, i.e. this first
   * "incremental" request honestly becomes a full fetch rather than guessing a cutoff in the wrong clock.
   *
   * The window then reaches BACK from that mark: by the oldest record still waiting in the retry queue (a
   * record that failed must be offered again, so the mark may not step past it), and by an overlap (a row that
   * changed while a page was being read is read again). Re-reading is cheap and safe: an unchanged record is
   * skipped by its hash. A failed record that carries no change time at all cannot be bounded, so the entity
   * is then read in full.
   */
  private async resolveUpdatedSince(
    source: IntegrationSource,
    entityType: MappedEntityType,
    syncType: SyncType,
    adapter: ProviderAdapter,
    profile: ProviderProfile,
    settings: ConnectorSettings | null,
  ): Promise<Date | null> {
    // Incremental only where the provider can be asked for "changed since": an entity its profile has no `updatedSince` for is fetched in full, every time.
    if (syncType === SyncType.FULL || !adapter.supportsIncremental || adapter.incrementalFor?.(entityType, profile, settings) === false) return null;
    // A stale link (its CCB record was deleted) is repaired by reading its record again, and an incremental window never offers a record the source has not changed: while one exists the entity is read in full.
    if (await this.parents.hasStaleLinks(source.id, entityType)) return null;
    const latest = await this.mappings
      .createQueryBuilder('m')
      .select('MAX(m.externalUpdatedAt)', 'max')
      .where('m.source = :sourceId', { sourceId: source.id })
      .andWhere('m.entityType = :entityType', { entityType })
      .getRawOne<{ max: Date | string | null }>();
    if (!latest?.max) return null;

    const floor = await this.failedRecords.retryFloor(source.id, entityType);
    if (floor.fullFetchNeeded) return null;
    let since = new Date(latest.max);
    if (floor.since && floor.since < since) since = floor.since;
    const overlap = effectiveOverlapMs(settings);
    return overlap > 0 ? new Date(since.getTime() - overlap) : since;
  }

  /**
   * How one entity type is paged in a run: the page size (its definition's own `limits.pageSize`, else the source's run setting, else the engine's default; never above the ceiling) and the ceilings that stop a provider
   * whose paging never ends (`limits.maxPages`, `limits.maxRecords` — a definition may state a LOWER limit than the engine's, never a higher one). Read at the moment it is asked, from the definition the run executes.
   */
  private fetchLimitsFor(
    entityType: MappedEntityType,
    profile: ProviderProfile,
    settings: ConnectorSettings | null,
  ): { pageSize: number; maxPages: number; maxRecords: number; maxPagesIsOwn: boolean; maxRecordsIsOwn: boolean } {
    let own: { pageSize?: number; maxPages?: number; maxRecords?: number } | undefined;
    try {
      own = definitionFor(entityType, profile, settings).limits;
    } catch {
      // an entity type the source cannot supply is not fetched at all (the run was refused before it got here)
    }
    const maxPages = Math.min(own?.maxPages ?? PROFILE_LIMITS.maxPagesPerEntity, PROFILE_LIMITS.maxPagesPerEntity);
    const maxRecords = Math.min(own?.maxRecords ?? PROFILE_LIMITS.maxRecordsPerEntity, PROFILE_LIMITS.maxRecordsPerEntity);
    return {
      pageSize: Math.min(own?.pageSize ?? effectivePageSize(settings, PAGE_SIZE), MAX_PAGE_SIZE),
      maxPages,
      maxRecords,
      maxPagesIsOwn: own?.maxPages !== undefined && own.maxPages < PROFILE_LIMITS.maxPagesPerEntity,
      maxRecordsIsOwn: own?.maxRecords !== undefined && own.maxRecords < PROFILE_LIMITS.maxRecordsPerEntity,
    };
  }

  private async fetchPageWithRetry(adapter: ProviderAdapter, params: Parameters<ProviderAdapter['fetchPage']>[0]) {
    let lastError: unknown;
    for (let attempt = 0; attempt <= PAGE_FETCH_RETRY_DELAYS_MS.length; attempt++) {
      try {
        return await adapter.fetchPage(params);
      } catch (error) {
        lastError = error;
        // Only a transient failure is worth waiting for: a 401, a 404, a certificate problem or an answer of the wrong shape is the same on every try.
        if (!isRetryableFetchError(error)) break;
        if (attempt < PAGE_FETCH_RETRY_DELAYS_MS.length) {
          const asked = error instanceof ExternalFetchError ? (error.retryAfterMs ?? 0) : 0;
          await sleep(Math.max(PAGE_FETCH_RETRY_DELAYS_MS[attempt], asked));
        }
      }
    }
    throw lastError;
  }

  /** Marks every record a page offered as seen now — one statement per page — so "last seen at the source" is true for records whose content had not changed too. */
  private async touchSeen(sourceId: number, entityType: MappedEntityType, externalIds: string[]): Promise<void> {
    if (externalIds.length === 0) return;
    await this.mappings
      .createQueryBuilder()
      .update(EntitySourceMapping)
      .set({ lastSeenAt: new Date() })
      .where('source_id = :sourceId AND entity_type = :entityType AND external_id IN (:...ids)', { sourceId, entityType, ids: externalIds })
      .execute();
  }

  /** A row of a page that could not be read: a failed record with the reason, no retry (the row itself has to change). */
  private async recordUnreadable(source: IntegrationSource, entityType: MappedEntityType, bad: InvalidExternalRecord, execution: SyncExecution, page: number): Promise<void> {
    const externalId = bad.externalId ?? (bad.row ? `(no id, ${bad.row})` : `(no id, page ${page})`);
    const message = this.truncate(bad.row ? `${this.rowLabel(bad.row)}: ${bad.message}` : bad.message);
    await this.saveResult(execution, entityType, externalId, null, SyncRecordAction.FAILED, { errorMessage: message, retryable: false });
    execution.recordsFailed++;
    if (bad.externalId) {
      await this.failedRecords.recordFailure({ sourceId: source.id, entityType, externalId, externalUpdatedAt: null, message, retryable: false, executionId: execution.id });
    }
  }

  /** After the listings: for every entity type that was listed COMPLETELY, the records that are no longer offered are archived / held (see MasterDataLifecycleService). Children first. */
  private async reconcileLifecycle(prepared: PreparedRun, execution: SyncExecution, complete: ReadonlyMap<MappedEntityType, ReadonlySet<string>>): Promise<void> {
    const { source, settings, actor } = prepared;
    if (effectiveMissingPolicy(settings) === MISSING_RECORD_POLICY.IGNORE) return;
    const warnings: string[] = [];
    // children before parents: the order the run processed the entity types in, reversed
    for (const entityType of [...prepared.entityTypes].reverse()) {
      const seen = complete.get(entityType);
      if (!seen || !MASTER_DATA_TYPES.includes(entityType)) continue;
      const report = await this.lifecycle.reconcileMissing(source, entityType, seen, settings, actor);
      for (const outcome of report.outcomes) await this.applyOutcome(execution, entityType, outcome.externalId, outcome);
      if (report.suppressed) {
        warnings.push(report.suppressed);
        this.logger.warn(`Source ${source.id}: ${report.suppressed}`);
      }
    }
    if (warnings.length > 0) {
      execution.checkpoint = { ...execution.checkpoint, lifecycleWarnings: warnings };
      await this.executions.save(execution);
    }
  }

  /** Writes what the lifecycle step did with one record into the history and the run's counters. */
  private async applyOutcome(execution: SyncExecution, entityType: MappedEntityType, externalId: string, outcome: LifecycleOutcome): Promise<void> {
    if (outcome.quiet) {
      execution.recordsSkipped++;
      return;
    }
    await this.saveResult(execution, entityType, externalId, outcome.entityId, outcome.action, { errorMessage: outcome.message ? this.truncate(outcome.message) : undefined });
    if (outcome.action === SyncRecordAction.ARCHIVED || outcome.action === SyncRecordAction.REACTIVATED || outcome.action === SyncRecordAction.ADOPTED) execution.recordsUpdated++;
    else execution.recordsSkipped++;
  }

  /** Whether the CCB record a mapping points at is still there (not deleted): a meter through its own handler, master data through the same live-record check the parent resolution makes. */
  private linkedRecordExists(entityType: MappedEntityType, entityId: number): Promise<boolean> {
    return METER_ENTITY_TYPES.includes(entityType) ? this.meterHandlerFor(entityType).exists(entityId) : this.parents.liveRecordExists(entityType, entityId);
  }

  private async processRecord(
    source: IntegrationSource,
    entityType: MappedEntityType,
    record: NormalizedExternalRecord,
    execution: SyncExecution,
    actor: Actor,
    profile: ProviderProfile | null,
    settings: ConnectorSettings | null = null,
  ): Promise<void> {
    try {
      const masterData = MASTER_DATA_TYPES.includes(entityType);
      // The mapping of this entity type: the rename mapping (the profile's default for it, overridden key by key by the source's own — a legacy flat mapping reads exactly as it always did) and the source's field
      // rules (provider-profile/field-rules.ts) together. A rule that could not fill its field — a required field the source did not send, a value that cannot be converted — fails THIS record with the reason; it never fails the run.
      const mapper = fieldMapperFor(entityType, source.fieldMapping, profile?.entities[entityType]?.defaultFieldMapping);
      const applied = mapper.apply(record.fields);
      if (applied.problems.length > 0) throw new RecordValidationError(applied.problems.join(' '));
      // THE entity's own code (`communityCode`, `propertyCode`, `unitCode`, `masterMeterCode`, `subMeterCode`) is read from the record's own attribute, found ONCE, for every way a record arrives, by
      // applySourceEntityCode — the field mapping may have dropped it. It is then an ordinary field: written only when this source owns it (allowedFieldsFor). There is no generic business code to fall back on.
      const mappedFields = applySourceEntityCode(entityType, applied.fields, record);
      const allowed = this.allowedFieldsFor(source, entityType);
      let relevantFields = Object.fromEntries(Object.entries(mappedFields).filter(([key]) => allowed.has(key)));
      // What the database could not hold exactly as the source sent it (a decimal rounded to its column's places, a category word stored as CCB's code): said in the history of the record, never done quietly.
      let notes: string[] = [];
      // Master data is checked against what the database can hold BEFORE anything is hashed or written: a value that does not fit is a named failure, never cut off, never replaced — and a value that fits is kept
      // as it was sent (no trimming, no re-casing).
      if (masterData) {
        const checked = validateMasterDataFields(entityType, relevantFields);
        if (checked.errors.length > 0) throw new RecordValidationError(checked.errors.join(' '));
        relevantFields = checked.fields;
        notes = checked.notes;
      }
      // Hashed over the OWNED subset, not the full mapped payload: hashing the full payload would hide a
      // real, pending change whenever an administrator GRANTS this source ownership of a field whose
      // upstream value has not otherwise changed since the last sync -- the full-payload hash would still
      // match (nothing upstream moved), so the newly-owned field would silently never get applied until
      // some unrelated field happened to change too. Hashing the already-filtered subset means a change to
      // WHAT is owned is itself a hash change, exactly like a change to a value is.
      // What a source may REPORT beside the fields it owns (a meter's floor, location ...): kept with the mapping for an administrator to read, never applied (CONTEXT_FIELDS_BY_ENTITY).
      // It is part of the hash, so a changed report refreshes the stored context even when no owned field moved.
      const context = this.pickContext(mappedFields, CONTEXT_FIELDS_BY_ENTITY[entityType]);
      // The parent the source names is part of what it said: a record that moves to another parent must not be skipped as "unchanged".
      const parentPart = masterData && record.parentExternalId ? { __parent: record.parentExternalId } : {};
      const payloadHash = this.hashPayload({ ...relevantFields, ...(context ? { __context: context } : {}), ...parentPart });
      const existingMapping = await this.mappings.findOne({
        where: { source: { id: source.id }, externalId: record.externalId, entityType },
      });
      // A STALE link: the mapping says this external record is CCB record N, but N no longer exists (deleted). A link is verified BEFORE it is used — it is never skipped as "unchanged", never updated (there is nothing to
      // update) and never failed on. The record is treated as not yet in CCB and created by the normal workflow below (its parent first — ParentResolutionService —, a record CCB already holds is linked, a meter that
      // looks like another is held), and THIS mapping row — same source, same external id, neither is ever changed — is pointed at the new record: no second mapping, no second CCB record.
      const stale = existingMapping && !(await this.linkedRecordExists(entityType, existingMapping.entityId)) ? existingMapping : null;
      const mapping = stale ? null : existingMapping;

      // A record that says it is deleted or inactive at the source is never created, and an existing one follows (archive / deactivate, unless it is in use).
      const state = record.sourceState;
      if (masterData && state && (state.deleted || state.inactive)) {
        if (!mapping) {
          await this.saveResult(execution, entityType, record.externalId, null, SyncRecordAction.SKIPPED, { errorMessage: this.truncate(`Not created: ${state.reason ?? 'the source reports it as no longer in use'}.`) });
          execution.recordsSkipped++;
        } else {
          const outcome = await this.lifecycle.markGone(source, entityType, mapping, state.deleted ? 'deleted' : 'inactive', state.reason ?? 'it is no longer in use at the source', actor);
          await this.applyOutcome(execution, entityType, record.externalId, outcome);
        }
        await this.failedRecords.clear(source.id, entityType, record.externalId);
        return;
      }

      // An older version than the one CCB already applied (a late or replayed delivery) never overwrites newer data. Compared to the millisecond (see isOlderVersion). A stale link has no version to protect.
      if (mapping && isOlderVersion(record.externalUpdatedAt, mapping.externalUpdatedAt)) {
        await this.saveResult(execution, entityType, record.externalId, mapping.entityId, SyncRecordAction.SKIPPED, { errorMessage: 'Older than the version CCB already holds, so it was not applied.' });
        execution.recordsSkipped++;
        return;
      }

      // The record's second identifier at the source, kept beside its external id (see EntitySourceMapping.externalAlias). A NEW or CHANGED one is checked against the connection's other records before anything is
      // written. A record without one keeps whatever alias it has: a missing value is never a reason to forget what was learned.
      const alias = this.aliasOf(record);
      const aliasChanged = alias !== null && mapping?.externalAlias !== alias;
      if (!mapping || aliasChanged) await this.assertIdentityFree(source, entityType, record, alias, !mapping);

      // An unchanged payload is skipped — unless the record still lacks the alias the source now reports (a mapping made before the alias was read, or by a review): that alone is brought up to date.
      if (mapping && mapping.syncHash === payloadHash && !aliasChanged) {
        // Nothing CCB stores changed — but the source may have changed an attribute CCB has no column for (or this is a mapping made before the source record was kept): the record as sent is kept up to date.
        await this.keepSourceRecord(mapping, record);
        // A record that had vanished and is back is brought back.
        const back = masterData ? await this.lifecycle.reactivate(source, entityType, mapping, actor) : null;
        if (back) await this.applyOutcome(execution, entityType, record.externalId, back);
        else {
          await this.saveResult(execution, entityType, record.externalId, mapping.entityId, SyncRecordAction.SKIPPED);
          execution.recordsSkipped++;
        }
        await this.failedRecords.clear(source.id, entityType, record.externalId);
        return;
      }

      if (mapping) {
        await this.updateExisting(source, entityType, record, mapping, relevantFields, payloadHash, context, execution, actor, alias, notes);
      } else {
        await this.createNew(source, entityType, record, relevantFields, payloadHash, context, execution, actor, alias, notes, stale);
      }
      await this.failedRecords.clear(source.id, entityType, record.externalId);
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        // Another mapping already claims this (entityType, source, externalId) — a benign race or a
        // reprocessed page, never a reason to fail the record.
        await this.saveResult(execution, entityType, record.externalId, null, SyncRecordAction.SKIPPED);
        execution.recordsSkipped++;
        return;
      }
      const failure = this.truncate(sanitizeExternalMessage(error instanceof Error ? error.message : 'Unknown error processing this record.', [], 480));
      // a row of an uploaded file says where it was ("Row 14: …"), so the person who has to fix the file finds it
      const message = record.sourceRow ? this.truncate(`${this.rowLabel(record.sourceRow)}: ${failure}`) : failure;
      const retryable = !(error instanceof MissingRequiredFieldError || error instanceof RecordValidationError || error instanceof AdoptionAmbiguityError
        || error instanceof DuplicateSourceRecordError || error instanceof NaturalKeyConflictError
        || error instanceof BadRequestException || error instanceof ConflictException || error instanceof NotFoundException);
      await this.saveResult(execution, entityType, record.externalId, null, SyncRecordAction.FAILED, { errorMessage: message, retryable });
      execution.recordsFailed++;
      // Into the retry queue: an incremental run must not step past it, and the screens list it with its reason. A failure that is a reference to a parent carries its structure (kind, parent type,
      // the reference as sent), so an administrator can be shown which references wait for a link, and a run of the connection that supplies the parent can offer these records again.
      const parentFailure = error instanceof UnresolvedParentError ? error.failure : undefined;
      const failureKind = parentFailure?.kind ?? (error instanceof MissingRequiredFieldError ? error.kind : undefined);
      await this.failedRecords
        .recordFailure({
          sourceId: source.id,
          entityType,
          externalId: record.externalId,
          externalUpdatedAt: record.externalUpdatedAt ?? null,
          message,
          retryable,
          executionId: execution.id,
          ...(failureKind ? { failureKind, parentEntityType: PARENT_ENTITY_TYPE[entityType] ?? null, parentExternalId: parentFailure?.parentExternalId ?? record.parentExternalId ?? null } : {}),
        })
        .catch((queueError: unknown) => this.logger.warn(`Could not queue the failed record ${entityType}/${record.externalId}: ${queueError instanceof Error ? queueError.message : String(queueError)}`));
    }
  }

  private async createNew(
    source: IntegrationSource,
    entityType: MappedEntityType,
    record: NormalizedExternalRecord,
    fields: Record<string, unknown>,
    payloadHash: string,
    context: Record<string, unknown> | null,
    execution: SyncExecution,
    actor: Actor,
    alias: string | null = null,
    notes: string[] = [],
    /** The stale mapping row this record is being created again for (its CCB record was deleted): it is repaired, never duplicated. */
    reuse: EntitySourceMapping | null = null,
  ): Promise<void> {
    this.validateRequiredFields(entityType, fields);
    if (reuse) notes = [...notes, `The link to CCB record #${reuse.entityId} was stale (that record no longer exists): the record was created again and the link now points at it.`];
    const isMeter = METER_ENTITY_TYPES.includes(entityType);
    // A meter's list values (type, size, communication type, unit) become CCB list codes through the source's value mappings — a word that has no mapping fails the record, retryably, and is listed for an administrator.
    const storable = isMeter ? await this.resolveMeterLists(source, entityType, fields, { externalId: record.externalId, executionId: execution.id }) : fields;
    // A meter's values are checked (type, length, list value, size) BEFORE it is probed or held: a record that cannot be stored fails with the field named, it does not wait in the review queue.
    if (isMeter) await this.meterHandlerFor(entityType).validate(storable);
    // The parent: this source's OWN mapping (ParentResolutionService) — a parent this source has not sent fails the record retryably and it waits in the retry queue; nothing is created or guessed.
    const parentFields = await this.resolveParentFields(source, entityType, record.parentExternalId);
    // A meter that looks like one CCB already holds is NEVER created, claimed or overwritten here: it is held in the review queue for an administrator.
    if (isMeter && (await this.holdMeterForReview(source, entityType, record, fields, context, parentFields, payloadHash, execution, reuse?.entityId ?? null))) return;

    // A master-data record CCB already holds (entered by hand, or created by another source) is LINKED, not created a second time — by exact natural key only, and only when there is exactly one.
    if (MASTER_DATA_TYPES.includes(entityType)) {
      const candidate = await this.adoption.findCandidate(source.id, entityType, fields, parentFields);
      if (candidate) {
        await this.adoptExisting(source, entityType, record, candidate, fields, payloadHash, context, execution, actor, alias, notes, reuse);
        return;
      }
    }

    // A field the source did not send is not given a value it never sent: where the column can be empty, a new record is written with NULL (not with the column's default); where it cannot (a NOT NULL column),
    // CCB's default has to stand in and the history of the record says which.
    const defaults = MASTER_DATA_TYPES.includes(entityType) ? unsuppliedDefaults(entityType, storable) : { asNull: [] as string[], filledByDefault: [] as string[] };
    const unsupplied = Object.fromEntries(defaults.asNull.map((name) => [name, null]));
    if (defaults.filledByDefault.length > 0) notes = [...notes, `The source did not send ${defaults.filledByDefault.join(', ')}: CCB's default stands in because the column cannot be empty.`];

    // A meter is created by this source: origin EXTERNAL, naming the source (the meter handler stores both). It is created in stock: nothing here installs, assigns or places it.
    const createDto = { ...unsupplied, ...storable, ...parentFields, ...(isMeter ? { originSourceId: source.id } : {}) };

    const mapped = {
      // a stale mapping is repaired in place: the same row (same source and external id), pointed at the new record and no longer marked missing
      ...(reuse ? { id: reuse.id, missingSince: null, reviewReason: null } : {}),
      entityType,
      source,
      externalId: record.externalId,
      externalAlias: alias ?? reuse?.externalAlias ?? null,
      externalUpdatedAt: record.externalUpdatedAt ?? null,
      lastSyncedAt: new Date(),
      syncHash: payloadHash,
      externalContext: context,
      sourceRecord: this.sourceRecordOf(record),
      // the words the source sent for the meter's lists, as sent — the meter itself stores the CCB codes
      ...(isMeter ? { externalValues: listValuesOf(fields) } : {}),
      externalParentId: record.parentExternalId ?? null,
      lastSeenAt: new Date(),
      sourceStatus: 'present' as const,
    };

    let created: { id: number };
    if (isMeter) {
      // The meter and the record that says where it came from are ONE transaction: if the mapping cannot be written the meter is rolled back with it, so an interrupted run never leaves an unmapped meter
      // behind and a retry never creates it twice.
      created = await this.meterHandlerFor(entityType).create(createDto, undefined, actor, {
        afterCreate: async (manager, row) => {
          const repo = manager.getRepository(EntitySourceMapping);
          await repo.save(repo.create({ ...mapped, entityId: row.id }));
        },
      });
      await this.meterReviews.markCreatedIfPending(source.id, entityType, record.externalId, created.id);
    } else {
      try {
        created = await this.hierarchyServiceFor(entityType).create(createDto, undefined, actor);
      } catch (error) {
        // The entity's own unique key (a code, a unit number) refused it: something already holds that key — possibly a record that was deleted but still keeps its code. Said in words; never "benign".
        if (isDuplicateKeyError(error) && MASTER_DATA_TYPES.includes(entityType)) {
          throw new NaturalKeyConflictError('A record with this code, unit number or business code already exists in CCB (it may be a deleted record that still holds the key) and could not be linked or created.');
        }
        throw error;
      }
      await this.mappings.save(this.mappings.create({ ...mapped, entityId: created.id }));
    }

    await this.saveResult(execution, entityType, record.externalId, created.id, SyncRecordAction.CREATED, notes.length > 0 ? { errorMessage: this.truncate(notes.join(' ')) } : {});
    execution.recordsCreated++;
  }

  /** Links an existing CCB record to the external one (mapping + audit), then brings its owned fields up to date through the normal update path — ownership rules and conflicts apply as for any update. */
  private async adoptExisting(
    source: IntegrationSource,
    entityType: MappedEntityType,
    record: NormalizedExternalRecord,
    candidate: AdoptionCandidate,
    fields: Record<string, unknown>,
    payloadHash: string,
    context: Record<string, unknown> | null,
    execution: SyncExecution,
    actor: Actor,
    alias: string | null = null,
    notes: string[] = [],
    /** The stale mapping row this record is being linked again for (its CCB record was deleted): it is repaired, never duplicated. */
    reuse: EntitySourceMapping | null = null,
  ): Promise<void> {
    const now = new Date();
    if (reuse) notes = [...notes, `The link to CCB record #${reuse.entityId} was stale (that record no longer exists): it now points at the record CCB holds.`];
    const mapping = await this.mappings.save(this.mappings.create({
      ...(reuse ? { id: reuse.id, missingSince: null, reviewReason: null } : {}),
      entityType,
      entityId: candidate.entityId,
      source,
      externalId: record.externalId,
      externalAlias: alias ?? reuse?.externalAlias ?? null,
      externalUpdatedAt: record.externalUpdatedAt ?? null,
      lastSyncedAt: now,
      // not the payload's hash yet: it is written once the fields have been applied (below), so a failure in between is re-tried, not skipped as "unchanged"
      syncHash: null,
      externalContext: context,
      sourceRecord: this.sourceRecordOf(record),
      externalParentId: record.parentExternalId ?? null,
      lastSeenAt: now,
      sourceStatus: 'present',
    }));
    await this.adoption.recordAdoption(source, entityType, candidate, record.externalId, actor);

    const { conflicts, wrote } = await this.applyOwnedFields(source, entityType, mapping.entityId, fields, actor);
    mapping.syncHash = payloadHash;
    await this.mappings.save(mapping);

    await this.saveResult(execution, entityType, record.externalId, mapping.entityId, SyncRecordAction.ADOPTED, {
      errorMessage: this.truncate([`Linked to the existing record by ${candidate.matchedBy}${wrote ? ' and brought up to date' : ''}.`, ...notes].join(' ')),
    });
    execution.recordsUpdated++;
    if (conflicts.length > 0) {
      await this.saveResult(execution, entityType, record.externalId, mapping.entityId, SyncRecordAction.CONFLICT, { conflictDetails: conflicts, conflictResolution: ConflictResolution.PENDING });
    }
  }

  /**
   * The alias to keep for a record: the second identifier the source sent (`NormalizedExternalRecord.aliasExternalId`), unless it IS the external id (an identifier is never stored twice) or does not fit its column
   * (the record is then refused in words). `null`: the record has none to record.
   */
  private aliasOf(record: NormalizedExternalRecord): string | null {
    // the source's identifier EXACTLY as sent (no trimming: a space or a case is part of an identifier); an empty one is none
    const alias = record.aliasExternalId;
    if (alias === undefined || alias.trim() === '' || alias === record.externalId) return null;
    if (alias.length > IDENTIFIER_MAX_LENGTH) throw new RecordValidationError(`The alias "${alias.slice(0, 40)}…" is longer than ${IDENTIFIER_MAX_LENGTH} characters, so this record was not written.`);
    return alias;
  }

  /**
   * One identifier must mean ONE record in a connection: a reference to it is resolved through the external ids AND the aliases of the connection's records (ParentResolutionService), so a value that two records
   * hold — as an alias each, or as one's alias and the other's external id — would make every reference to it ambiguous. The record that would bring the second meaning is refused in words, before anything is
   * written (the unique key on the alias is the last guard, for a race). Order-independent: a NEW record is also checked for an external id that another record already carries as its alias.
   */
  private async assertIdentityFree(source: IntegrationSource, entityType: MappedEntityType, record: NormalizedExternalRecord, alias: string | null, isNew: boolean): Promise<void> {
    const find = (key: 'externalId' | 'externalAlias', value: string) => this.mappings.findOne({ where: { source: { id: source.id }, entityType, [key]: value } });
    if (alias !== null) {
      const sameAlias = await find('externalAlias', alias);
      if (sameAlias && sameAlias.externalId !== record.externalId) {
        throw new RecordValidationError(`The ${entityType} "${record.externalId}" carries the alias "${alias}", which the ${entityType} "${sameAlias.externalId}" of this connection already carries. An alias identifies one record, so this one was not written.`);
      }
      const sameId = await find('externalId', alias);
      if (sameId && sameId.externalId !== record.externalId) {
        throw new RecordValidationError(`The ${entityType} "${record.externalId}" carries the alias "${alias}", which is the id of the ${entityType} "${sameId.externalId}" of this connection. A reference to "${alias}" would mean two records, so this one was not written.`);
      }
    }
    if (isNew) {
      const holder = await find('externalAlias', record.externalId);
      if (holder) {
        throw new RecordValidationError(`The ${entityType} "${record.externalId}" has an id that the ${entityType} "${holder.externalId}" of this connection carries as its alias. A reference to "${record.externalId}" would mean two records, so this one was not written.`);
      }
    }
  }

  /** Applies the fields this source owns to a CCB record: only those whose value differs, and none that another enabled source also owns with a different value (those become conflicts). */
  private async applyOwnedFields(
    source: IntegrationSource,
    entityType: MappedEntityType,
    entityId: number,
    fields: Record<string, unknown>,
    actor: Actor,
    extra: Record<string, unknown> = {},
  ): Promise<{ conflicts: NonNullable<SyncRecordResult['conflictDetails']>; wrote: boolean; changedFields: string[] }> {
    const current = await this.hierarchyServiceFor(entityType).findOneEntity(entityId);
    const updateDto: Record<string, unknown> = { ...extra };
    const conflicts: NonNullable<SyncRecordResult['conflictDetails']> = [];
    for (const [field, value] of Object.entries(fields)) {
      const currentValue = (current as Record<string, unknown>)[field];
      if (this.valuesEqual(currentValue, value)) continue;
      const contender = await this.findConflictingSource(entityType, entityId, field, source.id);
      if (contender) {
        conflicts.push({ field, ccbValue: currentValue, externalValue: value, conflictingSourceId: contender.id });
      } else {
        updateDto[field] = value;
      }
    }
    let wrote = false;
    let changedFields: string[] = [];
    if (Object.keys(updateDto).length > 0) {
      const written = await this.hierarchyServiceFor(entityType).update(entityId, updateDto, undefined, actor);
      // a meter handler answers `changed: false` when CCB already holds what the source sent (a list label that maps to the stored code): that is a skip, not an update
      wrote = written?.changed !== false;
      changedFields = wrote ? (written?.changedFields ?? Object.keys(updateDto)) : [];
    }
    return { conflicts, wrote, changedFields };
  }

  /** The id of the record's CURRENT parent in CCB (a property's community, a unit's property), straight from the table — whatever the mapping once said. */
  private async currentParentId(entityType: MappedEntityType, entityId: number): Promise<number | null> {
    const table = entityType === MappedEntityType.PROPERTY ? ['properties', 'community_id'] : entityType === MappedEntityType.UNIT ? ['units', 'property_id'] : null;
    if (!table) return null;
    const [row] = await this.dataSource.query(`SELECT \`${table[1]}\` AS parent_id FROM \`${table[0]}\` WHERE id = ?`, [entityId]);
    return row?.parent_id != null ? Number(row.parent_id) : null;
  }

  private async updateExisting(
    source: IntegrationSource,
    entityType: MappedEntityType,
    record: NormalizedExternalRecord,
    mapping: EntitySourceMapping,
    fields: Record<string, unknown>,
    payloadHash: string,
    context: Record<string, unknown> | null,
    execution: SyncExecution,
    actor: Actor,
    alias: string | null = null,
    notes: string[] = [],
  ): Promise<void> {
    const masterData = MASTER_DATA_TYPES.includes(entityType);

    // The record's PARENT at the source may have changed (a property moved to another community, a unit to another property): CCB follows — except a unit that is in use, which is held for a person.
    // The parent is found by the same rule as for a new record (ParentResolutionService: this source's own mapping).
    const parentType = PARENT_ENTITY_TYPE[entityType];
    const parentField = PARENT_FIELD_NAME[entityType];
    const extra: Record<string, unknown> = {};
    let heldReason: string | null = null;
    let moved: { from: number | null; to: number } | null = null;
    if (masterData && parentType && parentField && record.parentExternalId) {
      const resolvedParent = await this.resolveParentFields(source, entityType, record.parentExternalId);
      const parentMapping = { entityId: Number(resolvedParent[parentField]) };
      const from = await this.currentParentId(entityType, mapping.entityId);
      if (from !== parentMapping.entityId) {
        const verdict = await this.lifecycle.checkReparent(entityType, mapping.entityId, parentMapping.entityId);
        if (verdict.allowed) {
          extra[parentField] = parentMapping.entityId;
          moved = { from, to: parentMapping.entityId };
        } else if (verdict.hold) {
          heldReason = `${PARENT_FLAG_PREFIX}${verdict.reason}`;
        } else {
          throw new NaturalKeyConflictError(verdict.reason);
        }
      }
    }

    // A meter's list values are written as CCB list codes (through the source's value mappings); a word with no mapping fails the record, retryably, before anything is written.
    const isMeter = METER_ENTITY_TYPES.includes(entityType);
    const storable = isMeter ? await this.resolveMeterLists(source, entityType, fields, { externalId: record.externalId, executionId: execution.id }) : fields;
    const { conflicts, wrote: wroteFields, changedFields } = await this.applyOwnedFields(source, entityType, mapping.entityId, storable, actor, extra);
    const wrote = wroteFields || moved !== null;
    if (moved) await this.lifecycle.recordReparent(source, entityType, mapping.entityId, moved.from, moved.to, record.parentExternalId ?? '', actor);

    // The mapping only ever moves FORWARD in the source's time (a late or replayed record never drags it back), and says what the source last reported.
    const incoming = record.externalUpdatedAt;
    if (incoming && (!mapping.externalUpdatedAt || incoming.getTime() >= mapping.externalUpdatedAt.getTime())) mapping.externalUpdatedAt = incoming;
    mapping.lastSyncedAt = new Date();
    mapping.lastSeenAt = new Date();
    // A held parent change keeps the hash unset so the next run looks again (the person may have moved the unit, or the source may have moved it back).
    mapping.syncHash = heldReason ? null : payloadHash;
    if (context) mapping.externalContext = context;
    // the record as the source sent it this time, whole (every attribute, under its own names; its id, change time and parent id with them)
    mapping.sourceRecord = this.sourceRecordOf(record);
    // the alias the source reports now (a record that reports none keeps the one it has)
    const aliasGained = alias !== null && mapping.externalAlias !== alias;
    if (alias !== null) mapping.externalAlias = alias;
    if (isMeter) mapping.externalValues = mergeListValues(mapping.externalValues, fields);
    if (masterData) {
      mapping.externalParentId = record.parentExternalId ?? mapping.externalParentId;
      if (heldReason) mapping.reviewReason = heldReason.slice(0, 255);
      else if (mapping.reviewReason?.startsWith(PARENT_FLAG_PREFIX)) mapping.reviewReason = null;
    }
    await this.mappings.save(mapping);

    // A record that had vanished and is back (with changes) is brought back too.
    const back = masterData ? await this.lifecycle.reactivate(source, entityType, mapping, actor) : null;
    if (back) await this.applyOutcome(execution, entityType, record.externalId, back);

    if (heldReason) {
      await this.lifecycle.flagForReview(source, entityType, mapping, heldReason, actor);
      await this.saveResult(execution, entityType, record.externalId, mapping.entityId, SyncRecordAction.REVIEW, { errorMessage: this.truncate(heldReason) });
      if (wrote) execution.recordsUpdated++;
      else execution.recordsSkipped++;
    } else if (conflicts.length > 0) {
      await this.saveResult(execution, entityType, record.externalId, mapping.entityId, SyncRecordAction.CONFLICT, {
        conflictDetails: conflicts, conflictResolution: ConflictResolution.PENDING,
      });
      if (wrote) execution.recordsUpdated++;
    } else if (wrote) {
      // what a source-owned update wrote is stated, so it is never a surprise: the fields of a meter are named in the history
      const note = [moved ? 'Moved to the parent the source names.' : METER_ENTITY_TYPES.includes(entityType) && changedFields.length > 0 ? `Updated the fields the source owns: ${changedFields.join(', ')}.` : null, ...notes].filter((part): part is string => !!part).join(' ');
      await this.saveResult(execution, entityType, record.externalId, mapping.entityId, SyncRecordAction.UPDATED, note ? { errorMessage: this.truncate(note) } : {});
      execution.recordsUpdated++;
    } else if (aliasGained && !back) {
      // nothing of the CCB record changed; what changed is that the source's own id for it is now known (a reference by that id resolves from now on)
      await this.saveResult(execution, entityType, record.externalId, mapping.entityId, SyncRecordAction.UPDATED, { errorMessage: this.truncate(`Recorded the source's own id for this record (alias "${alias}").`) });
      execution.recordsUpdated++;
    } else if (!back) {
      await this.saveResult(execution, entityType, record.externalId, mapping.entityId, SyncRecordAction.SKIPPED);
      execution.recordsSkipped++;
    }
  }

  /**
   * A meter's list values (type, size, communication type, unit of measure) as CCB list codes, through THIS source's value mappings (see ExternalValueMappingService for the rule). A word that cannot be resolved fails
   * the record with a sentence naming it — never guessed, never added to a list. `track` is given by a real run: the unresolved words are then also filed in the administrator's list of unmapped values (a preview
   * writes nothing, so it passes none).
   */
  private async resolveMeterLists(
    source: IntegrationSource,
    entityType: MappedEntityType,
    fields: Record<string, unknown>,
    track?: { externalId: string; executionId: number },
  ): Promise<Record<string, unknown>> {
    const { fields: resolved, problems } = await this.valueMappings.resolve(source.id, entityType, fields);
    if (problems.length === 0) return resolved;
    if (track) {
      await this.valueMappings
        .recordIssues(source.id, entityType, problems, track.externalId, track.executionId)
        .catch((error: unknown) => this.logger.warn(`Could not list the unmapped value(s) of ${entityType}/${track.externalId}: ${error instanceof Error ? error.message : String(error)}`));
    }
    throw new ExternalValueMappingError(problems);
  }

  private meterHandlerFor(entityType: MappedEntityType): MasterMeterSyncHandler | SubMeterSyncHandler {
    return entityType === MappedEntityType.MASTER_METER ? this.masterMeterSync : this.subMeterSync;
  }

  /** The record as the source sent it — the whole entry (its own id, change time and parent id included) when the attributes are nested, the fields themselves when the record is flat — without anything CCB added (see NormalizedExternalRecord.sourceRecord). */
  private sourceRecordOf(record: NormalizedExternalRecord): Record<string, unknown> {
    return record.sourceRecord ?? record.fields;
  }

  /** Keeps the record the source sent on its mapping, when it differs from the one kept (the source changed an attribute CCB has no column for, or the mapping predates the source record). Bookkeeping: the CCB record is untouched. */
  private async keepSourceRecord(mapping: EntitySourceMapping, record: NormalizedExternalRecord): Promise<void> {
    const received = this.sourceRecordOf(record);
    if (JSON.stringify(canonicalJson(mapping.sourceRecord ?? null)) === JSON.stringify(canonicalJson(received))) return;
    mapping.sourceRecord = received;
    await this.mappings.save(mapping);
  }

  /** The reported-not-applied fields of a record (see CONTEXT_FIELDS_BY_ENTITY), or null when the entity type has none or the source reported none. */
  private pickContext(mapped: Record<string, unknown>, keys?: readonly string[]): Record<string, unknown> | null {
    if (!keys || keys.length === 0) return null;
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      const value = mapped[key];
      if (value !== undefined && value !== null && value !== '') out[key] = value;
    }
    return Object.keys(out).length > 0 ? out : null;
  }

  /** The pseudo-candidate that explains a dangling link: the CCB meter the record was linked to, which is gone. It is not a duplicate (it cannot be linked to or block anything). */
  private deletedLinkCandidate(entityType: MappedEntityType, entityId: number): DuplicateCandidate {
    return {
      kind: entityType === MappedEntityType.MASTER_METER ? MeterKind.MASTER : MeterKind.SUB,
      id: entityId,
      code: null,
      serialNumber: null,
      status: 'deleted',
      origin: MeterOrigin.EXTERNAL,
      propertyName: null,
      evidence: ['linked_meter_deleted'],
      blocksCreate: false,
    };
  }

  /**
   * A meter's external id is its identity, so one that appears more than once in a single response is settled BEFORE anything is written: the very same record twice is applied once (the rest are
   * skipped); the same id with DIFFERENT data is ambiguous, so none of its occurrences is applied and each is reported as a failed record that retrying cannot fix. Returns the records to process.
   */
  private async settleDuplicateIds(source: IntegrationSource, entityType: MappedEntityType, records: NormalizedExternalRecord[], execution: SyncExecution): Promise<NormalizedExternalRecord[]> {
    const groups = new Map<string, NormalizedExternalRecord[]>();
    for (const record of records) {
      const group = groups.get(record.externalId);
      if (group) group.push(record);
      else groups.set(record.externalId, [record]);
    }
    if (groups.size === records.length) return records;

    const signature = (record: NormalizedExternalRecord): string => this.hashPayload({ fields: canonicalJson(record.fields), parent: record.parentExternalId ?? null });
    const keep = new Set<NormalizedExternalRecord>();
    for (const group of groups.values()) {
      if (group.length === 1) {
        keep.add(group[0]);
        continue;
      }
      const first = signature(group[0]);
      if (group.every((record) => signature(record) === first)) {
        keep.add(group[0]);
        for (const extra of group.slice(1)) {
          await this.saveResult(execution, entityType, extra.externalId, null, SyncRecordAction.SKIPPED, { errorMessage: 'The same record was sent twice in this response; it was applied once.' });
          execution.recordsSkipped++;
        }
        continue;
      }
      const where = group.every((record) => record.sourceRow) ? `in this file (${group.map((record) => record.sourceRow).slice(0, 6).join(', ')}${group.length > 6 ? ', …' : ''})` : 'in this response';
      const message = this.truncate(`External id "${group[0].externalId}" appears ${group.length} times ${where} with different data, so none of them was applied. Each record must be sent once.`);
      for (const record of group) {
        await this.saveResult(execution, entityType, record.externalId, null, SyncRecordAction.FAILED, { errorMessage: message, retryable: false });
        execution.recordsFailed++;
      }
      await this.failedRecords
        .recordFailure({ sourceId: source.id, entityType, externalId: group[0].externalId, externalUpdatedAt: null, message, retryable: false, executionId: execution.id })
        .catch((queueError: unknown) => this.logger.warn(`Could not queue the failed record ${entityType}/${group[0].externalId}: ${queueError instanceof Error ? queueError.message : String(queueError)}`));
    }
    return records.filter((record) => keep.has(record));
  }

  /**
   * The gate every external meter passes before it is created (it has no mapping yet): the duplicate probe over BOTH meter tables. Returns true when the record was dealt with and must NOT be created:
   *   - an administrator already rejected it  -> recorded as skipped, nothing else;
   *   - it looks like a meter CCB already holds (same serial number, DTU id, M-Bus address, or a property that already has a master meter) -> held in the review queue, recorded as `review`.
   * The matched CCB meter is never changed, claimed or linked here. No match -> false, and the caller creates the meter in stock.
   */
  private async holdMeterForReview(
    source: IntegrationSource,
    entityType: MappedEntityType,
    record: NormalizedExternalRecord,
    fields: Record<string, unknown>,
    context: Record<string, unknown> | null,
    parentFields: Record<string, unknown>,
    payloadHash: string,
    execution: SyncExecution,
    /** The id of the CCB meter this external record was linked to and that no longer exists (a stale link): listed first among the candidates when the probe finds look-alikes (with none, the meter is created again). */
    linkedGone: number | null = null,
  ): Promise<boolean> {
    const prior = await this.meterReviews.findForRecord(source.id, entityType, record.externalId);
    if (prior?.status === MeterSyncReviewStatus.REJECTED) {
      await this.saveResult(execution, entityType, record.externalId, null, SyncRecordAction.SKIPPED, { errorMessage: 'An administrator rejected this external meter; it is skipped.' });
      execution.recordsSkipped++;
      return true;
    }
    const parentValue = Number(parentFields.masterMeterId);
    const parentEntityId = Number.isInteger(parentValue) ? parentValue : null;
    const found = await this.meterHandlerFor(entityType).findDuplicateCandidates(fields, parentEntityId);
    const candidates = found.length > 0 && linkedGone !== null ? [this.deletedLinkCandidate(entityType, linkedGone), ...found] : found;
    if (candidates.length === 0) return false;

    const review = await this.meterReviews.hold({
      source, entityType, externalId: record.externalId, externalUpdatedAt: record.externalUpdatedAt ?? null,
      payload: fields, context, payloadHash, parentEntityId, candidates, executionId: execution.id,
    });
    await this.saveResult(execution, entityType, record.externalId, null, SyncRecordAction.REVIEW, { errorMessage: this.truncate(describeCandidates(candidates)), reviewId: review.id });
    // held, not processed: it counts with the skipped records (the run did not fail), and the review queue holds the detail
    execution.recordsSkipped++;
    return true;
  }

  /**
   * Resolves the parent reference a record carries to the real CCB foreign-key field(s) this entity type's `create()` needs — through ParentResolutionService, the ONE place that finds a parent: the running
   * source's OWN mappings (by external id or alias, never by a CCB id, never another source's). Every caller — create, update, hold, preview — goes through here, so a preview and a real run decide
   * identically. A Property's parent is its Community, a Unit's its Property, a sub meter's its master meter; a Community and a master meter have none.
   *
   * A record that names no parent at all is a data problem no retry fixes (`MissingRequiredFieldError`). Every other failure is `UnresolvedParentError` — RETRYABLE, because it ends when the parent is synced (or its
   * ids are made to agree): the failed-record queue holds the record with the reason and a later run, or "Retry", offers it again.
   */
  private async resolveParentFields(source: IntegrationSource, entityType: MappedEntityType, parentExternalId: string | undefined): Promise<Record<string, unknown>> {
    const resolution = await this.parents.resolve(source, entityType, parentExternalId);
    if (resolution.ok) return resolution.fields;
    if (resolution.kind === 'missing_reference') {
      // The record itself never declared a parent at all -- a genuine data problem, not sequencing; no amount of re-syncing fixes this without the external record changing.
      throw new MissingRequiredFieldError(resolution.message, resolution.kind);
    }
    throw new UnresolvedParentError(resolution.message, resolution);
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
   *  explicit "own nothing" configuration back to "owns everything".
   *
   *  The three states an ownership choice has are kept exactly: NOT SET (no entry: every ownable field), NONE SELECTED (an entry that is `[]`: nothing — not even the entity's code) and SELECTED FIELDS (an entry that
   *  names fields: exactly those, and only the ones that are ownable). Nothing is added to a choice: the entity's own code (`communityCode` … `subMeterCode`) is an ordinary field of the list. A name a list saved
   *  before the change may still carry (`code`, `businessCode`) is read as what it stands for today (currentFieldList), so an old choice keeps its meaning. */
  private allowedFieldsFor(source: Pick<IntegrationSource, 'ownershipRules'>, entityType: MappedEntityType): Set<string> {
    const ownable = OWNABLE_FIELDS_BY_ENTITY[entityType] ?? [];
    const rules = source.ownershipRules as Record<string, string[]> | null;
    const hasExplicitEntry = rules != null && Object.prototype.hasOwnProperty.call(rules, entityType);
    const chosen = hasExplicitEntry ? currentFieldList(entityType, rules![entityType] ?? []) : ownable;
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
    // JSON-valued fields (a meter's technical details): equal when they hold the same named values, in any key order
    if (typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
      return this.hashPayload(a as Record<string, unknown>) === this.hashPayload(b as Record<string, unknown>);
    }
    // A list (a unit's amenities): equal when it holds the same words in the same order
    if (Array.isArray(a) && Array.isArray(b)) {
      return a.length === b.length && a.every((item, index) => String(item) === String(b[index]));
    }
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

  /** `row 14` → `Row 14`: how a row of an uploaded file is named in a message. */
  private rowLabel(row: string): string {
    return row.charAt(0).toUpperCase() + row.slice(1);
  }

  private async saveResult(
    execution: SyncExecution,
    entityType: MappedEntityType,
    externalId: string,
    ccbEntityId: number | null,
    action: SyncRecordAction,
    extra: Partial<Pick<SyncRecordResult, 'errorMessage' | 'retryable' | 'conflictDetails' | 'conflictResolution' | 'reviewId'>> = {},
  ): Promise<void> {
    await this.recordResults.save(this.recordResults.create({
      execution, entityType, externalId, ccbEntityId, action, ...extra,
    }));
  }
}
