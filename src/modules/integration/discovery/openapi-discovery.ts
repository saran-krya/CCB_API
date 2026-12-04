import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import type { ProfileEntityDefinition } from '../provider-profile/provider-profile.types';

/**
 * API DISCOVERY from an OpenAPI 3 / Swagger 2 document — pure: it reads a parsed JSON document and says what the DOCUMENT states. Nothing is fetched here, nothing is stored and nothing is applied: the
 * result is a starting point a person confirms (the integration metadata — a `ProfileEntityDefinition` per entity type — is still chosen by them), never a replacement for that choice.
 *
 * What it will and will not claim, by design:
 *  - It lists the collection endpoints (GET, no path parameter), the shape of what they answer (where the list is, the field names and types), the fields that look like an identifier and like a reference, and the
 *    paging and change-filter PARAMETERS THE DOCUMENT DECLARES — in the document's own spelling.
 *  - It never infers an undocumented behaviour. Where an answer names the next page of a cursor is not machine-readable in these documents, so a cursor is reported as declared but unconfirmed; a document that
 *    declares no paging parameter is reported as `unknown`, not as "unpaged"; an entity type is only SUGGESTED from the name of a path, and every such guess and every gap is listed under `unconfirmed`.
 *  - The document is untrusted input: references are followed only inside the document, one JSON-pointer step at a time, never through the prototype chain, and every walk is bounded.
 */

export const DISCOVERY_LIMITS = { maxEndpoints: 200, maxFields: 100, maxDepth: 8, maxRefHops: 12 } as const;

export interface DiscoveredField {
  name: string;
  /** The JSON type the document gives the field (`string`, `integer` …); null when it gives none. */
  type: string | null;
}

export type DiscoveredPaginationType = 'cursor' | 'page' | 'offset' | 'unknown';

export interface DiscoveredPagination {
  type: DiscoveredPaginationType;
  /** The parameters the document declares for it, in its own spelling (a page-size parameter included). */
  params: string[];
  /** Whether the document declares paging parameters at all. `false` means the document says NOTHING about paging — not that the endpoint is unpaged. */
  declared: boolean;
}

export interface DiscoveredEndpoint {
  path: string;
  method: 'GET';
  title: string | null;
  /** The entity type the NAME of the path suggests (communities, properties, units, master meters, sub meters); null when it suggests none. A guess by name only. */
  suggestedEntityType: MappedEntityType | null;
  /** Where the list of records is in the answer: `''` the answer itself, `data`, `data.items`; null when the document does not say. */
  recordsPath: string | null;
  fields: DiscoveredField[];
  /** Fields named like an identifier of the record itself (`id`, `uuid` …). Candidates — a person decides. */
  idCandidates: string[];
  /** Fields named like a reference to another record (`community_id`, `propertyId` …). Candidates — a person decides which is the parent. */
  referenceCandidates: string[];
  pagination: DiscoveredPagination;
  /** The query parameter the document declares for "changed since" (`updatedSince` …); null when it declares none. */
  incrementalParam: string | null;
  /** Parameters the endpoint REQUIRES: a list cannot be read without them. */
  requiredParams: string[];
  /** What the document does not say about this endpoint and a person must confirm. */
  unconfirmed: string[];
}

export interface DiscoveredDraft {
  /** The request and answer of the entity type as the integration metadata states them — the same shape a provider profile holds. */
  definition: ProfileEntityDefinition;
  /** What was not described and was left at a placeholder: confirm it before it is used. */
  unconfirmed: string[];
}

export interface DiscoveryResult {
  document: { format: 'openapi3' | 'swagger2'; title: string | null; version: string | null; basePath: string | null };
  endpoints: DiscoveredEndpoint[];
  /** A DRAFT of the integration metadata for each entity type a path name suggested: never applied, always to be confirmed. */
  draft: Partial<Record<MappedEntityType, DiscoveredDraft>>;
  notes: string[];
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const own = (object: Json, key: string): unknown => (Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined);
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** One `#/…` JSON pointer inside the document, step by step; undefined for anything that leaves the document or reaches into the prototype chain. */
function resolveRef(doc: Json, ref: unknown): unknown {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined;
  let node: unknown = doc;
  for (const raw of ref.slice(2).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (UNSAFE_KEYS.has(key) || !isObject(node)) return undefined;
    node = own(node, key);
  }
  return node;
}

/** Follows a chain of `$ref`s to the node it names (bounded: a loop ends in undefined). */
function deref(doc: Json, node: unknown): unknown {
  let current = node;
  for (let hop = 0; hop < DISCOVERY_LIMITS.maxRefHops; hop += 1) {
    if (isObject(current) && typeof current.$ref === 'string') {
      current = resolveRef(doc, current.$ref);
      continue;
    }
    return current;
  }
  return undefined;
}

/** The properties of an object schema, `allOf` parts merged, as the document names them. */
function propertiesOf(doc: Json, schema: unknown, depth = 0): Json {
  const node = deref(doc, schema);
  const out: Json = {};
  if (!isObject(node) || depth > DISCOVERY_LIMITS.maxDepth) return out;
  if (Array.isArray(node.allOf)) for (const part of node.allOf) Object.assign(out, propertiesOf(doc, part, depth + 1));
  if (isObject(node.properties)) {
    for (const [name, value] of Object.entries(node.properties)) if (!UNSAFE_KEYS.has(name)) out[name] = value;
  }
  return out;
}

const typeName = (doc: Json, schema: unknown): string | null => {
  const node = deref(doc, schema);
  if (!isObject(node)) return null;
  if (typeof node.type === 'string') return node.type;
  return isObject(node.properties) ? 'object' : null;
};

/** The names an answer commonly wraps its list in, most likely first. */
const LIST_WRAPPERS: readonly string[] = ['records', 'items', 'data', 'results', 'rows', 'value', 'entries'];

function listsIn(doc: Json, properties: Json): Array<{ name: string; items: unknown }> {
  const lists: Array<{ name: string; items: unknown }> = [];
  for (const [name, value] of Object.entries(properties)) {
    const node = deref(doc, value);
    if (isObject(node) && node.type === 'array') lists.push({ name, items: node.items });
  }
  return lists;
}

/** Where the list of records is, and the schema of one record: the answer itself, one named list at the top, or one under a wrapper (`data.items`). Anything more ambiguous is not guessed. */
function locateRecords(doc: Json, schema: unknown): { recordsPath: string | null; item: unknown; ambiguous: boolean } {
  const node = deref(doc, schema);
  if (!isObject(node)) return { recordsPath: null, item: undefined, ambiguous: false };
  if (node.type === 'array') return { recordsPath: '', item: node.items, ambiguous: false };
  const top = propertiesOf(doc, node);
  const lists = listsIn(doc, top);
  const preferred = lists.filter((list) => LIST_WRAPPERS.includes(list.name)).sort((a, b) => LIST_WRAPPERS.indexOf(a.name) - LIST_WRAPPERS.indexOf(b.name));
  if (lists.length === 1) return { recordsPath: lists[0].name, item: lists[0].items, ambiguous: false };
  if (preferred.length > 0) return { recordsPath: preferred[0].name, item: preferred[0].items, ambiguous: false };
  if (lists.length > 1) return { recordsPath: null, item: undefined, ambiguous: true };
  for (const wrapper of LIST_WRAPPERS) {
    const inner = deref(doc, top[wrapper]);
    if (!isObject(inner) || inner.type === 'array') continue;
    const nested = listsIn(doc, propertiesOf(doc, inner));
    if (nested.length === 1) return { recordsPath: `${wrapper}.${nested[0].name}`, item: nested[0].items, ambiguous: false };
  }
  return { recordsPath: null, item: undefined, ambiguous: false };
}

interface Parameter {
  name: string;
  in: string;
  required: boolean;
}

function parametersOf(doc: Json, pathItem: Json, operation: Json): Parameter[] {
  const raw = [...(Array.isArray(pathItem.parameters) ? pathItem.parameters : []), ...(Array.isArray(operation.parameters) ? operation.parameters : [])];
  const out: Parameter[] = [];
  for (const entry of raw) {
    const parameter = deref(doc, entry);
    if (isObject(parameter) && typeof parameter.name === 'string' && typeof parameter.in === 'string') out.push({ name: parameter.name, in: parameter.in, required: parameter.required === true });
  }
  return out;
}

/** The schema of the successful answer: the 200 (else any 2xx, else the default) response's JSON body. */
function successSchema(doc: Json, operation: Json, format: 'openapi3' | 'swagger2'): unknown {
  const responses = isObject(operation.responses) ? operation.responses : {};
  const key = ['200', '2XX', '201'].find((code) => own(responses, code) !== undefined) ?? Object.keys(responses).find((code) => /^2\d\d$/.test(code)) ?? (own(responses, 'default') !== undefined ? 'default' : undefined);
  const response = key === undefined ? undefined : deref(doc, own(responses, key));
  if (!isObject(response)) return undefined;
  if (format === 'swagger2') return response.schema;
  const content = isObject(response.content) ? response.content : {};
  const mediaType = Object.keys(content).find((type) => /json/i.test(type));
  const media = mediaType === undefined ? undefined : own(content, mediaType);
  return isObject(media) ? media.schema : undefined;
}

const PAGE_SIZE_NAMES = ['limit', 'pagesize', 'page_size', 'per_page', 'perpage', 'size', 'count', 'top', 'maxresults', 'max_results'];
const OFFSET_NAMES = ['offset', 'skip', 'start'];
const PAGE_NAMES = ['page', 'pagenumber', 'page_number', 'pageindex', 'page_index'];
const CURSOR_NAMES = ['cursor', 'after', 'next', 'pagetoken', 'page_token', 'continuationtoken', 'continuation_token', 'nexttoken', 'next_token', 'starting_after'];
const SINCE_NAMES = ['updatedsince', 'updated_since', 'modifiedsince', 'modified_since', 'changedsince', 'changed_since', 'since', 'updated_after', 'updatedafter', 'modified_after', 'modifiedafter', 'updated_at'];

const firstQuery = (parameters: Parameter[], names: readonly string[]): string | undefined => parameters.find((parameter) => parameter.in === 'query' && names.includes(parameter.name.toLowerCase()))?.name;

/** The paging the DOCUMENT declares: parameters only. Whether the answer then says where the next page is, is not in the document. */
function declaredPagination(parameters: Parameter[]): DiscoveredPagination {
  const size = firstQuery(parameters, PAGE_SIZE_NAMES);
  const cursor = firstQuery(parameters, CURSOR_NAMES);
  const offset = firstQuery(parameters, OFFSET_NAMES);
  const page = firstQuery(parameters, PAGE_NAMES);
  const withSize = (...names: Array<string | undefined>): string[] => [...names, size].filter((name): name is string => name !== undefined);
  if (cursor) return { type: 'cursor', params: withSize(cursor), declared: true };
  if (offset) return { type: 'offset', params: withSize(offset), declared: true };
  if (page) return { type: 'page', params: withSize(page), declared: true };
  return { type: 'unknown', params: withSize(), declared: false };
}

const ENTITY_BY_NAME: Readonly<Record<string, MappedEntityType>> = {
  communities: MappedEntityType.COMMUNITY,
  community: MappedEntityType.COMMUNITY,
  properties: MappedEntityType.PROPERTY,
  property: MappedEntityType.PROPERTY,
  units: MappedEntityType.UNIT,
  unit: MappedEntityType.UNIT,
  mastermeters: MappedEntityType.MASTER_METER,
  mastermeter: MappedEntityType.MASTER_METER,
  submeters: MappedEntityType.SUB_METER,
  submeter: MappedEntityType.SUB_METER,
};

function suggestEntity(path: string): MappedEntityType | null {
  const last = path.split('/').filter(Boolean).pop() ?? '';
  return ENTITY_BY_NAME[last.toLowerCase().replace(/[^a-z]/g, '')] ?? null;
}

const ID_NAMES = ['id', 'uuid', 'guid', 'key'];
const REFERENCE_NAME = /(_id|_uuid|Id|Uuid)$/;
/** What an entity type's parent is called, for the one reference candidate that names it (a guess by name, listed as unconfirmed). */
const PARENT_NOUN: Readonly<Partial<Record<MappedEntityType, string>>> = {
  [MappedEntityType.PROPERTY]: 'community',
  [MappedEntityType.UNIT]: 'property',
  [MappedEntityType.SUB_METER]: 'mastermeter',
};
const squash = (name: string): string => name.toLowerCase().replace(/[^a-z]/g, '');

function analyseEndpoint(doc: Json, format: 'openapi3' | 'swagger2', path: string, pathItem: Json, operation: Json): DiscoveredEndpoint {
  const parameters = parametersOf(doc, pathItem, operation);
  const schema = successSchema(doc, operation, format);
  const located = locateRecords(doc, schema);
  const itemProperties = located.recordsPath === null ? {} : propertiesOf(doc, located.item);
  const names = Object.keys(itemProperties).slice(0, DISCOVERY_LIMITS.maxFields);
  const fields = names.map((name) => ({ name, type: typeName(doc, itemProperties[name]) }));
  const idCandidates = names.filter((name) => ID_NAMES.includes(name.toLowerCase()));
  const referenceCandidates = names.filter((name) => REFERENCE_NAME.test(name) && !ID_NAMES.includes(name.toLowerCase()));
  const pagination = declaredPagination(parameters);
  const incrementalParam = firstQuery(parameters, SINCE_NAMES) ?? null;
  const requiredParams = parameters.filter((parameter) => parameter.required).map((parameter) => parameter.name);

  const unconfirmed: string[] = [];
  if (schema === undefined) unconfirmed.push('the shape of the answer (the document describes none)');
  else if (located.recordsPath === null) unconfirmed.push(located.ambiguous ? 'where the list of records is in the answer (the answer holds several lists)' : 'where the list of records is in the answer');
  if (!pagination.declared) unconfirmed.push('how the list is paged (the document declares no paging parameter)');
  else if (pagination.type === 'cursor') unconfirmed.push('where the answer names the next page (a cursor is declared; the document does not say where the next one is)');
  if (located.recordsPath !== null && idCandidates.length === 0) unconfirmed.push('which field is the id of a record');
  if (requiredParams.length > 0) unconfirmed.push(`required parameters (${requiredParams.join(', ')}): the list cannot be read without them`);

  return {
    path,
    method: 'GET',
    title: typeof operation.summary === 'string' ? operation.summary.slice(0, 120) : null,
    suggestedEntityType: suggestEntity(path),
    recordsPath: located.recordsPath,
    fields,
    idCandidates,
    referenceCandidates,
    pagination,
    incrementalParam,
    requiredParams,
    unconfirmed,
  };
}

/** The draft integration metadata of one endpoint, in the shape a provider profile holds. Only what the document stated is used; what it did not say is a placeholder, listed under `unconfirmed`. */
function draftOf(entityType: MappedEntityType, endpoint: DiscoveredEndpoint): DiscoveredDraft {
  const unconfirmed = [...endpoint.unconfirmed];
  // `params` is the paging parameter first, then the page-size one — or the page-size one alone when the document declares no paging
  const unpaged = endpoint.pagination.type === 'unknown';
  const pagingParam = unpaged ? undefined : endpoint.pagination.params[0];
  const pageSize = unpaged ? endpoint.pagination.params[0] : endpoint.pagination.params[1];
  // an offset and a page number are followed; a cursor is not drafted (where the answer names the next page is not in the document), so only the first page would be read until a person confirms it
  const pagination: ProfileEntityDefinition['pagination'] =
    endpoint.pagination.type === 'offset' && pagingParam
      ? { type: 'offset', offsetParam: { name: pagingParam } }
      : endpoint.pagination.type === 'page' && pagingParam
        ? { type: 'page', pageParam: { name: pagingParam } }
        : { type: 'none' };
  const noun = PARENT_NOUN[entityType];
  const parent = noun ? endpoint.referenceCandidates.find((name) => squash(name) === `${noun}id` || squash(name) === `${noun}uuid`) : undefined;
  if (noun && !parent) unconfirmed.push(`which field names the ${noun === 'mastermeter' ? 'master meter' : noun} of a record`);
  const definition: ProfileEntityDefinition = {
    method: 'GET',
    path: endpoint.path,
    params: {
      ...(pageSize ? { pageSize: { name: pageSize } } : {}),
      ...(endpoint.incrementalParam ? { updatedSince: { name: endpoint.incrementalParam, format: 'iso' as const } } : {}),
    },
    pagination,
    response: {
      recordsPath: endpoint.recordsPath ?? '',
      idPath: endpoint.idCandidates[0] ?? 'id',
      ...(parent ? { parentIdPath: parent } : {}),
      fieldsPath: '',
    },
  };
  return { definition, unconfirmed };
}

/** Reads a parsed document. `error`: it is not an OpenAPI 3 or Swagger 2 document (an answer that merely happens to be JSON). */
export function discoverFromDocument(input: unknown): DiscoveryResult | { error: string } {
  if (!isObject(input)) return { error: 'The answer is not an OpenAPI or Swagger document.' };
  const doc = input;
  const format: 'openapi3' | 'swagger2' | null = typeof doc.openapi === 'string' && doc.openapi.startsWith('3.') ? 'openapi3' : typeof doc.swagger === 'string' && doc.swagger.startsWith('2.') ? 'swagger2' : null;
  if (!format) return { error: 'The answer is JSON, but not an OpenAPI 3 or Swagger 2 document.' };
  if (!isObject(doc.paths)) return { error: 'The document lists no paths.' };

  const info = isObject(doc.info) ? doc.info : {};
  const servers = Array.isArray(doc.servers) && isObject(doc.servers[0]) ? doc.servers[0] : {};
  const serverPath = typeof servers.url === 'string' ? servers.url.replace(/^[a-z]+:\/\/[^/]*/i, '') : '';
  const basePath = format === 'swagger2' ? (typeof doc.basePath === 'string' ? doc.basePath : null) : serverPath !== '' ? serverPath : null;

  const endpoints: DiscoveredEndpoint[] = [];
  let skippedTemplated = 0;
  let truncated = false;
  for (const [path, pathItem] of Object.entries(doc.paths)) {
    if (!isObject(pathItem) || UNSAFE_KEYS.has(path) || !path.startsWith('/')) continue;
    const operation = own(pathItem, 'get');
    if (!isObject(operation)) continue;
    // a path with a parameter in it (`/units/{id}`) reads ONE record, not the list a synchronization pages through
    if (path.includes('{')) {
      skippedTemplated += 1;
      continue;
    }
    if (endpoints.length >= DISCOVERY_LIMITS.maxEndpoints) {
      truncated = true;
      break;
    }
    endpoints.push(analyseEndpoint(doc, format, path, pathItem, operation));
  }

  const draft: Partial<Record<MappedEntityType, DiscoveredDraft>> = {};
  for (const endpoint of endpoints) {
    const entityType = endpoint.suggestedEntityType;
    if (!entityType || endpoint.requiredParams.length > 0) continue;
    const candidate = draftOf(entityType, endpoint);
    const existing = draft[entityType];
    // two paths with the same name: the one the document describes better
    if (!existing || candidate.unconfirmed.length < existing.unconfirmed.length) draft[entityType] = candidate;
  }

  const notes = [
    'Only what the document states is reported. How an answer names the next page of a cursor, and how any provider behaves beyond its document, is never guessed: confirm it in the Sync Contract step, which reads a real page.',
    'The entity type of a path is suggested from its name alone; choose the entity types yourself.',
  ];
  if (basePath) notes.push(`The paths are relative to "${basePath}": if the Base URL you entered already ends with it, they are right as written.`);
  if (skippedTemplated > 0) notes.push(`${skippedTemplated} ${skippedTemplated === 1 ? 'path that reads' : 'paths that read'} one record (a path parameter) ${skippedTemplated === 1 ? 'was' : 'were'} left out: a synchronization reads lists.`);
  if (truncated) notes.push(`Only the first ${DISCOVERY_LIMITS.maxEndpoints} endpoints are listed.`);

  return {
    document: { format, title: typeof info.title === 'string' ? info.title.slice(0, 120) : null, version: typeof info.version === 'string' ? info.version.slice(0, 40) : null, basePath },
    endpoints,
    draft,
    notes,
  };
}
