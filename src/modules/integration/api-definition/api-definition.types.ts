import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import type { ProfileEntityDefinition, PaginationType, TimeFormat } from '../provider-profile/provider-profile.types';
import type { TransformCatalogEntry } from '../provider-profile/field-rules';

/**
 * API DEFINITIONS — what ONE integration source saves about how its client's REST API is called and read (docs/INTEGRATION_ENGINE.md, "API definitions"). The provider profile registry holds the patterns CCB
 * ships with; a definition is the source's OWN copy of the request and the answer of an entity type — method, path below the Base URL, constant query parameters, headers and body, the entity-type, paging and
 * change-time parameters and their names, where in the answer the records, ids, parents, change times, cursors and fields are — stored in the database, edited in the wizard and executed as it stands.
 *
 * A definition IS the engine's own request shape (`ProfileEntityDefinition`): there is no second description of a request for the screen to drift from. What a source saves is validated by exactly the rules a
 * registered profile passes (`validateEntityDefinition`), then loaded at run time over the profile the source is bound to (`withSourceDefinitions`): the sync, the sync contract validation and the request
 * preview all read the same saved definition through the same builder.
 */

/** The version of the stored JSON documents. Bumped only if the shape of a stored definition changes incompatibly. */
export const API_DEFINITION_FORMAT_VERSION = 1;

/** Where a saved definition came from — information for the screen, never behaviour. */
export const API_DEFINITION_ORIGIN = {
  /** Written by a person in the editor. */
  CUSTOM: 'custom',
  /** Started from a template (a pattern CCB ships), then edited or not. */
  TEMPLATE: 'template',
  /** Converted from the configuration the source had before it saved definitions of its own (its provider profile and API style). */
  CONVERTED: 'converted',
} as const;
export type ApiDefinitionOrigin = (typeof API_DEFINITION_ORIGIN)[keyof typeof API_DEFINITION_ORIGIN];

export const API_DEFINITION_LIMITS = {
  /** One definition per entity type CCB synchronizes. */
  entitiesMax: 5,
  /** The longest a stored definition may be, as JSON. */
  documentMaxLength: 20_000,
  /** The longest a constant POST body may be, as JSON, and how deep it may nest. */
  bodyMaxLength: 4_000,
  bodyMaxDepth: 4,
} as const;

/** One entity definition as a client sends it. `definition` is the engine's request shape (api-definition.parser.ts shapes and checks it). */
export interface ApiDefinitionInput {
  entityType: string;
  definition: unknown;
  origin?: string;
}

/** The definitions of a source, by entity type. */
export type ApiDefinitionMap = Partial<Record<MappedEntityType, ProfileEntityDefinition>>;

export type ParsedApiDefinitions =
  | { ok: true; definitions: ApiDefinitionMap; origins: Partial<Record<MappedEntityType, ApiDefinitionOrigin>> }
  | { ok: false; problems: string[] };

/** One saved (or derived) entity definition as the API tells it. */
export interface ApiDefinitionView {
  entityType: MappedEntityType;
  definition: ProfileEntityDefinition;
  origin: ApiDefinitionOrigin;
  /** How many times it has been saved (1 for the first). 0 for one that is only derived and not saved yet. */
  version: number;
  updatedAt: string | null;
}

/**
 * What a source's definitions are right now. `saved`: the source runs on them. `derived`: the source has saved none — it runs on its provider profile and API style as it always has — and these are what that
 * configuration comes to, offered for the editor to start from (saving them converts the source). `none`: nothing to show (a provider that does not run on the REST connector).
 */
export interface ApiDefinitionsView {
  mode: 'saved' | 'derived' | 'none';
  definitions: ApiDefinitionView[];
}

/* ─────────────────────────────── the vocabulary, for the screens ─────────────────────────────── */

export interface ApiDefinitionCcbField {
  key: string;
  label: string;
  /** A new record of the entity type cannot be created without it. */
  required: boolean;
  /** Reported beside the record and kept for review — never applied by a sync. */
  reported: boolean;
}

export interface ApiDefinitionEntityMetadata {
  entityType: MappedEntityType;
  label: string;
  /** The entity type a record of this one is created under (a property under a community), and the CCB field that holds it. */
  parentEntityType: MappedEntityType | null;
  ccbFields: ApiDefinitionCcbField[];
}

/** A pattern CCB ships, as a starting point: complete definitions the screen can load and the person then edits. Nothing about a template is remembered by a source that started from it. */
export interface ApiDefinitionTemplate {
  key: string;
  label: string;
  description: string;
  /** What the connection step may pre-fill with it: the header the key travels in and the connection test. Null: nothing. */
  auth: { apiKeyHeader: string; alsoBearer: boolean } | null;
  connectionTest: { endpoint: string | null; method: 'GET' | 'HEAD' | 'POST'; expectedStatusCodes: number[] } | null;
  definitions: ApiDefinitionMap;
}

export interface ApiDefinitionMetadata {
  formatVersion: number;
  methods: Array<'GET' | 'POST'>;
  placements: Array<'query' | 'body'>;
  timeFormats: TimeFormat[];
  paginationTypes: Array<{ type: PaginationType; label: string; description: string }>;
  keyStyles: Array<{ key: 'as_is' | 'snake_to_camel'; label: string; description: string }>;
  idFormats: Array<{ key: 'any' | 'numeric'; label: string; description: string }>;
  recordErrorPolicies: Array<{ key: 'abort' | 'collect'; label: string; description: string }>;
  /** The transformations and the value-map policies of a field rule. */
  transforms: readonly TransformCatalogEntry[];
  unmappedPolicies: Array<{ key: 'keep' | 'default' | 'null' | 'fail'; label: string }>;
  entityTypes: ApiDefinitionEntityMetadata[];
  limits: {
    pathMaxLength: number;
    staticParamsMax: number;
    staticHeadersMax: number;
    staticValueMaxLength: number;
    rulesPerEntityMax: number;
    transformsMax: number;
    valueMapEntriesMax: number;
    /** The most records one page may be asked for, the page size a run uses when none is stated, and the ceilings a definition's own limits may not exceed. */
    pageSizeMax: number;
    pageSizeDefault: number;
    maxPagesMax: number;
    maxRecordsMax: number;
    displayNameMax: number;
  };
  /** The key of the template a NEW source starts from: the provider's own default pattern. */
  defaultTemplateKey: string;
  /** The patterns CCB ships for the provider asked about, to start from. */
  templates: ApiDefinitionTemplate[];
}
