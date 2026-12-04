import type { RequestPreview } from '../adapters/profile-request';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import type { ApiStyle } from '../provider-profile/connector-settings';

/**
 * SYNC CONTRACT VALIDATION — kept apart from the connection test on purpose.
 *
 *   Connection test          can CCB reach the endpoint you named, and is the authentication accepted? (connection-test/)
 *   Sync contract validation does the endpoint a SYNC would actually call answer in the structure the sync reads?  (this folder)
 *
 * A passing connection test says nothing about the second question — a health endpoint can be fine while the entity endpoint answers with something else — so neither result implies the other and the
 * screens show them separately. Validation fetches ONE page per entity type through the very code path a synchronization uses (the same profile-driven request, the same SSRF guard, the same parser),
 * writes nothing anywhere, and reports STRUCTURE only: counts and field NAMES, never a field value or any other part of the provider's answer.
 */

export const SYNC_CONTRACT_CODE = {
  /** The page has the structure the sync reads, and at least one record to prove it. */
  VALID: 'VALID',
  /** The page has the structure the sync reads but holds no record, so the record structure itself could not be checked. Not a failure. */
  EMPTY_PAGE: 'EMPTY_PAGE',
  /** The answer is JSON, but not in the shape the profile says (no list of records where it should be, a record without an id, fields that are not an object …). */
  INVALID_STRUCTURE: 'INVALID_STRUCTURE',
  /** The answer is not JSON (a web page, plain text, an empty body …). */
  INVALID_JSON: 'INVALID_JSON',
  /** The provider answered with a status that is not a success (a redirect is never followed). */
  UNEXPECTED_STATUS: 'UNEXPECTED_STATUS',
  AUTHENTICATION_FAILED: 'AUTHENTICATION_FAILED',
  ENDPOINT_NOT_FOUND: 'ENDPOINT_NOT_FOUND',
  HOST_UNREACHABLE: 'HOST_UNREACHABLE',
  CONNECTION_FAILED: 'CONNECTION_FAILED',
  TIMEOUT: 'TIMEOUT',
  TLS_ERROR: 'TLS_ERROR',
  /** The address is one this server never connects to (the SSRF guard refused it before anything was sent). */
  BLOCKED: 'BLOCKED',
  /** Nothing could be asked: the Base URL or the credentials are incomplete or invalid, the provider is planned, an entity is not one the profile supplies … */
  CONFIGURATION_ERROR: 'CONFIGURATION_ERROR',
} as const;
export type SyncContractCode = (typeof SYNC_CONTRACT_CODE)[keyof typeof SYNC_CONTRACT_CODE];

/** One thing looked at in one answer. An `error` check that fails makes the entity invalid; a `warning` is reported and does not. */
export interface ContractCheck {
  id: string;
  severity: 'error' | 'warning';
  ok: boolean;
  /** One safe sentence. Never a value from the provider's answer. */
  message: string;
}

export interface EntityContractResult {
  entityType: MappedEntityType;
  /** No `error` check failed and the provider answered: the sync can read this entity's endpoint. (An empty page is valid, with a warning.) */
  valid: boolean;
  code: SyncContractCode;
  message: string;
  statusCode?: number;
  /** The request in words — method and path only ("GET /communities"); never the host and never a query string. */
  testedRequest: string;
  /** How many records the page held (absent when nothing was read). */
  recordCount?: number;
  checks: ContractCheck[];
  /** The field NAMES of the first record (at most 50, each at most 100 characters) — to write the field mapping from. Never values. */
  sampleFieldNames: string[];
  /** The provider says there is another page. */
  hasMore?: boolean;
  latencyMs: number;
  /**
   * Set when the request of the source's API style did not fit this address but the OTHER style's request — asked once, through the very same code path — answered in the structure a sync reads: the API
   * style the address speaks. Only ever `ccb_contract` (a table-based source whose address is one endpoint that takes the entity type as a parameter). Nothing is changed or stored by saying so.
   */
  suggestedApiStyle?: ApiStyle;
}

export interface SyncContractResult {
  /** Every checked entity type is valid. */
  valid: boolean;
  /** VALID, or INVALID when any entity failed, or CONFIGURATION_ERROR when nothing could be asked at all. */
  code: 'VALID' | 'INVALID' | 'CONFIGURATION_ERROR';
  message: string;
  profile: { key: string; version: number; name: string };
  entities: EntityContractResult[];
}

/**
 * What `SyncContractService.preview` is given: the same SUBJECT a validation is about — the provider, the entity types and how the system answers — and no connection, because nothing is sent. The settings
 * are checked like any other input; absent: the profile's own request.
 */
export interface SyncRequestPreviewRequest {
  providerKey?: string | null;
  profileVersion?: number | null;
  /** Defaults to every entity type the provider and its API style supply. */
  entityTypes?: MappedEntityType[];
  connectorSettings?: unknown;
  /** The API definitions as they would be saved (`[{ entityType, definition }]`, api-definition/): the requests listed are the ones a sync would send under them. Absent or empty: the provider profile's own (or the API style's). */
  definitions?: unknown;
}

/**
 * The requests a synchronization would send, in words, generated from the definitions the engine executes — what the screen lists before a validation is run. `requests` are in the order a run processes the
 * entity types; `unavailable` names an entity type that cannot be requested under this provider and API style, and why; `problem` says why nothing could be listed at all (null otherwise).
 */
export interface SyncRequestPreviewResult {
  profile: { key: string; version: number; name: string } | null;
  requests: RequestPreview[];
  unavailable: Array<{ entityType: string; message: string }>;
  problem: string | null;
}

/** What `SyncContractService.validate` is given. The connection is the one entered (or stored): the Base URL and the credentials of the chosen method. */
export interface SyncContractRequest {
  providerKey?: string | null;
  profileVersion?: number | null;
  /** `baseUrl`, `authType`, `apiKey`, `apiKeyHeader`, `bearerToken`, `basicUsername`, `basicPassword` — the same shape the sync reads (`authConfig`). Never logged, never returned. */
  connection: Record<string, unknown>;
  /** Defaults to every entity type of the profile. */
  entityTypes?: MappedEntityType[];
  /** As a source stores it (flat or entity-scoped) — used to say whether the required CCB fields can be produced from a sampled record. */
  fieldMapping?: unknown;
  /** The source's connector settings (how its system answers — the API style — and the table / column names, page size, timeout). Checked like any other input; absent: the profile's own request. */
  connectorSettings?: unknown;
  /** The API definitions the source saves for itself, or is about to (`[{ entityType, definition }]`, api-definition/): when given they ARE the requests that are checked, parsed and validated like any save. Absent or empty: the provider profile's own (or the API style's). */
  definitions?: unknown;
}
