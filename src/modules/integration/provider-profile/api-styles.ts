import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { ccbContractEntity } from './built-in-profiles';
import { ListEntityDefaults, listEntityDefinition } from './list-format';
import { TABLE_FORMAT_CONNECTION_TEST, TABLE_FORMAT_DEFAULTS, TABLE_FORMAT_ENTITY_TYPES, TABLE_FORMAT_KEY_HEADER, TableEntityDefaults, tableFormatDefinition } from './table-format';
import type { ProfileConnectionTest, ProfileEntityDefinition, ProviderProfile } from './provider-profile.types';

/**
 * API STYLES — the PROVIDER ADAPTER LAYER of the Generic REST connector, written as METADATA.
 *
 * CCB connects to a client-provided REST API. A provider profile (provider-profile.types.ts) says how a provider's own API is called and read; a source may also say which COMMUNICATION PATTERN the client's API
 * follows (`connectorSettings.apiStyle`). This file is the one place those patterns are described — by what they do, never by whose technology sits behind them. A style is DATA: which entity types it supplies,
 * how each one is READ (through the provider profile's own request, or as a table below the Base URL in one of the reusable request formats), what identifier the records carry, the test of the connection it
 * suggests and the header its key travels in. Everything that decides "what is asked for this entity type" — the request builder, the request preview, the connection test's defaults, the sync-contract
 * validation, the orchestrator, the descriptor the web draws from — asks THIS registry; none of them knows the name of a provider or of a style:
 *
 *   styleEntityDefinition(style, entityType, profile)  →  the request and the way the answer is read, for ONE entity type
 *
 * so a system that answers some entity types one way and others another (master data by the CCB contract, an inventory as plain lists) is a style that says so entity by entity, and a new provider is a new
 * entry here (or a profile) — never a branch in the engine. The reusable pieces are the FORMATS (`table-format.ts`, `list-format.ts`) and the profile's own definition (the CCB contract).
 */

/**
 * The communication pattern of the client's REST API — chosen on the SAME source, in the same connection step, as the Base URL and the authentication; it is not a connector and not a catalog entry. These are
 * the PUBLIC identifiers: the ones the API sends and accepts.
 *  - `ccb_contract` ("Generic REST API", the default, and what every source registered before styles existed is): one endpoint that takes the entity type as a parameter, `{ records, nextCursor, hasMore }`.
 *  - `table_based` ("Table-Based REST API"): one endpoint per collection, a bare array, offset paging, an operator in front of the value of a change filter. See provider-profile/table-format.ts.
 *  - `contract_and_tables` ("Custom API Contract"): ONE address for everything — communities, properties and units through the contract, the meter inventory as plain lists below it
 *    (`/master_meters`, `/sub_meters`), numeric ids throughout.
 */
export const API_STYLE = {
  CCB_CONTRACT: 'ccb_contract',
  TABLE_BASED: 'table_based',
  CONTRACT_AND_TABLES: 'contract_and_tables',
} as const;
export type ApiStyle = (typeof API_STYLE)[keyof typeof API_STYLE];

/**
 * Identifiers a style was STORED under before it had its neutral public one. Existing configurations keep working exactly as they did and are never rewritten (a source that stays on the same style keeps the
 * spelling it was stored with); the identifier is accepted wherever a style is named and understood as the style it always meant — but it is INTERNAL: it never appears in a response, a label or a message.
 */
export const LEGACY_API_STYLE_IDS: Readonly<Record<string, ApiStyle>> = { postgrest: API_STYLE.TABLE_BASED };

/**
 * How ONE entity type is read under a style:
 *  - `profile`  exactly as the provider profile the source is bound to says (the CCB Generic REST contract for every built-in profile);
 *  - `table`    as a table below the Base URL, in a reusable request format, under conventional names the source may override (its connector settings): `queryable` — the caller chooses fields, order and a
 *               change filter in the query — or `plain` — a list that takes only `limit` and `offset`.
 */
export type EntityRead =
  | { read: 'profile' }
  | { read: 'table'; format: 'queryable'; defaults: TableEntityDefaults }
  | { read: 'table'; format: 'plain'; defaults: ListEntityDefaults };

export interface ApiStyleSpec {
  /** The public identifier. */
  key: ApiStyle;
  /** The style in a few words, for the messages that name it ("The <name> style supplies …"). */
  name: string;
  /** What the client's API is, as a noun phrase ("A source whose system is <systemIs> supplies …"). */
  systemIs: string;
  /** What the wizard calls it, and what it says about it: the communication pattern, never a vendor or a technology. */
  label: string;
  description: string;
  /** `profile`: the style supplies — and reads exactly as the provider profile says — whatever that profile supplies. Otherwise: the entity types the style supplies, and how each is read. */
  entities: 'profile' | Partial<Record<MappedEntityType, EntityRead>>;
  /** What an identifier of the system looks like. `numeric`: every record is identified by a whole-number id, and so is the reference to its parent (`ResponseSelectors.idFormat`). Absent: any text or number. */
  identity?: 'numeric';
  /** What the connection test asks when the person names no endpoint. Null: the profile's own. */
  connectionTest: { endpoint: string; method: 'GET' | 'HEAD' | 'POST'; expectedStatusCodes: readonly number[] } | null;
  /** The header the API key travels in unless the source names another one, and whether an access token may travel beside it as `Authorization: Bearer …`. Null: the profile's own. */
  auth: { apiKeyHeader: string; alsoBearer: boolean } | null;
  /** The sentence that opens the documented contract of the entity types read as tables (the per-entity requests are generated from the definitions). Null: the generated one. */
  contractSummary: string | null;
  /** How the API lists the data it offers when its Base URL is asked (ONE GET, nothing appended): the name of the field that holds the list of entity types (`supportedEntities`). Absent: the style publishes no such list (a table-based API has no single address to ask) — its data types are added by hand. See discovery/entity-discovery.ts. */
  discovery?: { entitiesField: string };
}

const ENTITY_ORDER: readonly MappedEntityType[] = [MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY, MappedEntityType.UNIT, MappedEntityType.MASTER_METER, MappedEntityType.SUB_METER];

const ENTITY_WORDS: Readonly<Record<MappedEntityType, string>> = {
  [MappedEntityType.COMMUNITY]: 'communities',
  [MappedEntityType.PROPERTY]: 'properties',
  [MappedEntityType.UNIT]: 'units',
  [MappedEntityType.MASTER_METER]: 'master meters',
  [MappedEntityType.SUB_METER]: 'sub meters',
};

/** "a", "a and b", "a, b and c". */
function joinWords(words: readonly string[]): string {
  if (words.length <= 1) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/* ─────────────────────────────── the styles ─────────────────────────────── */

const CONTRACT_STYLE: ApiStyleSpec = {
  key: API_STYLE.CCB_CONTRACT,
  name: 'Generic REST API',
  systemIs: 'a Generic REST API',
  label: 'Generic REST API',
  description:
    'One address serves every entity type: CCB adds the entity type to the request (for example ?entityType=communities) and the answer is a page of records with a cursor — { records, nextCursor, hasMore }. Choose it for a custom API, a serverless function or any single endpoint.',
  entities: 'profile',
  connectionTest: null,
  auth: null,
  contractSummary: null,
  discovery: { entitiesField: 'supportedEntities' },
};

const TABLE_BASED_STYLE: ApiStyleSpec = {
  key: API_STYLE.TABLE_BASED,
  name: 'Table-Based REST API',
  systemIs: 'a Table-Based REST API',
  label: 'Table-Based REST API',
  description:
    'One endpoint per entity collection: the Base URL followed by the table name, a plain list as the answer, paged by limit and offset, with the order and a change filter written in the query. A single address that takes the entity type as a parameter is not table-based. CCB only reads (GET) — communities, properties, units and, when you choose them, master and sub meters (inventory only: a meter is never installed, assigned or replaced by a sync); it never writes to the system.',
  entities: Object.fromEntries(TABLE_FORMAT_ENTITY_TYPES.map((type): [MappedEntityType, EntityRead] => [type, { read: 'table', format: 'queryable', defaults: TABLE_FORMAT_DEFAULTS[type] as TableEntityDefaults }])),
  connectionTest: { endpoint: TABLE_FORMAT_CONNECTION_TEST.endpoint, method: TABLE_FORMAT_CONNECTION_TEST.method, expectedStatusCodes: TABLE_FORMAT_CONNECTION_TEST.expectedStatusCodes },
  auth: { apiKeyHeader: TABLE_FORMAT_KEY_HEADER, alsoBearer: true },
  contractSummary:
    'CCB reads each table with the request below, as plain GET requests, and expects a JSON list of rows. The table and field names are the conventional ones; if your system names them differently, change them under the entities. Use a READ-ONLY key.',
};

/** The conventional names of the meter lists: a master meter stands alone (it is not placed by a sync), a sub meter hangs on its master meter of the same source. */
const MASTER_METER_LIST: ListEntityDefaults = { table: 'master_meters', idField: 'id', updatedAtField: 'updated_at' };
const SUB_METER_LIST: ListEntityDefaults = { table: 'sub_meters', idField: 'id', updatedAtField: 'updated_at', parentIdField: 'master_meter_id' };

const CUSTOM_CONTRACT_STYLE: ApiStyleSpec = {
  key: API_STYLE.CONTRACT_AND_TABLES,
  name: 'Custom API Contract',
  systemIs: 'a Custom API Contract',
  label: 'Custom API Contract',
  description:
    'ONE address serves everything, with one connection and one key. Communities, properties and units are read with the entity type as a parameter of the address (?entityType=communities) and answered with a page of records and a cursor — { records, nextCursor, hasMore }. The meter inventory (master and sub meters) is read from lists below the same address ({Base URL}/master_meters, {Base URL}/sub_meters): a plain list, paged by limit and offset. Every identifier — each record’s own id and the id of its parent — is the system’s NUMERIC id; business codes and serial numbers stay ordinary fields. CCB only reads (GET).',
  entities: {
    [MappedEntityType.COMMUNITY]: { read: 'profile' },
    [MappedEntityType.PROPERTY]: { read: 'profile' },
    [MappedEntityType.UNIT]: { read: 'profile' },
    [MappedEntityType.MASTER_METER]: { read: 'table', format: 'plain', defaults: MASTER_METER_LIST },
    [MappedEntityType.SUB_METER]: { read: 'table', format: 'plain', defaults: SUB_METER_LIST },
  },
  identity: 'numeric',
  connectionTest: null,
  auth: { apiKeyHeader: 'apikey', alsoBearer: false },
  contractSummary:
    'CCB reads communities, properties and units with the contract request, and each meter list with a plain GET (limit and offset). Every id is the numeric id of the row, and every reference to a parent is the numeric id of the parent.',
  discovery: { entitiesField: 'supportedEntities' },
};

export const API_STYLES: readonly ApiStyleSpec[] = [CONTRACT_STYLE, TABLE_BASED_STYLE, CUSTOM_CONTRACT_STYLE];

/** The PUBLIC identifiers, in the order the styles are offered. */
export const API_STYLE_KEYS: readonly string[] = API_STYLES.map((style) => style.key);

/** Every identifier a request may name a style by: the public ones and the legacy aliases of configurations stored before they existed. */
export const ACCEPTED_API_STYLE_IDS: readonly string[] = [...API_STYLE_KEYS, ...Object.keys(LEGACY_API_STYLE_IDS)];

/** The public identifiers in words, for the message that refuses another: `"a", "b" or "c"`. A legacy alias is never named. */
export const API_STYLE_KEYS_TEXT: string = `${API_STYLE_KEYS.slice(0, -1).map((key) => `"${key}"`).join(', ')} or "${API_STYLE_KEYS[API_STYLE_KEYS.length - 1]}"`;

/** Whether this names a style — by its public identifier or by a legacy alias. */
export const isApiStyleKey = (value: unknown): value is string => typeof value === 'string' && ACCEPTED_API_STYLE_IDS.includes(value);

/** The public identifier of the style a value names — itself, or the style a legacy alias stands for; undefined for anything else. */
export function canonicalApiStyleId(value: unknown): ApiStyle | undefined {
  if (typeof value !== 'string') return undefined;
  if (API_STYLE_KEYS.includes(value)) return value as ApiStyle;
  return Object.prototype.hasOwnProperty.call(LEGACY_API_STYLE_IDS, value) ? LEGACY_API_STYLE_IDS[value] : undefined;
}

/** The style a source says it speaks: the one named (by either identifier), else the CCB contract — whatever else is stored (an unreadable value never breaks a running sync). */
export function apiStyleSpec(key: unknown): ApiStyleSpec {
  const id = canonicalApiStyleId(key);
  return API_STYLES.find((style) => style.key === id) ?? CONTRACT_STYLE;
}

/* ─────────────────────────────── what a style says about an entity type ─────────────────────────────── */

const PROFILE_READ: EntityRead = { read: 'profile' };

/** How an entity type is read under a style, whatever the provider profile (for a style that reads what the profile supplies, every entity type is a profile read). Undefined: the style does not supply it. */
export function readOf(style: ApiStyleSpec, entityType: MappedEntityType): EntityRead | undefined {
  if (style.entities === 'profile') return PROFILE_READ;
  return style.entities[entityType];
}

/** The same, for a source bound to a profile: a profile read of an entity type the profile does not supply is no read at all. With no profile (the original contract) the CCB contract supplies everything. */
export function entityRead(style: ApiStyleSpec, entityType: MappedEntityType, profile?: Pick<ProviderProfile, 'entities'>): EntityRead | undefined {
  const read = readOf(style, entityType);
  if (!read) return undefined;
  if (read.read === 'profile' && profile && profile.entities[entityType] === undefined) return undefined;
  return read;
}

/** The entity types a source of this style can supply, in the order a run processes them. */
export function suppliedEntityTypes(style: ApiStyleSpec, profile?: Pick<ProviderProfile, 'entities'>): MappedEntityType[] {
  return ENTITY_ORDER.filter((type) => entityRead(style, type, profile) !== undefined);
}

/** Whether the style reads this entity type as a table below the Base URL (and so gives it a table and fields). */
export function readsAsTable(style: ApiStyleSpec, entityType: MappedEntityType): boolean {
  return readOf(style, entityType)?.read === 'table';
}

/** Whether the style reads any entity type as a table. */
export function styleHasTables(style: ApiStyleSpec): boolean {
  return ENTITY_ORDER.some((type) => readsAsTable(style, type));
}

/** Whether the style reads EVERY entity type it supplies as a table (a table-based API): only then is the system asked for one address per entity type throughout. */
export function readsOnlyTables(style: ApiStyleSpec): boolean {
  const supplied = ENTITY_ORDER.filter((type) => readOf(style, type) !== undefined);
  return supplied.length > 0 && supplied.every((type) => readsAsTable(style, type));
}

/** The conventional names of an entity type the style reads as a table. */
export function tableDefaultsOf(style: ApiStyleSpec, entityType: MappedEntityType): TableEntityDefaults | ListEntityDefaults | undefined {
  const read = readOf(style, entityType);
  return read?.read === 'table' ? read.defaults : undefined;
}

/** Whether a webhook delivery of this entity type is understood: only for an entity type read through the provider profile — a table is read by schedule or by hand, it does not push records in a shape a handler reads. */
export function acceptsWebhook(style: ApiStyleSpec, entityType: MappedEntityType): boolean {
  return readOf(style, entityType)?.read === 'profile';
}

/** Whether a webhook delivery of ANY entity type is understood under this style. */
export function acceptsAnyWebhook(style: ApiStyleSpec): boolean {
  return ENTITY_ORDER.some((type) => acceptsWebhook(style, type));
}

/** The order an entity read as a table is paged in by default ('' when the format sends none, so none is asked of the person). */
export function tableDefaultOrder(read: Extract<EntityRead, { read: 'table' }>): string {
  return read.format === 'queryable' ? read.defaults.orderBy : '';
}

/* ─────────────────────────────── the request of an entity type ─────────────────────────────── */

/**
 * The request that fetches ONE entity type under a style, and how its answer is read — THE one place that is decided: for a sync, for a sync contract validation, for the request preview, for the connection
 * test's defaults and for the documentation the web draws from. `undefined`: the style (or the provider profile it reads through) does not supply the entity type. A fresh object for a table read; the profile's
 * own for a profile read — unless the style states an identity, which is laid over a COPY (the registry's definition is never changed).
 */
export function styleEntityDefinition(style: ApiStyleSpec, entityType: MappedEntityType, profile?: Pick<ProviderProfile, 'entities'>): ProfileEntityDefinition | undefined {
  const read = entityRead(style, entityType, profile);
  if (!read) return undefined;
  let definition: ProfileEntityDefinition;
  if (read.read === 'profile') definition = profile ? (profile.entities[entityType] as ProfileEntityDefinition) : ccbContractEntity();
  else definition = read.format === 'queryable' ? tableFormatDefinition(read.defaults) : listEntityDefinition(read.defaults);
  return style.identity === 'numeric' ? { ...definition, response: { ...definition.response, idFormat: 'numeric' } } : definition;
}

/** The entity types a style supplies, in words (for the messages that refuse another). */
export function suppliesText(style: ApiStyleSpec, profile?: Pick<ProviderProfile, 'entities'>): string {
  return joinWords(suppliedEntityTypes(style, profile).map((type) => ENTITY_WORDS[type]));
}

/** Why an entity type cannot be requested: the style does not supply it, or the provider profile it is read through does not. */
export function notSuppliedMessage(style: ApiStyleSpec, entityType: MappedEntityType, profile?: Pick<ProviderProfile, 'name' | 'entities'>): string {
  if (style.entities !== 'profile' && style.entities[entityType] === undefined) return `The ${style.name} style supplies ${suppliesText(style)} only, not ${entityType}.`;
  return `The provider profile "${profile?.name ?? ''}" does not supply ${entityType}.`;
}

/** Why a run cannot synchronize entity types that are not supplied, said for the whole list. */
export function notSuppliedSyncMessage(style: ApiStyleSpec, entityTypes: readonly MappedEntityType[], profile: Pick<ProviderProfile, 'name' | 'entities'>): string {
  const styleGap = style.entities !== 'profile' && entityTypes.some((type) => (style.entities as Partial<Record<MappedEntityType, EntityRead>>)[type] === undefined);
  return styleGap
    ? `A source whose system is ${style.systemIs} supplies ${suppliesText(style)} only, so ${entityTypes.join(', ')} cannot be synchronized.`
    : `The provider "${profile.name}" does not supply ${entityTypes.join(', ')}, so it cannot be synchronized.`;
}

/** What the connection test asks when the person names no endpoint: the style's own, else the profile's. */
export function connectionTestDefaults(style: ApiStyleSpec, profile?: Pick<ProviderProfile, 'connectionTest'> | null): ProfileConnectionTest {
  if (style.connectionTest) return { endpoint: style.connectionTest.endpoint, method: style.connectionTest.method, expectedStatusCodes: [...style.connectionTest.expectedStatusCodes] };
  return profile?.connectionTest ?? {};
}
