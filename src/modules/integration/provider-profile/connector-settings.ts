import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { API_STYLE, API_STYLE_KEYS_TEXT, ApiStyle, apiStyleSpec, canonicalApiStyleId, isApiStyleKey, readOf, styleHasTables, suppliesText } from './api-styles';
import { ProfileEntityDefinition } from './provider-profile.types';

// The API styles are METADATA (api-styles.ts); they are re-exported here because `ConnectorSettings.apiStyle` is where a source names one.
export { API_STYLE };
export type { ApiStyle };

/**
 * What ONE source may state about the shape of the system it reads, on top of its provider profile (`IntegrationSource.connectorSettings`). The profile says HOW a provider is called (its paths, its paging, the
 * operator it filters with); these settings say WHICH names that provider uses in this particular installation — the table behind each entity type, the column that is the id, the column that says when a row
 * changed, the column that points at the parent, the column that marks a row inactive or deleted — plus how the run behaves (page size, timeout, overlap, what to do with records that vanish).
 *
 * Names only: a setting can pick a different table or column; it can never name a host, a path outside the Base URL, a header or a credential. Everything is checked (`validateConnectorSettings`) before it is
 * stored and read tolerantly when a run uses it (`applyConnectorSettings`) — the profile's own value is used wherever a setting is absent or unusable.
 */

export const MISSING_RECORD_POLICY = {
  /** A record that was synced before and is no longer offered by a COMPLETE listing is archived in CCB (never deleted) — unless it is in use, in which case it is flagged for a person. */
  ARCHIVE: 'archive',
  /** Leave records alone when they vanish from the source. */
  IGNORE: 'ignore',
} as const;
export type MissingRecordPolicy = (typeof MISSING_RECORD_POLICY)[keyof typeof MISSING_RECORD_POLICY];

export interface EntityConnectorSettings {
  /** The table (collection) that holds this entity type: the path segment below the Base URL (`/<table>`). */
  table?: string;
  idField?: string;
  /** The field that says when a row last changed. An empty string turns incremental fetching off for the entity (it is read in full every time). */
  updatedAtField?: string;
  parentIdField?: string;
  /** The order rows are paged in, e.g. `id.asc`: sent in the parameter the entity's definition names (`ProfileEntityDefinition.orderParam`); an entity read with no such parameter ignores it. */
  orderBy?: string;
  statusField?: string;
  /** The values of `statusField` that mean "no longer in use at the source". Default: inactive, archived, disabled, deleted, closed, false. */
  inactiveValues?: string[];
  /** A timestamp column; a row with a value here was deleted at the source. */
  deletedAtField?: string;
  /**
   * LEGACY, no longer read. A parent is now resolved automatically (ParentResolutionService): this source's own mappings first, then every other enabled source's. A source saved while the parent-source
   * setting existed still carries these two keys; they are accepted and ignored so it stays valid and editable, and are dropped the next time its settings are saved from the wizard.
   */
  parentSourceId?: unknown;
  parentReference?: unknown;
}

export interface LifecycleSettings {
  missingRecords?: MissingRecordPolicy;
  /** Never archive more than this share (percent, 1-100) of an entity type's mapped records in one run; a bigger gap is held for a person instead. Default 25. */
  maxArchivePercent?: number;
}

export interface ConnectorSettings {
  /** How the remote system answers. Absent: the CCB Generic REST contract. */
  apiStyle?: ApiStyle;
  entities?: Partial<Record<MappedEntityType, EntityConnectorSettings>>;
  pageSize?: number;
  requestTimeoutMs?: number;
  /** Seconds the incremental window reaches back past the newest change already seen, so a row that changed while a page was being read is read again. Default 300. */
  overlapSeconds?: number;
  lifecycle?: LifecycleSettings;
}

export const CONNECTOR_SETTING_LIMITS = {
  pageSizeMin: 10,
  pageSizeMax: 500,
  timeoutMinMs: 1_000,
  timeoutMaxMs: 60_000,
  overlapMaxSeconds: 86_400,
  defaultOverlapSeconds: 300,
  defaultMaxArchivePercent: 25,
  inactiveValuesMax: 20,
} as const;

export const DEFAULT_INACTIVE_VALUES: readonly string[] = ['inactive', 'archived', 'disabled', 'deleted', 'closed', 'false'];

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const FIELD_PATH = /^[A-Za-z_][A-Za-z0-9_]{0,62}(\.[A-Za-z_][A-Za-z0-9_]{0,62}){0,4}$/;
const ORDER_BY = /^[A-Za-z_][A-Za-z0-9_]{0,62}(\.(asc|desc))?(\.(nullsfirst|nullslast))?(,[A-Za-z_][A-Za-z0-9_]{0,62}(\.(asc|desc))?(\.(nullsfirst|nullslast))?){0,3}$/;
const ENTITY_TYPES = new Set<string>(Object.values(MappedEntityType));

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** How the remote system answers: the API style the source names, otherwise the CCB contract — whatever else is stored (an unreadable value never breaks a running sync). */
export function effectiveApiStyle(settings: ConnectorSettings | null | undefined): ApiStyle {
  return apiStyleSpec(settings?.apiStyle).key;
}

/**
 * The connection of a source, with what its API style takes for granted filled in: a style that names the header its key travels in (a table API reads `apikey`) gives it to a source that sends its key and names no
 * header (the engine's own default, `X-API-Key`, would reach such a gateway as no key at all). A header the source names is always kept; any other method, and a style with no header of its own (the CCB contract),
 * are returned unchanged. A new object — the input is never modified.
 */
export function withStyleAuthDefaults<T extends { authType?: unknown; apiKeyHeader?: unknown }>(connection: T, settings: ConnectorSettings | null | undefined): T {
  const header = apiStyleSpec(settings?.apiStyle).auth?.apiKeyHeader;
  if (!header || connection.authType !== 'api_key') return connection;
  if (typeof connection.apiKeyHeader === 'string' && connection.apiKeyHeader.trim() !== '') return connection;
  return { ...connection, apiKeyHeader: header };
}

/**
 * The connector settings as they are STORED: a copy whose API style is written with its public identifier — except that a source which stays on the style it was stored with keeps the spelling it was stored
 * under (an identifier it was stored under before the style had a neutral one): nothing about an existing configuration changes unless the person changes the style. No style named, or one nobody knows (the
 * validator refuses it before anything is stored): the settings are returned as they are.
 */
export function withStoredApiStyle<T extends Record<string, unknown> | null | undefined>(incoming: T, stored: ConnectorSettings | null | undefined): T {
  if (!incoming || typeof incoming !== 'object' || incoming.apiStyle === undefined) return incoming;
  const named = canonicalApiStyleId(incoming.apiStyle);
  if (!named) return incoming;
  const storedSpelling = stored?.apiStyle !== undefined && canonicalApiStyleId(stored.apiStyle) === named ? stored.apiStyle : named;
  return { ...incoming, apiStyle: storedSpelling };
}

/** The connector settings as the API tells them: the API style by its PUBLIC identifier, whatever spelling it was stored under. A copy when it changes anything; the stored value is never touched. */
export function publicConnectorSettings<T extends object | null | undefined>(stored: T): T | null {
  if (!stored || typeof stored !== 'object') return stored ?? null;
  const named = (stored as { apiStyle?: unknown }).apiStyle;
  const id = canonicalApiStyleId(named);
  return id !== undefined && id !== named ? ({ ...stored, apiStyle: id } as T) : stored;
}

/** The per-entity settings that only mean something to an entity type READ AS A TABLE: where the table is and which of its fields carry the id, the change time, the parent and the order. */
const TABLE_ONLY = ['table', 'idField', 'updatedAtField', 'parentIdField', 'orderBy'] as const;

/** What is wrong with settings a caller wants to store, in words — undefined when they are acceptable (`undefined` / `null`: no settings, acceptable). */
export function validateConnectorSettings(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) return 'The connector settings must be an object.';
  const { apiStyle, entities, pageSize, requestTimeoutMs, overlapSeconds, lifecycle, ...others } = raw;
  const [unknownKey] = Object.keys(others);
  if (unknownKey) return `Unknown connector setting "${unknownKey.slice(0, 40)}".`;
  if (apiStyle !== undefined && !isApiStyleKey(apiStyle)) return `The API style must be ${API_STYLE_KEYS_TEXT}.`;
  const style = apiStyleSpec(apiStyle);

  if (pageSize !== undefined && !(Number.isInteger(pageSize) && (pageSize as number) >= CONNECTOR_SETTING_LIMITS.pageSizeMin && (pageSize as number) <= CONNECTOR_SETTING_LIMITS.pageSizeMax)) {
    return `The page size must be a whole number from ${CONNECTOR_SETTING_LIMITS.pageSizeMin} to ${CONNECTOR_SETTING_LIMITS.pageSizeMax}.`;
  }
  if (requestTimeoutMs !== undefined && !(Number.isInteger(requestTimeoutMs) && (requestTimeoutMs as number) >= CONNECTOR_SETTING_LIMITS.timeoutMinMs && (requestTimeoutMs as number) <= CONNECTOR_SETTING_LIMITS.timeoutMaxMs)) {
    return `The request timeout must be from ${CONNECTOR_SETTING_LIMITS.timeoutMinMs} to ${CONNECTOR_SETTING_LIMITS.timeoutMaxMs} milliseconds.`;
  }
  if (overlapSeconds !== undefined && !(Number.isInteger(overlapSeconds) && (overlapSeconds as number) >= 0 && (overlapSeconds as number) <= CONNECTOR_SETTING_LIMITS.overlapMaxSeconds)) {
    return `The incremental overlap must be a whole number of seconds from 0 to ${CONNECTOR_SETTING_LIMITS.overlapMaxSeconds}.`;
  }
  if (lifecycle !== undefined) {
    if (!isPlainObject(lifecycle)) return 'The lifecycle settings must be an object.';
    const { missingRecords, maxArchivePercent, ...rest } = lifecycle;
    const [unknownLifecycle] = Object.keys(rest);
    if (unknownLifecycle) return `Unknown lifecycle setting "${unknownLifecycle.slice(0, 40)}".`;
    if (missingRecords !== undefined && !Object.values(MISSING_RECORD_POLICY).includes(missingRecords as MissingRecordPolicy)) return 'The missing-record policy must be "archive" or "ignore".';
    if (maxArchivePercent !== undefined && !(Number.isInteger(maxArchivePercent) && (maxArchivePercent as number) >= 1 && (maxArchivePercent as number) <= 100)) return 'The archive limit must be a whole number from 1 to 100 percent.';
  }
  if (entities !== undefined) {
    if (!isPlainObject(entities)) return 'The per-entity settings must be an object of entity type → settings.';
    for (const [type, settings] of Object.entries(entities)) {
      if (!ENTITY_TYPES.has(type)) return `"${type.slice(0, 40)}" is not an entity type CCB synchronizes.`;
      if (!isPlainObject(settings)) return `The settings for ${type} must be an object.`;
      // `parentSourceId` and `parentReference` are LEGACY keys (a parent is resolved automatically now): taken apart here so a source saved with them stays valid, never checked, never used.
      const { table, idField, updatedAtField, parentIdField, orderBy, statusField, inactiveValues, deletedAtField, parentSourceId: _legacyParentSource, parentReference: _legacyParentReference, ...extra } = settings;
      void _legacyParentSource;
      void _legacyParentReference;
      const [unknownEntityKey] = Object.keys(extra);
      if (unknownEntityKey) return `Unknown setting "${unknownEntityKey.slice(0, 40)}" for ${type}.`;
      // A table, an id field, a change-time field, a parent field and an order name things of an entity type READ AS A TABLE; where it is read through the CCB contract (whose records carry their own id, time
      // and parent) they would do nothing. Which entity types are read as tables is the API style's metadata (api-styles.ts), not a rule of this file.
      const read = readOf(style, type as MappedEntityType);
      const tableOnly = TABLE_ONLY.find((name) => settings[name] !== undefined);
      if (tableOnly && read?.read !== 'table') {
        return styleHasTables(style) ? `The ${tableOnly} setting for ${type} does not apply: under the ${style.name} style ${type} are not read as a table.` : `The ${tableOnly} setting for ${type} only applies to the Table-Based REST API style.`;
      }
      if (!read) return `The ${style.name} style supplies ${suppliesText(style)} only, not ${type}.`;
      if (table !== undefined && !(typeof table === 'string' && IDENTIFIER.test(table))) return `The table name for ${type} may contain only letters, digits and underscores.`;
      for (const [label, value] of [['id column', idField], ['parent column', parentIdField], ['status column', statusField], ['deleted-at column', deletedAtField]] as const) {
        if (value !== undefined && !(typeof value === 'string' && FIELD_PATH.test(value))) return `The ${label} for ${type} may contain only letters, digits, underscores and dots.`;
      }
      if (updatedAtField !== undefined && !(typeof updatedAtField === 'string' && (updatedAtField === '' || FIELD_PATH.test(updatedAtField)))) return `The updated-at column for ${type} may contain only letters, digits, underscores and dots (or be empty).`;
      if (orderBy !== undefined && !(typeof orderBy === 'string' && ORDER_BY.test(orderBy))) return `The order for ${type} must look like "id.asc" or "updated_at.asc,id.asc".`;
      if (inactiveValues !== undefined) {
        if (!Array.isArray(inactiveValues) || inactiveValues.length > CONNECTOR_SETTING_LIMITS.inactiveValuesMax || inactiveValues.some((v) => typeof v !== 'string' || v.trim() === '' || v.length > 40)) {
          return `The inactive values for ${type} must be a short list of words.`;
        }
      }
    }
  }
  return undefined;
}

/** The settings of one entity type, or an empty object. */
export function entitySettings(settings: ConnectorSettings | null | undefined, entityType: MappedEntityType): EntityConnectorSettings {
  const own = settings?.entities?.[entityType];
  return isPlainObject(own) ? (own as EntityConnectorSettings) : {};
}

/**
 * The entity definition a run uses: the profile's, with this source's names laid over it. A new object — the registry's definition is never changed. A setting that is absent, or does not pass the same
 * pattern the validator applies, is ignored (a stored value that a later release no longer accepts must not break a running sync).
 */
export function applyConnectorSettings(definition: ProfileEntityDefinition, entityType: MappedEntityType, settings: ConnectorSettings | null | undefined): ProfileEntityDefinition {
  const own = entitySettings(settings, entityType);
  if (Object.keys(own).length === 0) return definition;
  const next: ProfileEntityDefinition = {
    ...definition,
    params: { ...definition.params },
    response: { ...definition.response },
    staticQuery: { ...(definition.staticQuery ?? {}) },
  };
  if (typeof own.table === 'string' && IDENTIFIER.test(own.table) && definition.path !== '') next.path = `/${own.table}`;
  if (typeof own.idField === 'string' && FIELD_PATH.test(own.idField)) next.response.idPath = own.idField;
  if (typeof own.parentIdField === 'string' && FIELD_PATH.test(own.parentIdField)) next.response.parentIdPath = own.parentIdField;
  if (typeof own.statusField === 'string' && FIELD_PATH.test(own.statusField)) next.response.statusPath = own.statusField;
  if (Array.isArray(own.inactiveValues)) next.response.inactiveValues = own.inactiveValues.filter((v) => typeof v === 'string' && v.trim() !== '').map((v) => v.trim().toLowerCase());
  if (typeof own.deletedAtField === 'string' && FIELD_PATH.test(own.deletedAtField)) next.response.deletedAtPath = own.deletedAtField;
  // an order is sent in the parameter the DEFINITION names; an entity read with none (the contract) has no use for one
  if (typeof own.orderBy === 'string' && ORDER_BY.test(own.orderBy) && definition.orderParam) next.staticQuery = { ...next.staticQuery, [definition.orderParam]: own.orderBy };
  if (typeof own.updatedAtField === 'string') {
    if (own.updatedAtField === '') {
      // No change-time field: nothing to filter on, so the entity is read in full every time.
      delete next.response.updatedAtPath;
      delete next.params.updatedSince;
    } else if (FIELD_PATH.test(own.updatedAtField)) {
      next.response.updatedAtPath = own.updatedAtField;
      // Where the definition says the parameter IS the field it filters (`filtersByField`) it follows the field; a provider that names its own parameter keeps it.
      if (next.params.updatedSince?.filtersByField) next.params.updatedSince = { ...next.params.updatedSince, name: own.updatedAtField };
    }
  }
  return next;
}

/** The page size a run asks for: the setting when it is valid, else the engine's own. */
export function effectivePageSize(settings: ConnectorSettings | null | undefined, fallback: number): number {
  const size = settings?.pageSize;
  return Number.isInteger(size) && (size as number) >= CONNECTOR_SETTING_LIMITS.pageSizeMin && (size as number) <= CONNECTOR_SETTING_LIMITS.pageSizeMax ? (size as number) : fallback;
}

export function effectiveTimeoutMs(settings: ConnectorSettings | null | undefined, fallback: number): number {
  const ms = settings?.requestTimeoutMs;
  return Number.isInteger(ms) && (ms as number) >= CONNECTOR_SETTING_LIMITS.timeoutMinMs && (ms as number) <= CONNECTOR_SETTING_LIMITS.timeoutMaxMs ? (ms as number) : fallback;
}

export function effectiveOverlapMs(settings: ConnectorSettings | null | undefined): number {
  const seconds = settings?.overlapSeconds;
  const value = Number.isInteger(seconds) && (seconds as number) >= 0 && (seconds as number) <= CONNECTOR_SETTING_LIMITS.overlapMaxSeconds ? (seconds as number) : CONNECTOR_SETTING_LIMITS.defaultOverlapSeconds;
  return value * 1000;
}

export function effectiveMissingPolicy(settings: ConnectorSettings | null | undefined): MissingRecordPolicy {
  return settings?.lifecycle?.missingRecords === MISSING_RECORD_POLICY.IGNORE ? MISSING_RECORD_POLICY.IGNORE : MISSING_RECORD_POLICY.ARCHIVE;
}

export function effectiveMaxArchivePercent(settings: ConnectorSettings | null | undefined): number {
  const percent = settings?.lifecycle?.maxArchivePercent;
  return Number.isInteger(percent) && (percent as number) >= 1 && (percent as number) <= 100 ? (percent as number) : CONNECTOR_SETTING_LIMITS.defaultMaxArchivePercent;
}
