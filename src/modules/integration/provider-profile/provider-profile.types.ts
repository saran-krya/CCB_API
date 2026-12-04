import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { IntegrationSourceType } from '../entities/integration-source.entity';
import { SyncDirection } from '../integration.constants';
import type { ApiStyle } from './api-styles';

/**
 * The vocabulary of the Provider Profile Registry (docs/PROVIDER_PROFILES.md).
 *
 * Five things are kept apart, and each lives where it belongs:
 *   - CONNECTOR TYPE     which execution engine runs the integration (`ProviderProfile.connector`) — one shared REST engine, `GenericRestAdapter`;
 *   - SYSTEM CATEGORY    what kind of system it is (`ProviderProfile.sourceType`: PMS, EPMS, ERP, CRM …) — a classification, never behaviour. A connector OFFERS its categories: each is a profile that names the connector's profile in
 *                        `categoryOf`, so the catalog draws ONE entry for the connector and the category is chosen inside it;
 *   - PROVIDER PROFILE   how that provider's API is called and read (this file): authentication it accepts, connection-test defaults, the entities it can supply, the request that fetches each of
 *                        them, how the answer is read and paged, default field mappings, status — DATA over the engine, versioned, defined by the backend;
 *   - CONNECTION         the Base URL and the encrypted credentials of ONE source (`IntegrationSource.authConfigEncrypted`);
 *   - SYNC CONFIGURATION which entities, direction, schedule and mappings ONE source uses (`IntegrationSource.supportedEntities / syncDirection / syncFrequency / fieldMapping`).
 */

/** What a provider profile can honestly claim. Only `implemented` and `template` profiles can be configured, enabled and synchronized. */
export const PROFILE_STATUS = {
  /** A working connector: the shared REST engine with the CCB Generic REST contract. */
  IMPLEMENTED: 'implemented',
  /** A starting point for a kind of system. It runs on the SAME engine and speaks the same contract; it is not a connector for any particular vendor's own API. No built-in profile has this status any more:
   *  the former templates are system categories of the one Generic REST API connector (`ProviderProfile.categoryOf`). It stays a valid status for a profile that is meant as a starting point. */
  TEMPLATE: 'template',
  /** Announced, not built: no connector exists, so nothing can be configured, enabled or synchronized. */
  PLANNED: 'planned',
} as const;
export type ProfileStatus = (typeof PROFILE_STATUS)[keyof typeof PROFILE_STATUS];

/** Which execution engine a profile runs on. */
export const PROFILE_CONNECTOR = {
  /** The one shared REST engine (`GenericRestAdapter`). */
  GENERIC_REST: 'generic_rest',
  /** The deterministic in-memory adapter used only by the test source. Never listed. */
  MOCK: 'mock',
  /** A dedicated vendor connector. None is implemented: every profile that names it is `planned`. */
  VENDOR_API: 'vendor_api',
  /** Nothing to synchronize from (the built-in Manual source). */
  NONE: 'none',
} as const;
export type ProfileConnector = (typeof PROFILE_CONNECTOR)[keyof typeof PROFILE_CONNECTOR];

/** The authentication methods the engine genuinely implements (OAuth 2.0 is deliberately not one of them). */
export type ProfileAuthMethod = 'none' | 'api_key' | 'bearer' | 'basic';
export const PROFILE_AUTH_METHODS: readonly ProfileAuthMethod[] = ['none', 'api_key', 'bearer', 'basic'];

/** How a point in time is written on the wire. */
export type TimeFormat = 'iso' | 'epoch_seconds' | 'epoch_ms';

/** Where a request parameter travels. A body parameter needs a POST. */
export type ParamPlacement = 'query' | 'body';

/** One request parameter: its name on the wire, where it goes (default: the query string) and — for a time — its format (default: ISO 8601). */
export interface ParamSpec {
  name: string;
  in?: ParamPlacement;
  format?: TimeFormat;
  /** Written in front of the VALUE of a query parameter, for providers whose operator travels inside the value: a filter written `updated_at=gte.<time>` has the prefix `gte.` for `updatedSince`
   *  (and `updated_at=<time>` alone would mean "equal to"). Never applied to a body parameter. */
  valuePrefix?: string;
  /** The parameter IS the name of the field it filters (`updated_at=gte.<time>`): when a source names its own change-time field, the parameter is renamed after it. A provider that names its own parameter
   *  (`modified_after`) states nothing here and keeps it. Only meaningful for a time parameter in the query. */
  filtersByField?: boolean;
}

/**
 * How a provider pages through a long list. The orchestrator only ever sees an opaque `cursor` string between pages; for `page` and `offset` the adapter keeps the next page number / offset in it.
 *  - `cursor`  the answer names where the next page starts (`nextCursorPath`) and, optionally, whether there is one (`hasMorePath`; absent: there is one while a cursor is given). The CCB contract.
 *  - `page`    a page number (first page `firstPage`, default 1).
 *  - `offset`  a record offset.
 *  - `none`    everything arrives in one answer.
 * For `page` and `offset` the end of the list is read from `hasMorePath` when the answer has one, and otherwise from a page that came back shorter than the page size asked for (so a `pageSize`
 * parameter is then required); an empty page always ends the list.
 */
export type PaginationConfig =
  | { type: 'cursor'; cursorParam: ParamSpec; nextCursorPath: string; hasMorePath?: string }
  /** `totalPagesPath`: where the answer states how many pages there are in all — the list then ends at the last of them (page `firstPage` + total − 1), whatever the last page holds; absent, or when the answer holds none, the end is read as for `offset`. */
  | { type: 'page'; pageParam: ParamSpec; firstPage?: number; hasMorePath?: string; totalPagesPath?: string }
  | { type: 'offset'; offsetParam: ParamSpec; hasMorePath?: string }
  | { type: 'none' };
export type PaginationType = PaginationConfig['type'];

/** Where to find things in an answer. Paths are dot paths (`data.items`, `meta.next`, `items.0.id`); an empty `recordsPath` — or `$`, the root, which a definition may write instead — means the answer itself is the list, an empty `fieldsPath` that the record itself holds the fields. */
export interface ResponseSelectors {
  recordsPath: string;
  idPath: string;
  updatedAtPath?: string;
  updatedAtFormat?: TimeFormat;
  /** Where a record names its PARENT in the same source (a property's community, a unit's property, a sub meter's master meter). Not read for a community or a master meter: neither has a parent. */
  parentIdPath?: string;
  /**
   * Where a record carries a SECOND identifier of its own — the system's primary key, say, when `idPath` is a business code. It is kept beside the external id (never instead of it) and lets a reference that
   * names the record by that key resolve to it: a unit that says `propertyId: 23` finds the property of the SAME source whose alias is "23". Absent: the record has only its external id. A record that carries none is
   * simply without an alias. See `EntitySourceMapping.externalAlias`.
   */
  aliasIdPath?: string;
  /**
   * What an identifier of this connection looks like. `numeric`: a record is identified by a whole-number id — its own (`idPath`) and the one it names its parent by (`parentIdPath`) — so a text id such as a business
   * code ("RIV-T01") is refused as a problem of that record instead of being kept as the identity it would then have for good. Absent: any text or number is an id.
   */
  idFormat?: 'numeric';
  fieldsPath: string;
  /** How the provider spells its field names. `snake_to_camel`: a field such as `unit_number` is ALSO offered as `unitNumber` (the original name stays, so a mapping written against it still works) — a database that
   *  names its columns the way CCB's snake_case columns are named then needs no field mapping at all. Absent / `as_is`: names are used exactly as sent. */
  keyStyle?: 'as_is' | 'snake_to_camel';
  /** Where a record carries its status, when the provider says one (a column holding active / inactive …) and which values mean the record is no longer in use at the source. Read by the lifecycle step. */
  statusPath?: string;
  inactiveValues?: string[];
  /** A soft-delete marker (a timestamp column such as `deleted_at`): a record whose value here is not empty was deleted at the source. */
  deletedAtPath?: string;
}

/**
 * How much of one entity type a run asks for, and the ceilings that stop a provider whose paging never ends. Each is bounded by the engine's own limits (`PROFILE_LIMITS`): a source may state a LOWER limit, never a higher one.
 *  - `pageSize`   the records asked for per page (sent in the entity's page-size parameter); absent: the source's run setting, else the engine's default.
 *  - `maxPages`   the most pages one run may read of this entity type.
 *  - `maxRecords` the most records one run may read of this entity type.
 * A run that meets a ceiling STOPS with the reason (what it already wrote stays); it never treats a truncated listing as complete.
 */
export interface EntityFetchLimits {
  pageSize?: number;
  maxPages?: number;
  maxRecords?: number;
}

/** The request that fetches one entity type, and how its answer is read. */
export interface ProfileEntityDefinition {
  method: 'GET' | 'POST';
  /** Joined BELOW the Base URL's own path ('/communities' + `https://host/api` → `https://host/api/communities`). Empty: the Base URL itself is called (the CCB contract). */
  path: string;
  /** Constant, non-secret parameters sent with every request (credentials never belong here). */
  staticQuery?: Record<string, string>;
  /** The query parameter a stated order travels in (`order`). A source that states an order for this entity type (its connector settings) has it sent in this parameter; an entity type that names none is read in
   *  the order the provider answers it, and a stated order is ignored for it. */
  orderParam?: string;
  /** Constant, non-secret fields of a POST body. */
  staticBody?: Record<string, unknown>;
  /** Constant, non-secret headers sent with every request for this entity type. Never a credential: those belong to the connection's authentication, which is stored encrypted. A header the connection's own
   *  authentication sets is never replaced by one of these. */
  staticHeaders?: Record<string, string>;
  /** What the entity-type parameter (`params.entityType`) carries for this entity type, when the provider names it differently from CCB (`community` where CCB says `communities`). Absent: CCB's own name. */
  entityTypeValue?: string;
  /** The logical parameters the engine can send, and the names they have on this provider's wire. A parameter the provider has no use for is simply left out (no `updatedSince`: the entity is fetched in full every time). */
  params: { entityType?: ParamSpec; pageSize?: ParamSpec; updatedSince?: ParamSpec };
  pagination: PaginationConfig;
  response: ResponseSelectors;
  /** External field name → CCB field name, applied when a source has no mapping of its own for the key. Empty/absent: the provider's field names are CCB's. */
  defaultFieldMapping?: Record<string, string>;
  /** What one unreadable record does to a page. `abort` (the original behaviour, and the default): the first one fails the whole fetch with its message. `collect`: it is reported as a failed record with the reason
   *  and every other record of the page is still processed — a record is never dropped silently, and one bad row never blocks the rest. */
  recordErrors?: 'abort' | 'collect';
  /** What a person calls this entity type on the screens — the client's own word ("Buildings" for properties). Presentation only: the engine never reads it. */
  displayName?: string;
  /** The page size and the ceilings of a run for this entity type (see `EntityFetchLimits`). Absent: the source's run settings and the engine's own limits. */
  limits?: EntityFetchLimits;
}

/** What the wizard offers as the test of a connection — suggestions only; the person may change them, and the strict test still decides what they mean. */
export interface ProfileConnectionTest {
  endpoint?: string;
  method?: 'GET' | 'HEAD' | 'POST';
  expectedStatusCodes?: number[];
}

export interface ProfileDefaults {
  /** What the wizard pre-selects. */
  entities?: MappedEntityType[];
  syncDirection?: SyncDirection;
  syncFrequency?: string;
}

export interface ProviderProfile {
  /** The provider key stored on a source (`integration_sources.provider_key`). */
  key: string;
  /** Bumped when the profile's behaviour changes. A source is pinned to the version it was registered against; older versions stay in the registry for as long as any source needs them. */
  version: number;
  name: string;
  description: string;
  /** The System Category: the kind of system this provider is, stored on the source as `sourceType`. */
  sourceType: IntegrationSourceType;
  /**
   * The key of the connector profile this profile is a SYSTEM CATEGORY of. The catalog shows ONE entry for that connector and offers this profile as one of its categories (PMS, EPMS, ERP, CRM, Other);
   * choosing a category binds a new source to this profile. It is still a profile like any other: sources stay bound to it by key and version, and nothing about how it runs changes. Absent: the profile is
   * a connector in its own right.
   */
  categoryOf?: string;
  connector: ProfileConnector;
  status: ProfileStatus;
  /** Why a planned profile is planned, or what a system category is and is not — shown to the person. */
  statusNote?: string;
  /** Offered in the catalog. Internal profiles (the manual and test sources) are not. */
  listed: boolean;
  /** A presentation hint: the id of the logo mark the web draws. */
  logo: string;
  auth: { methods: ProfileAuthMethod[]; default: ProfileAuthMethod; apiKeyHeader?: string };
  connectionTest: ProfileConnectionTest;
  syncDirections: SyncDirection[];
  /** Whether a webhook delivery of this provider is understood. */
  webhook: boolean;
  /** The entity types this provider can supply, each with the request that fetches it. THE capability list: an entity without a definition cannot be selected or synchronized. */
  entities: Partial<Record<MappedEntityType, ProfileEntityDefinition>>;
  defaults: ProfileDefaults;
  /**
   * RUNTIME ONLY — never part of a registered profile and never stored. The API definitions ONE source saved for itself (api-definition/): the provider profile as that source runs on it, with `entities`
   * replaced by exactly this map. When it is present the request of an entity type is THIS definition as it stands — no API style and no per-entity connector setting is laid over it (`definitionFor`) — and an
   * entity type without a definition here is not supplied. Built by `withSourceDefinitions`, on a COPY: the registry's own profile is never changed.
   */
  sourceDefinitions?: Partial<Record<MappedEntityType, ProfileEntityDefinition>>;
}

/** Why a source's profile cannot run. */
export type ProfileRefusal = 'unknown_provider' | 'unknown_version' | 'planned' | 'no_connector';

/** The profile a source is bound to, and whether it may run. `legacy`: the source predates profiles (no pinned version) and resolves to version 1 — the CCB contract every older source was built against. */
export interface ResolvedProfile {
  profile: ProviderProfile | null;
  requestedKey: string | null;
  version: number | null;
  executable: boolean;
  refusal: ProfileRefusal | null;
  message: string | null;
  legacy: boolean;
}

/** What identifies a source's profile. */
export interface ProfileSubject {
  providerKey?: string | null;
  profileVersion?: number | null;
  sourceType?: IntegrationSourceType | null;
}

/* ─────────────────────────────── the descriptor API (GET /integration/provider-profiles) ─────────────────────────────── */

export interface ContractParam {
  name: string;
  required: boolean;
  description: string;
  example?: string;
}

/** The request and answer a group of entity types share, written for a person (generated from the profile, so what is documented is what the engine does). */
export interface ContractGroup {
  entityTypes: MappedEntityType[];
  request: { method: 'GET' | 'POST'; url: string; query: ContractParam[]; body: ContractParam[] };
  response: { description: string; example: unknown; fields: ContractParam[] };
  pagination: { type: PaginationType; description: string };
  incremental: string | null;
}

export interface ProviderContractDocs {
  summary: string;
  groups: ContractGroup[];
}

export interface ProviderProfileEntityDescriptor {
  entityType: MappedEntityType;
  method: 'GET' | 'POST';
  path: string;
  incremental: boolean;
  pagination: PaginationType;
  defaultFieldMapping: Record<string, string>;
}

/** One system category a connector is offered in: what the person picks (`category`, in words as `label` / `shortLabel`) and the profile a source of that category is bound to (`profileKey`). */
export interface ProviderCategoryOption {
  category: IntegrationSourceType;
  label: string;
  shortLabel: string;
  profileKey: string;
}

/**
 * One communication pattern a client's REST API may follow (see provider-profile/api-styles.ts `API_STYLE`). Not a connector and not a catalog entry: a choice on the SAME source, made in the same
 * connection step. The web draws the choice and pre-fills the names from this — it keeps no copy of the conventions. `key` is the PUBLIC identifier of the style; an identifier a source was stored under
 * before it had one is a legacy alias that never leaves the API.
 */
export interface ApiStyleDescriptor {
  key: ApiStyle;
  label: string;
  description: string;
  /** The entity types a source of this style can supply. */
  entities: MappedEntityType[];
  /** The documented request and answer of this style; null for the CCB contract (its contract is the descriptor's own `contract`). */
  contract: ProviderContractDocs | null;
  /** What the connection test asks when the person names no endpoint: the endpoint, method and success statuses. Null: the profile's own. */
  connectionTest: { endpoint: string | null; method: 'GET' | 'HEAD' | 'POST'; expectedStatusCodes: number[] } | null;
  /** The header the API key travels in by default, and whether an access token may travel beside it as `Authorization: Bearer …`. Null: the profile's own. */
  auth: { apiKeyHeader: string; alsoBearer: boolean } | null;
  /**
   * The conventional table and field names per entity type (what the wizard pre-fills) — and so WHICH entity types this style reads as a table: only those appear here. Empty for the CCB contract, which has
   * none. An empty `orderBy` means the style sends no order for that entity type (a plain list), so none is asked of the person. The request each entity type is read with is NOT described here: it is the
   * engine's own definition, listed by `POST /integration-sources/preview-sync-requests`, so the wizard keeps no copy of how any provider is asked.
   */
  entityDefaults: Partial<Record<MappedEntityType, { table: string; idField: string; updatedAtField: string; parentIdField: string | null; orderBy: string }>>;
  /** Whether a webhook delivery is understood in this style. */
  webhook: boolean;
}

/** What the API gives the web for each profile. The web draws the catalog and the wizard from this alone — it keeps no provider definitions of its own. */
export interface ProviderProfileDescriptor {
  key: string;
  version: number;
  name: string;
  description: string;
  /** The System Category, as stored on the source (`sourceType`). */
  category: IntegrationSourceType;
  categoryLabel: string;
  categoryShortLabel: string;
  /** The key of the connector this profile is a system category of (`ProviderProfile.categoryOf`); null for a connector in its own right. The catalog draws ONE entry for the connector and reaches this profile through the connector's `categories`. */
  categoryOf: string | null;
  /** For a profile that HAS system categories: every one of them, in the order they are offered (PMS, EPMS, ERP, CRM, Other), each naming the profile a source of it is bound to — the profile itself included, for its own category. Empty otherwise. */
  categories: ProviderCategoryOption[];
  connector: ProfileConnector;
  status: ProfileStatus;
  statusLabel: string;
  statusNote: string | null;
  /** Can be configured, enabled and synchronized (`implemented` and `template`). */
  executable: boolean;
  logo: string;
  auth: { methods: ProfileAuthMethod[]; default: ProfileAuthMethod; apiKeyHeader: string | null };
  connectionTest: { endpoint: string | null; method: 'GET' | 'HEAD' | 'POST'; expectedStatusCodes: number[] };
  syncDirections: SyncDirection[];
  webhook: boolean;
  entities: ProviderProfileEntityDescriptor[];
  defaults: { entities: MappedEntityType[]; syncDirection: SyncDirection | null; syncFrequency: string | null };
  /** Null for a planned profile: nothing is called. */
  contract: ProviderContractDocs | null;
  /** The ways the system behind a source of this profile may answer (the CCB contract, a table API). Empty for a profile that does not run on the REST connector. */
  apiStyles: ApiStyleDescriptor[];
}

/** The profile summary every integration source response carries, so a card or a page needs no catalog lookup to say what a source is bound to, what kind of system it is connected to and whether it may run. */
export interface SourceProfileSummary {
  key: string | null;
  version: number | null;
  name: string;
  /** The system category of the SOURCE — its `sourceType`, not the profile's — so a source registered under the default profile with the type `pms` says "Property Management System", whichever provider key its row holds. */
  category: IntegrationSourceType | null;
  categoryLabel: string | null;
  status: ProfileStatus | null;
  statusLabel: string | null;
  executable: boolean;
  /** Why it cannot run, in a sentence; null when it can. */
  message: string | null;
  /** The source predates provider profiles and runs on version 1 of its provider (the original CCB contract). */
  legacy: boolean;
}
