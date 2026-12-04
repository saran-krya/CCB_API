import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import type { ConnectorSettings } from '../provider-profile/connector-settings';
import type { ProviderProfile } from '../provider-profile/provider-profile.types';

/**
 * Phase 2 ("Integration Synchronization Engine" — see docs/SOURCE_REGISTRY_FOUNDATION.md). The contract every
 * external system's own API quirks (auth, pagination, incremental-fetch mechanism) are normalized BEHIND —
 * `SyncOrchestratorService` never sees a provider-specific shape, only `NormalizedExternalRecord`s already
 * mapped to CCB field names via the source's own `fieldMapping`.
 *
 * Two real implementations exist: `GenericRestAdapter` (a genuine HTTP client — the ONE REST engine, driven by the provider profile a source is bound to, docs/PROVIDER_PROFILES.md — behind Generic REST
 * API, the Custom PMS / Custom EPMS / Other ERP / Other CRM templates, and the plain manual form's own
 * sourceType) and `MockAdapter` (in-memory, deterministic — the "controlled mock adapter" this phase's own
 * spec explicitly sanctions for exercising the framework with no real external system). There is
 * DELIBERATELY no SalesforceAdapter/SapAdapter/OracleAdapter — no real API specification or credentials for
 * any of those three exists in this codebase, and inventing one would be exactly the fabrication the spec
 * forbids ("Do not invent provider APIs or fake external data").
 */

export interface NormalizedExternalRecord {
  /** The external system's own stable identifier for this record — matched against
   *  `EntitySourceMapping.externalId`, never CCB's own numeric id. */
  externalId: string;
  /** The external system's own last-modified timestamp, when it reports one (feeds
   *  `EntitySourceMapping.externalUpdatedAt`). */
  externalUpdatedAt?: Date;
  /** The external system's OWN field names, unmapped — e.g. `{ property_name: 'Acme Tower', addr: '...' }`.
   *  Translating these to CCB field names via the source's `fieldMapping` is the orchestrator's job (one
   *  place, applied identically regardless of which adapter produced the record), not this adapter's. */
  fields: Record<string, unknown>;
  /** The record EXACTLY as the source sent it, when `fields` is not that: the WHOLE entry — the source's own id, change time (to the precision it sent) and parent id beside its nested `fields` — when the attributes sit under
   *  `fieldsPath`, and the entry without CCB's additions when the engine adds a camelCase twin of every snake_case name to `fields`. `undefined`: `fields` is the record. Kept as the mapping's source record. */
  sourceRecord?: Record<string, unknown>;
  /** For Property / Unit / Sub meter: the external id of this record's PARENT in the SAME source's hierarchy (a Property's community, a Unit's property, a Sub meter's master meter). `undefined` for
   *  a Community and a Master meter, which have none. The orchestrator resolves this to a real CCB id through that source's own `EntitySourceMapping` rows before writing — see ParentResolutionService. */
  parentExternalId?: string;
  /** The record's SECOND identifier at the source (`ResponseSelectors.aliasIdPath`: the system's own primary key, say), when the connection reads one and the record carries it. Kept beside the external id,
   *  never in its place, so a reference that names the record by it resolves to it. `undefined`: none. */
  aliasExternalId?: string;
  /** For a record read from an uploaded file: where it was in the file (`row 14`), so a failure can say so. `undefined` for a record read from an API. */
  sourceRow?: string;
  /** What the record says about its own standing at the source, when the connection is set up to read it (a status column, a deleted-at column). `undefined`: the source says nothing, which is NOT "active". */
  sourceState?: ExternalRecordState;
}

/** A record's standing at the source: `deleted` (a soft-delete marker is set) or `inactive` (its status column holds a value that means it is no longer in use). */
export interface ExternalRecordState {
  deleted: boolean;
  inactive: boolean;
  /** In words, for the history: "status = archived", "deleted at 2026-11-20T…". Never a value that could be a secret — these are status words and timestamps. */
  reason?: string;
}

/** A record of a page that could not be read, reported instead of being dropped (see `ProfileEntityDefinition.recordErrors`). */
export interface InvalidExternalRecord {
  /** The external id when the record had one, else `null`. */
  externalId: string | null;
  /** For a row of an uploaded file: where it was in the file (`row 14`). */
  row?: string;
  message: string;
}

export interface FetchPageParams {
  /** The source's DECRYPTED `authConfig` — the orchestrator decrypts it once per run and passes the plain
   *  object; an adapter never touches `authConfigEncrypted` or the encryption utility itself. Its shape is
   *  adapter-specific (`GenericRestAdapter` expects `{ baseUrl, authType, ... }`, the same shape
   *  `TestConnectionDto` uses; `MockAdapter` expects `{ mockRecordCount?, mockFailureRate? }`). */
  authConfig: Record<string, unknown>;
  entityType: MappedEntityType;
  /** Page size the orchestrator wants — an adapter may return fewer (e.g. the external system's own last
   *  page) but must never return silently more than it was asked for. */
  pageSize: number;
  /** Opaque, adapter-defined — whatever `fetchPage` last returned as `nextCursor`. `null`/`undefined` for the
   *  first page of a run. */
  cursor?: string | null;
  /** Only meaningful for an incremental sync (`supportsIncremental`): fetch only records changed at or after
   *  this instant. `undefined` for a full sync. */
  updatedSince?: Date | null;
  /** The provider profile the source is bound to: its entity definition decides the request that is sent and how the answer is read and paged. Absent: the original CCB Generic REST contract (what
   *  every source registered before provider profiles existed was built against). */
  profile?: ProviderProfile;
  /** What this source says about the shape of the system it reads (tables, columns, timeout …), laid over the profile's definition. */
  settings?: ConnectorSettings | null;
}

export interface FetchPageResult {
  records: NormalizedExternalRecord[];
  /** Pass this back as `cursor` to fetch the next page. `null` once `hasMore` is false. */
  nextCursor: string | null;
  hasMore: boolean;
  /** Records of this page that could not be read. Present only for a connection that collects record errors; each is recorded as a failed record by the engine. */
  invalid?: InvalidExternalRecord[];
  /** How many rows the provider says the whole list holds (a range header such as `Content-Range: 0-99/1234`), when it says. Informational. */
  totalCount?: number;
}

export interface ProviderAdapter {
  /** Whether this adapter can fetch only-changed-since-X records at all (an `updatedSince`/cursor/change-
   *  token mechanism). When false, every sync against this adapter is effectively a full re-fetch even if
   *  the caller asked for `syncType: 'incremental'` — the orchestrator honestly records this rather than
   *  pretending an incremental fetch happened. */
  readonly supportsIncremental: boolean;
  /** Whether a webhook delivery can be normalized by this SAME adapter's `normalizeWebhookPayload` (below).
   *  `GenericRestAdapter` and `MockAdapter` both support this; neither vendor-specific provider would, if one
   *  existed. */
  readonly supportsWebhook: boolean;

  /** Whether `entityType` can be fetched incrementally under `profile` (the provider has an `updatedSince` for it). Absent: `supportsIncremental` answers for every entity. */
  incrementalFor?(entityType: MappedEntityType, profile?: ProviderProfile, settings?: ConnectorSettings | null): boolean;

  fetchPage(params: FetchPageParams): Promise<FetchPageResult>;

  /** Normalizes ONE webhook delivery's already-parsed JSON body into the same NormalizedExternalRecord shape
   *  `fetchPage` produces, so the orchestrator's single `processRecord` path handles both. Only called when
   *  `supportsWebhook` is true. Throws (caught by the webhook controller) on a payload it cannot make sense
   *  of — it must never guess. */
  normalizeWebhookPayload(entityType: MappedEntityType, payload: Record<string, unknown>, profile?: ProviderProfile, settings?: ConnectorSettings | null): NormalizedExternalRecord;
}
