import { MappedEntityType } from '../entities/entity-source-mapping.entity';

/**
 * Phase 2 ("Integration Synchronization Engine" — see docs/SOURCE_REGISTRY_FOUNDATION.md). The contract every
 * external system's own API quirks (auth, pagination, incremental-fetch mechanism) are normalized BEHIND —
 * `SyncOrchestratorService` never sees a provider-specific shape, only `NormalizedExternalRecord`s already
 * mapped to CCB field names via the source's own `fieldMapping`.
 *
 * Two real implementations exist: `GenericRestAdapter` (a genuine HTTP client, for the "Configuration
 * Required" tier — Custom PMS/EPMS, Other ERP/CRM, Generic REST API, and the plain manual form's own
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
  /** For Development/Phase/Property/Unit: the external id of this record's PARENT in the hierarchy (e.g. a
   *  Property's owning Community). `undefined` for Community, which has no parent. The orchestrator resolves
   *  this to a real CCB id via `EntitySourceMapping` before writing — see its own doc comment on parent
   *  validation. */
  parentExternalId?: string;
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
}

export interface FetchPageResult {
  records: NormalizedExternalRecord[];
  /** Pass this back as `cursor` to fetch the next page. `null` once `hasMore` is false. */
  nextCursor: string | null;
  hasMore: boolean;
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

  fetchPage(params: FetchPageParams): Promise<FetchPageResult>;

  /** Normalizes ONE webhook delivery's already-parsed JSON body into the same NormalizedExternalRecord shape
   *  `fetchPage` produces, so the orchestrator's single `processRecord` path handles both. Only called when
   *  `supportsWebhook` is true. Throws (caught by the webhook controller) on a payload it cannot make sense
   *  of — it must never guess. */
  normalizeWebhookPayload(entityType: MappedEntityType, payload: Record<string, unknown>): NormalizedExternalRecord;
}
