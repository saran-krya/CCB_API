import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { buildTestUrl } from '../connection-test/connection-test.config';
import { apiStyleSpec, entityRead, notSuppliedMessage, styleEntityDefinition } from '../provider-profile/api-styles';
import { applyConnectorSettings, ConnectorSettings } from '../provider-profile/connector-settings';
import { EntityFetchLimits, PaginationType, ParamSpec, ProfileEntityDefinition, ProviderProfile, TimeFormat } from '../provider-profile/provider-profile.types';

/**
 * The request a synchronization (or a sync contract validation) sends for one page of one entity type, built from the entity's definition in the provider profile the source is bound to — the one place
 * a profile becomes a request. Pure: nothing here touches the network (the one network primitive is `safeFetch`, which owns the SSRF guard), so every rule is testable on its own.
 *
 * With no profile the original CCB Generic REST contract is used, byte for byte what `GenericRestAdapter` has always sent:
 *   GET {Base URL}?entityType=<type>&pageSize=<n>[&cursor=<c>][&updatedSince=<iso>]
 */

export interface PageRequestInput {
  /** The source's Base URL, exactly as stored. A query string it carries is kept. */
  baseUrl: string;
  /** What `buildAuthHeaders` made of the source's connection — the only place credentials come from. */
  authHeaders: Record<string, string>;
  entityType: MappedEntityType;
  definition: ProfileEntityDefinition;
  pageSize: number;
  /** The opaque position the previous page ended at (empty / absent: the first page). */
  cursor?: string | null;
  updatedSince?: Date | null;
}

export interface PageRequest {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  /** A JSON document (POST only), present only when there is something to send. */
  body?: string;
  /** The request in words for a report — the method and the PATH, never the host and never a query string (which may carry a secret). */
  label: string;
}

/** What the paging position encoded in a cursor means for a page-number or offset provider. */
const POSITION = /^\d{1,9}$/;

/**
 * The entity definition a request is built from — THE one place an entity type's request is decided, for a sync, for a sync contract validation and for the connection test's defaults alike. It comes from the
 * API style the source says its system speaks (provider-profile/api-styles.ts: METADATA, which entity types the style supplies and how each is read — through the provider profile's own request, with no
 * profile the original CCB contract, or as a table in one of the reusable request formats), with the names this source uses laid over it. This function knows no provider and no style by name. A style or a
 * profile that does not supply the entity type cannot be asked for it.
 */
export function definitionFor(entityType: MappedEntityType, profile?: ProviderProfile, settings?: ConnectorSettings | null): ProfileEntityDefinition {
  // A source that saved API definitions of its own runs on THEM, as they stand: no API style and no per-entity connector setting is laid over a saved definition (api-definition/). A copy, so nothing a caller
  // does with the result can change what is stored or cached.
  if (profile?.sourceDefinitions) {
    const saved = profile.sourceDefinitions[entityType];
    if (!saved) throw new Error(`This source has no API definition for ${entityType}, so it cannot be requested.`);
    return JSON.parse(JSON.stringify(saved)) as ProfileEntityDefinition;
  }
  const style = apiStyleSpec(settings?.apiStyle);
  const definition = styleEntityDefinition(style, entityType, profile);
  if (!definition) throw new Error(notSuppliedMessage(style, entityType, profile));
  // The names this source uses (its tables and columns) laid over the definition; with no settings the definition is returned as it is.
  return applyConnectorSettings(definition, entityType, settings);
}

/** Whether an entity type can be fetched at all for a source with these settings under this profile: what its API style supplies, through the profile's own capability list where the style reads through it. */
export function entityAvailable(entityType: MappedEntityType, profile: ProviderProfile | undefined, settings?: ConnectorSettings | null): boolean {
  if (profile?.sourceDefinitions) return profile.sourceDefinitions[entityType] !== undefined;
  return entityRead(apiStyleSpec(settings?.apiStyle), entityType, profile) !== undefined;
}

/** A point in time as the provider writes it. */
export function formatTime(date: Date, format: TimeFormat = 'iso'): string | number {
  if (format === 'epoch_seconds') return Math.floor(date.getTime() / 1000);
  if (format === 'epoch_ms') return date.getTime();
  return date.toISOString();
}

/** The address of the entity's endpoint: the Base URL itself (its path, trailing slash and query untouched) when the definition has no path, otherwise the path joined BELOW the Base URL's own path
 *  with the Base URL's query string kept in front. The join is the connection test's own (`buildTestUrl`): it can never leave the host or climb out of the Base URL. */
function endpointUrl(baseUrl: string, path: string): URL {
  const base = new URL(baseUrl);
  if (path === '') return base;
  const root = new URL(base.href);
  root.search = '';
  const joined = buildTestUrl(root, path);
  if (!('value' in joined)) throw new Error(`The provider profile's path for this entity is not usable: ${joined.message}`);
  const url = joined.value;
  for (const [name, value] of base.searchParams) url.searchParams.append(name, value);
  return url;
}

/** The page number or offset a cursor stands for, for a provider that pages by number or by offset. */
function position(cursor: string | null | undefined, first: number): number {
  if (!cursor) return first;
  if (!POSITION.test(cursor)) throw new Error("The saved paging position does not fit this provider's paging.");
  return Number(cursor);
}

const hasContentType = (headers: Record<string, string>): boolean => Object.keys(headers).some((name) => name.toLowerCase() === 'content-type');

/** One parameter of the request, in the order the wire carries them. */
interface Param {
  spec: ParamSpec;
  query: string;
  body: string | number;
}

/**
 * What names WHAT is asked, the same for every page of an entity type: the constant parameters of the definition (`staticQuery`, `staticBody`) and the one that carries the entity type. Paging and the change
 * filter are not part of it. THE one place these are composed: a page request (`buildPageRequest`) and its preview (`previewRequest`) both come from here, so the preview can never describe a request the engine
 * does not send.
 */
function identifyingParams(definition: ProfileEntityDefinition, entityType: MappedEntityType): { query: Array<[string, string]>; body: Record<string, unknown> } {
  const query: Array<[string, string]> = Object.entries(definition.staticQuery ?? {});
  const body: Record<string, unknown> = { ...(definition.staticBody ?? {}) };
  const spec = definition.params.entityType;
  if (spec) {
    // the provider's own name for the entity type when the definition states one, else CCB's
    const value = definition.entityTypeValue ?? entityType;
    if (spec.in === 'body') body[spec.name] = value;
    else query.push([spec.name, value]);
  }
  return { query, body };
}

export function buildPageRequest(input: PageRequestInput): PageRequest {
  const { definition } = input;
  const url = endpointUrl(input.baseUrl, definition.path);
  const params: Param[] = [];
  const add = (spec: ParamSpec | undefined, query: string, body: string | number): void => {
    if (spec) params.push({ spec, query, body });
  };

  // What is asked (the constant parameters, then the entity type), then the rest in the order that is part of the contract with providers that care about it: pageSize, the paging position, updatedSince.
  const constant = identifyingParams(definition, input.entityType);
  add(definition.params.pageSize, String(input.pageSize), input.pageSize);
  const pagination = definition.pagination;
  if (pagination.type === 'cursor') {
    if (input.cursor) add(pagination.cursorParam, input.cursor, input.cursor);
  } else if (pagination.type === 'page') {
    const page = position(input.cursor, pagination.firstPage ?? 1);
    add(pagination.pageParam, String(page), page);
  } else if (pagination.type === 'offset') {
    const offset = position(input.cursor, 0);
    add(pagination.offsetParam, String(offset), offset);
  }
  if (input.updatedSince) {
    const value = formatTime(input.updatedSince, definition.params.updatedSince?.format);
    // The operator some providers keep inside the value (`updated_at=gte.<time>`) goes in front of a QUERY value only; a body field carries the bare time.
    add(definition.params.updatedSince, `${definition.params.updatedSince?.valuePrefix ?? ''}${String(value)}`, value);
  }

  const bodyFields: Record<string, unknown> = constant.body;
  for (const [name, value] of constant.query) url.searchParams.set(name, value);
  for (const { spec, query, body } of params) {
    if (spec.in === 'body') bodyFields[spec.name] = body;
    else url.searchParams.set(spec.name, query);
  }

  const method = definition.method;
  const headers = { ...input.authHeaders };
  // The constant, non-secret headers of the definition — never over a header the connection's own authentication already sets.
  for (const [name, value] of Object.entries(definition.staticHeaders ?? {})) {
    if (!Object.keys(headers).some((existing) => existing.toLowerCase() === name.toLowerCase())) headers[name] = value;
  }
  let body: string | undefined;
  if (method === 'POST' && Object.keys(bodyFields).length > 0) {
    body = JSON.stringify(bodyFields);
    if (!hasContentType(headers)) headers['Content-Type'] = 'application/json';
  }
  return { url: url.toString(), method, headers, ...(body !== undefined ? { body } : {}), label: `${method} ${url.pathname}` };
}

/** The request of one entity type as a person may be shown it BEFORE anything is sent — generated from the very definition the engine executes, never written out anywhere else. */
export interface RequestPreview {
  entityType: MappedEntityType;
  method: 'GET' | 'POST';
  /** The path below the Base URL; empty: the Base URL itself is called. */
  path: string;
  /** The query parameters that name what is asked (the constant ones, then the one that carries the entity type), in the order they travel. */
  query: Array<{ name: string; value: string }>;
  /** The JSON fields of a POST that name what is asked. */
  body?: Record<string, unknown>;
  /** The NAMES of the constant headers the definition sends beside the connection's own (never their values), when it has any. */
  headers?: string[];
  /** The request in words, with the Base URL as a placeholder: `GET {Base URL}?entityType=communities`, `GET {Base URL}/master_meters`. */
  text: string;
  /** How the list is paged, and whether it can be read incrementally — read from the same definition. */
  paging: PaginationType;
  incremental: boolean;
  /** What the source calls the entity type, and the page size and ceilings a run keeps to for it — present only when the definition states them (the same definition the engine executes). */
  displayName?: string;
  limits?: EntityFetchLimits;
}

/** A query value as it reads in words: URL-encoded, except where that only makes it harder to read (`*`, `,`, `:`). */
const readable = (value: string): string => encodeURIComponent(value).replace(/%2C/gi, ',').replace(/%3A/gi, ':');

/**
 * What a sync asks for an entity type, in words — from the same `identifyingParams` and the same path the page request is built from, so a preview and a request can never differ in what they name.
 * Paging parameters and the change filter are not listed: they say WHERE in the list and SINCE when, not WHAT is asked (`paging` and `incremental` say how the list is read).
 */
export function previewRequest(entityType: MappedEntityType, definition: ProfileEntityDefinition): RequestPreview {
  const { query, body } = identifyingParams(definition, entityType);
  const asked = query.map(([name, value]) => `${encodeURIComponent(name)}=${readable(value)}`).join('&');
  const hasBody = definition.method === 'POST' && Object.keys(body).length > 0;
  const headerNames = Object.keys(definition.staticHeaders ?? {});
  return {
    entityType,
    method: definition.method,
    path: definition.path,
    query: query.map(([name, value]) => ({ name, value })),
    ...(hasBody ? { body } : {}),
    ...(headerNames.length > 0 ? { headers: headerNames } : {}),
    text: `${definition.method} {Base URL}${definition.path}${asked ? `?${asked}` : ''}${hasBody ? ` ${JSON.stringify(body)}` : ''}`,
    paging: definition.pagination.type,
    incremental: Boolean(definition.params.updatedSince),
    ...(definition.displayName ? { displayName: definition.displayName } : {}),
    ...(definition.limits && Object.keys(definition.limits).length > 0 ? { limits: { ...definition.limits } } : {}),
  };
}

/** What `safeFetch` is given for a request: just the headers for a GET (as it has always been), plus the method and body for a POST. */
export function fetchInit(request: PageRequest): { headers: Record<string, string>; method?: 'POST'; body?: string } {
  if (request.method === 'GET') return { headers: request.headers };
  return { headers: request.headers, method: 'POST', ...(request.body !== undefined ? { body: request.body } : {}) };
}
