import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsEnum, IsIn, IsInt, IsObject, IsOptional, IsBoolean, IsString, Matches, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { CONNECTION_TEST_AUTHENTICATION, CONNECTION_TEST_CODE, ConnectionTestAuthentication, ConnectionTestCode } from '../connection-test/connection-test.constants';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { INGESTION_METHOD, INGESTION_METHODS, IngestionMethod, IntegrationSourceType } from '../entities/integration-source.entity';
import { SYNC_DIRECTION, SyncDirection } from '../integration.constants';
import { ACCEPTED_API_STYLE_IDS, API_STYLE_KEYS, ApiStyle } from '../provider-profile/api-styles';
import { PROVIDER_KEY_MAX_LENGTH, PROVIDER_KEY_PATTERN } from '../provider-profile/provider-profile.constants';
import type { SourceProfileSummary } from '../provider-profile/provider-profile.types';
import type { SyncContractResult } from '../sync-contract/sync-contract.types';
import { IsSyncFrequency } from './is-sync-frequency.decorator';

export class CreateIntegrationSourceDto {
  @ApiProperty({ example: 'Acme PMS' })
  @IsString()
  @MaxLength(120)
  name!: string;

  @ApiProperty({ example: 'ACME_PMS' })
  @IsString()
  @MaxLength(50)
  code!: string;

  @ApiProperty({ enum: IntegrationSourceType })
  @IsEnum(IntegrationSourceType)
  sourceType!: IntegrationSourceType;

  /** The provider profile this source is registered against (GET /integration/provider-profiles lists them) — see docs/PROVIDER_PROFILES.md. Omit for a source registered through the plain manual form
   *  (it runs on the default profile). Checked against the Provider Profile Registry by the service: an unknown or planned provider is refused. */
  @ApiPropertyOptional({ example: 'custom_pms', description: 'A provider profile key. Omit for the default (Generic REST API).' })
  @IsString()
  @MaxLength(PROVIDER_KEY_MAX_LENGTH)
  @Matches(PROVIDER_KEY_PATTERN, { message: 'providerKey must be lower-case words joined by underscores' })
  @IsOptional()
  providerKey?: string | null;

  /** How this source's records reach CCB: `api` (read from its REST API; the default) or `file` (a CSV / Excel export is uploaded). Fixed when the source is registered; a source that imports files has no connection,
   *  no provider and no schedule. */
  @ApiPropertyOptional({ enum: [...INGESTION_METHODS], default: INGESTION_METHOD.API, description: 'api: read from the system\'s REST API. file: a CSV / Excel file is uploaded and imported. Fixed at registration.' })
  @IsIn([...INGESTION_METHODS])
  @IsOptional()
  ingestionMethod?: IngestionMethod;

  @ApiPropertyOptional({ default: true })
  @IsBoolean()
  @IsOptional()
  enabled?: boolean;

  @ApiPropertyOptional({ type: [String], example: ['property', 'unit'] })
  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  supportedEntities?: string[];

  /** Whatever this source's future sync needs to authenticate (an API key, a bearer token, ...) — encrypted
   *  at rest immediately, never echoed back by any read. Optional: a source can be registered before its
   *  credentials are known. */
  @ApiPropertyOptional({ description: 'Stored encrypted; never returned by any read.' })
  @IsObject()
  @IsOptional()
  authConfig?: Record<string, unknown>;

  /** How the source's own field names become CCB fields. Either the original flat form (external field name -> CCB field name, one map for every entity type) or the entity-scoped form
   *  `{ default?, entities?: { <entityType>: {...} } }` (a null value removes a mapping the provider profile or the default gives). Validated by the service (provider-profile/field-mapping.ts). */
  @ApiPropertyOptional({ description: 'Flat { external: ccbField } or { default?, entities? } — see docs/PROVIDER_PROFILES.md.' })
  @IsObject()
  @IsOptional()
  fieldMapping?: Record<string, unknown>;

  /** How the client's REST API answers and how a run behaves: `apiStyle` ("ccb_contract" — Generic REST API, the default; "table_based" — Table-Based REST API; "contract_and_tables" — Custom API Contract: master data
   *  by the contract, the meter inventory as lists), the table and the id / updated-at / parent / status / deleted-at fields per entity type (names only), page size, request timeout, incremental overlap, and what to
   *  do with records that vanish. Validated by the service (provider-profile/connector-settings.ts); never a host, a header or a credential. */
  @ApiPropertyOptional({ description: 'apiStyle, per-entity table / field names, pageSize, requestTimeoutMs, overlapSeconds, lifecycle — see docs/INTEGRATION_ENGINE.md.' })
  @IsObject()
  @IsOptional()
  connectorSettings?: Record<string, unknown> | null;

  /**
   * The API definitions this source saves for itself: how its client's REST API is called and read, per entity type — `[{ entityType, definition, origin? }]`, `definition` being the engine's request and response
   * shape (method, path below the Base URL, constant query parameters and headers, the entity-type, paging and change-time parameters, where the records, ids, parents and fields are in the answer). Saved with the source
   * and executed as they stand; validated by the service (api-definition/api-definition.parser.ts). The connection's: the connection access only. Omit: nothing changes; an empty list removes the saved definitions.
   */
  @ApiPropertyOptional({ type: [Object], description: 'One { entityType, definition, origin? } per entity type. See docs/INTEGRATION_ENGINE.md (API definitions).' })
  // the elements stay plain objects: without this the application's implicit conversion (main.ts) turns each of them into an array and `each value must be an object` refuses the request
  @Type(() => Object)
  @IsArray()
  @ArrayMaxSize(5)
  @IsObject({ each: true })
  @IsOptional()
  apiDefinitions?: Array<Record<string, unknown>>;

  /** entityType -> the master-data fields this source may claim ownership of. Validated server-side against
   *  OWNABLE_FIELDS_BY_ENTITY (integration.constants.ts) — a billing/meter/cooling/operational field can never
   *  be accepted here, by construction, not just by convention. Captured now; not yet enforced anywhere
   *  (Phase 2's sync framework is the first consumer). */
  @ApiPropertyOptional({ description: 'entityType -> ownable field names. Rejected if any field is outside the allow-list.' })
  @IsObject()
  @IsOptional()
  ownershipRules?: Record<string, string[]>;

  @ApiPropertyOptional({ enum: Object.values(SYNC_DIRECTION) })
  @IsIn(Object.values(SYNC_DIRECTION))
  @IsOptional()
  syncDirection?: SyncDirection;

  /** How often the scheduler (SyncSchedulerService) starts a sync of this source while it is switched on: `manual` / `webhook` (no schedule), `every_15_minutes`, `hourly`, `daily`, or a cron
   *  expression. A value the scheduler cannot compute a next run for is refused here, not stored (it would silently never run). */
  @ApiPropertyOptional({ example: 'daily', description: 'manual | webhook | every_15_minutes | hourly | daily | a cron expression (e.g. "0 2 * * *")' })
  @IsString()
  @IsOptional()
  @MaxLength(100)
  @IsSyncFrequency()
  syncFrequency?: string;
}

export class UpdateIntegrationSourceDto extends PartialType(CreateIntegrationSourceDto) {}

/** What the connection of a source has done lately — read from its latest sync run. Only the platform administrator is given it (it carries the technical error text). `failing` means the
 *  latest run died before any record was read (the source could not be reached, refused the credentials, answered nonsense); a run whose RECORDS failed is the business's to read, not a connection problem. */
export class IntegrationConnectionHealthDto {
  @ApiProperty({ enum: ['never', 'running', 'ok', 'failing'] }) state!: 'never' | 'running' | 'ok' | 'failing';
  @ApiPropertyOptional({ description: 'When the latest attempt started.' }) lastAttemptAt!: string | null;
  @ApiPropertyOptional({ description: 'The technical error of a failing attempt — platform administrator only.' }) lastError!: string | null;
}

/** Which secrets of a stored connection exist — never their values. */
export class IntegrationConnectionSecretsDto {
  @ApiProperty() apiKey!: boolean;
  @ApiProperty({ description: 'The Bearer method’s token, or the API key method’s optional access token.' }) bearerToken!: boolean;
  @ApiProperty() basicPassword!: boolean;
}

/** What the connection test of a stored connection calls. A header whose name looks like a credential has its value masked (`********`); sending the mask back keeps the stored value. */
export class IntegrationConnectionTestDto {
  @ApiPropertyOptional({ description: 'The path called below the base URL; null: the base URL itself.' }) endpoint!: string | null;
  @ApiProperty({ enum: ['GET', 'HEAD', 'POST'] }) method!: 'GET' | 'HEAD' | 'POST';
  @ApiPropertyOptional({ type: [Number], description: 'The statuses that count as success; null: 200.' }) expectedStatusCodes!: number[] | null;
  @ApiPropertyOptional() body!: string | null;
  @ApiPropertyOptional({ description: 'Extra headers of the test, name -> value (credential-looking names are masked).' }) headers!: Record<string, string> | null;
}

/** The stored connection of a source, WITHOUT its secrets: what the edit screen fills its fields from. Only the connection access ever receives it. */
export class IntegrationConnectionDetailsDto {
  @ApiPropertyOptional({ description: 'The address CCB calls (the Root URL).' }) baseUrl!: string | null;
  @ApiProperty({ enum: ['none', 'api_key', 'bearer', 'basic'] }) authType!: 'none' | 'api_key' | 'bearer' | 'basic';
  @ApiPropertyOptional({ description: 'The header the API key travels in, when one was named.' }) apiKeyHeader!: string | null;
  @ApiPropertyOptional({ description: 'The account of a Basic connection.' }) basicUsername!: string | null;
  @ApiProperty({ type: IntegrationConnectionSecretsDto, description: 'Which secrets are stored. Their values are never returned: leave a secret field blank to keep the stored one.' }) secrets!: IntegrationConnectionSecretsDto;
  @ApiProperty({ type: IntegrationConnectionTestDto }) test!: IntegrationConnectionTestDto;
}

/** The connection of a source, as much of it as the caller may see. `configured` (is there a connection to use?) is visible to everyone who can see the source; its VALUES never are,
 *  and `health` is the platform administrator's. `details` (the non-secret part of the stored connection, for the edit screen) is given to the connection access only, and only when ONE source is read. */
export class IntegrationConnectionDto {
  @ApiProperty({ description: 'The base URL and credentials have been entered (always true for a source that needs no connection).' }) configured!: boolean;
  @ApiProperty({ description: 'The caller may enter or change the connection (PLATFORM_INTEGRATION_MANAGE, or INTEGRATION_SOURCE_MANAGE — full access to the integration part).' }) canManage!: boolean;
  @ApiPropertyOptional({ type: IntegrationConnectionHealthDto, description: 'Platform administrator only.' }) health!: IntegrationConnectionHealthDto | null;
  @ApiPropertyOptional({ type: IntegrationConnectionDetailsDto, description: 'The stored connection without its secrets (null: nothing stored). Connection access only; present on a read of one source.' }) details?: IntegrationConnectionDetailsDto | null;
}

export class IntegrationSourceResponseDto {
  @ApiProperty() id!: number;
  @ApiProperty() name!: string;
  @ApiProperty() code!: string;
  @ApiProperty({ enum: IntegrationSourceType }) sourceType!: IntegrationSourceType;
  @ApiPropertyOptional({ description: 'The provider profile key this source is registered against; null for the plain manual form (the default profile).' }) providerKey!: string | null;
  @ApiProperty({ description: 'The provider profile this source is bound to and whether it may run (planned and unknown providers cannot be enabled or synchronized).' })
  profile!: SourceProfileSummary;
  @ApiProperty({ enum: [...INGESTION_METHODS], description: 'How this source\'s records reach CCB: api (read from its REST API) or file (an uploaded CSV / Excel file).' }) ingestionMethod!: IngestionMethod;
  @ApiProperty() enabled!: boolean;
  @ApiPropertyOptional({ type: [String] }) supportedEntities!: string[] | null;
  @ApiPropertyOptional({ description: 'What this source calls its entity types: the display names of its saved API definitions, by CCB entity type. Absent when it named none; CCB\'s own names are then used. The technical identifiers never change.' })
  entityNames?: Record<string, string>;
  @ApiPropertyOptional() fieldMapping!: Record<string, unknown> | null;
  @ApiPropertyOptional({ description: 'How the client’s API answers (apiStyle, by its public identifier) and the table / field names, page size, timeout, overlap and lifecycle settings of this source.' }) connectorSettings!: Record<string, unknown> | null;
  @ApiPropertyOptional() ownershipRules!: Record<string, string[]> | null;
  @ApiPropertyOptional({ enum: Object.values(SYNC_DIRECTION) }) syncDirection!: SyncDirection | null;
  @ApiPropertyOptional() syncFrequency!: string | null;
  @ApiPropertyOptional({ description: 'When SyncOrchestratorService last finished a run for this source.' }) lastSyncedAt!: string | null;
  @ApiPropertyOptional({ description: 'When SyncSchedulerService will next attempt this source.' }) nextScheduledSyncAt!: string | null;
  @ApiPropertyOptional({ description: 'How the last finished run ended: succeeded | partially_failed | failed (a run that could not start counts as failed).' }) lastSyncStatus!: string | null;
  @ApiProperty({ description: 'How many runs in a row have failed (a scheduled run that cannot start counts). 0 after any run that got through. The scheduler backs off while it is above 0.' }) consecutiveFailures!: number;
  @ApiPropertyOptional({ description: 'When the last failure happened.' }) lastFailureAt!: string | null;
  @ApiPropertyOptional({ description: 'The last failure in a sentence (never a URL or a credential). The technical text is the connection administrator’s; everyone else reads a neutral sentence.' }) lastError!: string | null;
  @ApiProperty({ type: IntegrationConnectionDto })
  connection!: IntegrationConnectionDto;
  @ApiPropertyOptional({ description: 'Whether a webhook secret is currently stored, never the secret itself. Omitted for a caller without the connection access.' })
  webhookSecretConfigured?: boolean;
  @ApiPropertyOptional({ description: 'Whether an authConfig secret is currently stored, never the secret itself. Omitted for a caller without the connection access.' })
  authConfigured?: boolean;
  @ApiProperty() isSystem!: boolean;
  @ApiPropertyOptional() updatedBy!: number | null;
  @ApiProperty() createdAt!: string;
  @ApiProperty() updatedAt!: string;
}

/** POST /integration-sources/:id/webhook-secret — the only place the webhook secret is ever readable, and
 *  only once, at the moment it is (re)generated. */
export class RegenerateWebhookSecretResponseDto {
  @ApiProperty() webhookSecret!: string;
}

/** POST /integration-sources/test-connection — stateless: tests the connection described in the request, independent of
 *  any saved IntegrationSource, so the catalog's configure form can offer "Test connection" before Save.
 *  Only ever used for the generic-REST-shaped providers (Custom PMS/EPMS, Other ERP/CRM, Generic REST API):
 *  no adapter exists for Salesforce/SAP/Oracle's own APIs, so the frontend never offers this for those.
 *
 *  The request says WHAT to test (the Base URL, the test endpoint under it, the method, the status codes that count as success) and HOW to authenticate. The text fields are deliberately not
 *  rejected here with a bare 400: the test itself checks them and answers a structured result (INVALID_URL, INVALID_ENDPOINT, CONFIGURATION_ERROR) saying what to fix
 *  (modules/integration/connection-test). */
export class TestConnectionDto {
  /** The provider profile the connection is for: its connection-test settings fill what the request leaves out, and an authentication method it does not accept is refused. Omit: the default profile. */
  @ApiPropertyOptional({ example: 'custom_pms', description: 'A provider profile key. Its connection-test defaults apply to what the request leaves out.' })
  @IsString()
  @MaxLength(PROVIDER_KEY_MAX_LENGTH)
  @Matches(PROVIDER_KEY_PATTERN, { message: 'providerKey must be lower-case words joined by underscores' })
  @IsOptional()
  providerKey?: string;

  /** How the system answers (see `ConnectorSettings.apiStyle`, provider-profile/api-styles.ts): a style may have its own default test endpoint (a table API reads one row of its communities table). Omit: the CCB contract. */
  @ApiPropertyOptional({ enum: [...API_STYLE_KEYS], description: 'How the client’s API answers. A style may have its own default test endpoint and key header (a table-based API does). An identifier an older client stored is still understood.' })
  @IsIn([...ACCEPTED_API_STYLE_IDS])
  @IsOptional()
  apiStyle?: ApiStyle;

  @ApiProperty({ example: 'https://api.provider.com', description: 'The address of the API (http or https), without a query string. Not a web page.' })
  @IsString()
  @MaxLength(500)
  baseUrl!: string;

  @ApiPropertyOptional({ example: '/api/v1/health', description: 'The path the test calls, joined below the Base URL. Empty: the Base URL itself is called. Use a read-only endpoint; an authenticated one lets the test verify the credentials.' })
  @IsString()
  @IsOptional()
  @MaxLength(500)
  testEndpoint?: string;

  @ApiPropertyOptional({ enum: ['GET', 'HEAD', 'POST'], default: 'GET' })
  @IsIn(['GET', 'HEAD', 'POST'])
  @IsOptional()
  method?: 'GET' | 'HEAD' | 'POST';

  @ApiPropertyOptional({ type: [Number], example: [200], description: 'The statuses that count as success (200-299; a redirect, a refusal or a failure never does). Default: 200.' })
  @IsArray()
  @ArrayMaxSize(10)
  @IsInt({ each: true })
  @Min(200, { each: true })
  @Max(299, { each: true })
  @IsOptional()
  expectedStatusCodes?: number[];

  @ApiPropertyOptional({ enum: ['none', 'api_key', 'bearer', 'basic'], default: 'none' })
  @IsIn(['none', 'api_key', 'bearer', 'basic'])
  @IsOptional()
  authType?: 'none' | 'api_key' | 'bearer' | 'basic';

  @ApiPropertyOptional() @IsString() @IsOptional() @MaxLength(2000) apiKey?: string;
  @ApiPropertyOptional() @IsString() @IsOptional() @MaxLength(100) apiKeyHeader?: string;
  @ApiPropertyOptional() @IsString() @IsOptional() @MaxLength(2000) bearerToken?: string;
  @ApiPropertyOptional() @IsString() @IsOptional() @MaxLength(200) basicUsername?: string;
  @ApiPropertyOptional() @IsString() @IsOptional() @MaxLength(500) basicPassword?: string;

  @ValidateIf((o) => o.headers !== undefined)
  @IsObject()
  @ApiPropertyOptional({ description: 'Extra headers the provider requires (not credentials: use the authentication method for those).' })
  headers?: Record<string, string>;

  @ApiPropertyOptional({ description: 'A request body, only with POST.' })
  @IsString()
  @IsOptional()
  @MaxLength(10000)
  body?: string;

  /** A saved source being edited: a secret this request leaves blank is the stored one (only while the authentication method is the stored method), and a masked header value is the stored header. */
  @ApiPropertyOptional({ description: 'A saved source whose stored secrets fill the ones this request leaves blank (same authentication method only).' })
  @IsInt()
  @Min(1)
  @IsOptional()
  sourceId?: number;
}

/** POST /integration-sources/validate-sync-contract — stateless, like the connection test: validates the SYNC CONTRACT of the connection described in the request (a separate question from whether the
 *  endpoint is reachable and the credentials accepted — see sync-contract/sync-contract.types.ts). */
export class ValidateSyncContractDto {
  @ApiPropertyOptional({ example: 'custom_pms', description: 'A provider profile key. Omit: the default profile.' })
  @IsString()
  @MaxLength(PROVIDER_KEY_MAX_LENGTH)
  @Matches(PROVIDER_KEY_PATTERN, { message: 'providerKey must be lower-case words joined by underscores' })
  @IsOptional()
  providerKey?: string;

  @ApiProperty({ example: 'https://api.provider.com' })
  @IsString()
  @MaxLength(500)
  baseUrl!: string;

  @ApiPropertyOptional({ enum: ['none', 'api_key', 'bearer', 'basic'], default: 'none' })
  @IsIn(['none', 'api_key', 'bearer', 'basic'])
  @IsOptional()
  authType?: 'none' | 'api_key' | 'bearer' | 'basic';

  @ApiPropertyOptional() @IsString() @IsOptional() @MaxLength(2000) apiKey?: string;
  @ApiPropertyOptional() @IsString() @IsOptional() @MaxLength(100) apiKeyHeader?: string;
  @ApiPropertyOptional() @IsString() @IsOptional() @MaxLength(2000) bearerToken?: string;
  @ApiPropertyOptional() @IsString() @IsOptional() @MaxLength(200) basicUsername?: string;
  @ApiPropertyOptional() @IsString() @IsOptional() @MaxLength(500) basicPassword?: string;

  @ApiPropertyOptional({ type: [String], enum: Object.values(MappedEntityType), description: 'Which entity types to check. Default: every one the profile supplies.' })
  @IsArray()
  @ArrayMaxSize(10)
  @IsIn(Object.values(MappedEntityType), { each: true })
  @IsOptional()
  entityTypes?: MappedEntityType[];

  @ApiPropertyOptional({ description: 'The field mapping as it would be saved (flat or entity-scoped): used to say whether the required CCB fields can be produced from a sampled record.' })
  @IsObject()
  @IsOptional()
  fieldMapping?: Record<string, unknown>;

  @ApiPropertyOptional({ description: 'The connector settings as they would be saved (apiStyle, table / column names …): the request that is checked is the one a sync would send under them.' })
  @IsObject()
  @IsOptional()
  connectorSettings?: Record<string, unknown>;

  @ApiPropertyOptional({ type: [Object], description: 'The API definitions as they would be saved ([{ entityType, definition }]): when given they ARE the requests that are checked.' })
  // the elements stay plain objects (see apiDefinitions above)
  @Type(() => Object)
  @IsArray()
  @ArrayMaxSize(5)
  @IsObject({ each: true })
  @IsOptional()
  definitions?: Array<Record<string, unknown>>;

  /** A saved source being edited: a secret this request leaves blank is the stored one (only while the authentication method is the stored method). */
  @ApiPropertyOptional({ description: 'A saved source whose stored secrets fill the ones this request leaves blank (same authentication method only).' })
  @IsInt()
  @Min(1)
  @IsOptional()
  sourceId?: number;
}

/**
 * POST /integration-sources/preview-sync-requests — stateless and PURE, like nothing else beside it: the requests a synchronization would send for the provider and the connector settings described, listed from
 * the engine's own definitions (sync-contract/sync-contract.service.ts `preview`). No connection is involved and nothing is sent.
 */
export class PreviewSyncRequestsDto {
  @ApiPropertyOptional({ example: 'custom_pms', description: 'A provider profile key. Omit: the default profile.' })
  @IsString()
  @MaxLength(PROVIDER_KEY_MAX_LENGTH)
  @Matches(PROVIDER_KEY_PATTERN, { message: 'providerKey must be lower-case words joined by underscores' })
  @IsOptional()
  providerKey?: string;

  @ApiPropertyOptional({ type: [String], enum: Object.values(MappedEntityType), description: 'Which entity types to list. Default: every one the provider and its API style supply.' })
  @IsArray()
  @ArrayMaxSize(10)
  @IsIn(Object.values(MappedEntityType), { each: true })
  @IsOptional()
  entityTypes?: MappedEntityType[];

  @ApiPropertyOptional({ description: 'The connector settings as they would be saved (apiStyle, table / field names …): the requests listed are the ones a sync would send under them.' })
  @IsObject()
  @IsOptional()
  connectorSettings?: Record<string, unknown>;

  @ApiPropertyOptional({ type: [Object], description: 'The API definitions as they would be saved ([{ entityType, definition }]): the requests listed are the ones a sync would send under them.' })
  // the elements stay plain objects (see apiDefinitions above)
  @Type(() => Object)
  @IsArray()
  @ArrayMaxSize(5)
  @IsObject({ each: true })
  @IsOptional()
  definitions?: Array<Record<string, unknown>>;
}

/** POST /integration-sources/:id/validate-sync-contract — the same check for a saved source: its stored connection, provider profile and field mapping. */
export class ValidateStoredSyncContractDto {
  @ApiPropertyOptional({ type: [String], enum: Object.values(MappedEntityType), description: 'Which entity types to check. Default: the source\u2019s supported entities.' })
  @IsArray()
  @ArrayMaxSize(10)
  @IsIn(Object.values(MappedEntityType), { each: true })
  @IsOptional()
  entityTypes?: MappedEntityType[];

  @ApiPropertyOptional({ description: 'The connector settings as they would be saved, checked INSTEAD of the stored ones — an edit that changes the table / column names but not the connection validates what it is about to save. Omit: the stored settings.' })
  @IsObject()
  @IsOptional()
  connectorSettings?: Record<string, unknown>;

  @ApiPropertyOptional({ type: [Object], description: 'The API definitions as they would be saved, checked INSTEAD of the saved ones. Omit: the saved definitions (or, when the source saved none, its provider profile and API style).' })
  // the elements stay plain objects (see apiDefinitions above)
  @Type(() => Object)
  @IsArray()
  @ArrayMaxSize(5)
  @IsObject({ each: true })
  @IsOptional()
  definitions?: Array<Record<string, unknown>>;
}

/** The answer of the sync contract validation (sync-contract/sync-contract.types.ts) — structure only, never a value of the provider's answer. */
export class SyncContractResultDto implements SyncContractResult {
  @ApiProperty() valid!: boolean;
  @ApiProperty({ enum: ['VALID', 'INVALID', 'CONFIGURATION_ERROR'] }) code!: 'VALID' | 'INVALID' | 'CONFIGURATION_ERROR';
  @ApiProperty() message!: string;
  @ApiProperty() profile!: { key: string; version: number; name: string };
  @ApiProperty({ description: 'One entry per checked entity type: status, record count, the checks made and the field NAMES of a sampled record.' })
  entities!: SyncContractResult['entities'];
}

export class TestConnectionResultDto {
  @ApiProperty({ description: 'The whole test passed (code SUCCESS). Kept for existing callers — it does NOT mean only that a server answered.' }) reachable!: boolean;
  @ApiProperty({ enum: Object.values(CONNECTION_TEST_CODE), description: 'What the test established.' }) code!: ConnectionTestCode;
  @ApiPropertyOptional({ description: 'The status the provider answered with; absent when nothing answered.' }) statusCode?: number;
  @ApiProperty({ description: 'One safe sentence: what was established or what to fix. Never a credential, a header or any of the provider\'s response.' }) message!: string;
  @ApiProperty() latencyMs!: number;
  @ApiPropertyOptional({ example: 'GET /api/v1/health', description: 'The request in words: the method and the path (never the host or a query string).' }) testedEndpoint?: string;
  @ApiProperty({ enum: Object.values(CONNECTION_TEST_AUTHENTICATION), description: 'verified: the endpoint refused the same request without the credentials. not_verified: it did not (a public endpoint) or could not be repeated. not_applicable: none configured.' })
  authentication!: ConnectionTestAuthentication;
}
