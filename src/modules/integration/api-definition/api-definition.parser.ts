import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { normalizeJsonPath } from '../provider-profile/json-path';
import { PROFILE_LIMITS } from '../provider-profile/provider-profile.constants';
import type { EntityFetchLimits, PaginationConfig, ParamSpec, ProfileEntityDefinition, ResponseSelectors, TimeFormat } from '../provider-profile/provider-profile.types';
import { CREDENTIAL_LIKE_NAME, validateEntityDefinition } from '../provider-profile/provider-profile.validation';
import { API_DEFINITION_LIMITS, API_DEFINITION_ORIGIN, ApiDefinitionMap, ApiDefinitionOrigin, ParsedApiDefinitions } from './api-definition.types';

/**
 * Shapes and checks what a client sends as an API definition — a document from the wizard, a request preview or a validation, an import — before anything is stored, previewed or run. A definition arrives as
 * JSON from a person's screen, so nothing is trusted: every key is on a short list (anything else is refused, never stored), every value has the type it must have, the sizes are bounded, and what is left is
 * handed to the very checks a registered provider profile passes (`validateEntityDefinition`: the path can never leave the Base URL, a parameter name is a name, a paging scheme can end, a selector is a path).
 * Credentials never belong in a definition — it is stored and shown in clear text — so a constant header, query parameter or body field that is NAMED like one is refused.
 *
 * Pure and total: it never throws and never touches the network or the database. It answers a definition, or the problems in words.
 */

const ENTITY_TYPES = new Set<string>(Object.values(MappedEntityType));
const ORIGINS: readonly string[] = Object.values(API_DEFINITION_ORIGIN);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

const TOP_KEYS = new Set(['method', 'path', 'staticQuery', 'staticHeaders', 'staticBody', 'orderParam', 'entityTypeValue', 'params', 'pagination', 'response', 'defaultFieldMapping', 'recordErrors', 'displayName', 'limits']);
const LIMIT_KEYS = new Set(['pageSize', 'maxPages', 'maxRecords']);
const PARAMS_KEYS = new Set(['entityType', 'pageSize', 'updatedSince']);
const PARAM_KEYS = new Set(['name', 'in', 'format', 'valuePrefix', 'filtersByField']);
const PAGINATION_KEYS: Record<string, ReadonlySet<string>> = {
  none: new Set(['type']),
  cursor: new Set(['type', 'cursorParam', 'nextCursorPath', 'hasMorePath']),
  page: new Set(['type', 'pageParam', 'firstPage', 'hasMorePath', 'totalPagesPath']),
  offset: new Set(['type', 'offsetParam', 'hasMorePath']),
};
const RESPONSE_KEYS = new Set([
  'recordsPath',
  'idPath',
  'updatedAtPath',
  'updatedAtFormat',
  'parentIdPath',
  'aliasIdPath',
  'idFormat',
  'fieldsPath',
  'keyStyle',
  'statusPath',
  'inactiveValues',
  'deletedAtPath',
]);
/**
 * Keys an older release saved in a definition and this one no longer has: a sub meter's `unitIdPath` / `propertyIdPath` (a meter provider's own idea of where a meter stands is not read any more — where a
 * meter stands is CCB's decision, made by Meter Asset Mapping). They are dropped silently when a stored or posted definition is read, so a configuration saved before they were removed stays valid and editable.
 */
const RETIRED_RESPONSE_KEYS: readonly string[] = ['unitIdPath', 'propertyIdPath'];
const OPTIONAL_PATH_KEYS = ['updatedAtPath', 'parentIdPath', 'aliasIdPath', 'statusPath', 'deletedAtPath'] as const;

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const firstUnknownKey = (raw: Record<string, unknown>, allowed: ReadonlySet<string>): string | undefined => Object.keys(raw).find((key) => !allowed.has(key));

/** Text that may be absent: absent, null or blank is `undefined`; text is trimmed; anything else is a problem. */
function optionalText(raw: unknown, label: string, problems: string[]): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    problems.push(`${label} must be text.`);
    return undefined;
  }
  const text = raw.trim();
  return text === '' ? undefined : text;
}

/** Text whose empty value means something (an empty path is "the answer itself"): absent is ''. */
function textOrEmpty(raw: unknown, label: string, problems: string[]): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    problems.push(`${label} must be text.`);
    return '';
  }
  return raw.trim();
}

/** A path into the answer, trimmed and written in the engine's own spelling: `$` (the root) and `$.records` are `''` and `records` — a definition may write either. */
const pathOrEmpty = (raw: unknown, label: string, problems: string[]): string => normalizeJsonPath(textOrEmpty(raw, label, problems));

/** An optional path, the same way: absent / blank is `undefined`. */
function optionalPath(raw: unknown, label: string, problems: string[]): string | undefined {
  const text = optionalText(raw, label, problems);
  return text === undefined ? undefined : normalizeJsonPath(text);
}

/** The page size and the ceilings of a run for the entity type: whole numbers inside the engine's own bounds (a source may state a LOWER limit, never a higher one). Nothing stated is `undefined`. */
function parseLimits(raw: unknown, at: string, problems: string[]): EntityFetchLimits | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    problems.push(`${at}: the limits must be an object.`);
    return undefined;
  }
  const record: Record<string, unknown> = raw;
  const unknown = firstUnknownKey(record, LIMIT_KEYS);
  if (unknown) problems.push(`${at}: unknown limit "${unknown.slice(0, 30)}": use pageSize, maxPages and maxRecords.`);
  const out: EntityFetchLimits = {};
  const read = (key: keyof EntityFetchLimits, label: string, max: number): void => {
    const value = record[key];
    if (value === undefined || value === null || value === '') return;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) problems.push(`${at}: ${label} is a whole number from 1 to ${max}.`);
    else out[key] = value;
  };
  read('pageSize', 'the page size', PROFILE_LIMITS.pageSizeMax);
  read('maxPages', 'the most pages', PROFILE_LIMITS.maxPagesPerEntity);
  read('maxRecords', 'the most records', PROFILE_LIMITS.maxRecordsPerEntity);
  return Object.keys(out).length > 0 ? out : undefined;
}

/** A map of name → value, as the editor's rows come: a row with no name is an empty row and is dropped; a number or a yes / no is written as text. */
function stringMap(raw: unknown, label: string, problems: string[], options: { credentialsRefused?: boolean } = {}): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    problems.push(`${label} must be an object of name → value.`);
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [rawName, value] of Object.entries(raw)) {
    const name = rawName.trim();
    if (name === '') continue;
    if (FORBIDDEN_KEYS.has(name)) {
      problems.push(`${label}: "${name}" is not a usable name.`);
      continue;
    }
    if (options.credentialsRefused && CREDENTIAL_LIKE_NAME.test(name)) {
      problems.push(`${label}: "${name.slice(0, 40)}" looks like a credential. Credentials belong to the connection's authentication (stored encrypted), not to an API definition.`);
      continue;
    }
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      problems.push(`${label}: the value of "${name.slice(0, 40)}" must be text.`);
      continue;
    }
    const text = String(value);
    if (text.length > PROFILE_LIMITS.staticValueMaxLength || CONTROL.test(text)) {
      problems.push(`${label}: the value of "${name.slice(0, 40)}" must be plain text of at most ${PROFILE_LIMITS.staticValueMaxLength} characters.`);
      continue;
    }
    out[name] = text;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function jsonDepth(value: unknown): number {
  if (Array.isArray(value)) return 1 + value.reduce<number>((deepest, item) => Math.max(deepest, jsonDepth(item)), 0);
  if (isPlainObject(value)) return 1 + Object.values(value).reduce<number>((deepest, item) => Math.max(deepest, jsonDepth(item)), 0);
  return 0;
}

function staticBodyOf(raw: unknown, at: string, problems: string[]): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    problems.push(`${at}: the static body must be an object.`);
    return undefined;
  }
  if (Object.keys(raw).length === 0) return undefined;
  for (const name of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(name)) problems.push(`${at}: "${name}" is not a usable body field.`);
    else if (CREDENTIAL_LIKE_NAME.test(name)) problems.push(`${at}: the body field "${name.slice(0, 40)}" looks like a credential. Credentials belong to the connection's authentication (stored encrypted), not to an API definition.`);
  }
  let serialized = '';
  try {
    serialized = JSON.stringify(raw);
  } catch {
    problems.push(`${at}: the static body is not JSON.`);
    return undefined;
  }
  if (serialized.length > API_DEFINITION_LIMITS.bodyMaxLength || jsonDepth(raw) > API_DEFINITION_LIMITS.bodyMaxDepth) {
    problems.push(`${at}: the static body is too large or too deeply nested (at most ${API_DEFINITION_LIMITS.bodyMaxLength} characters and ${API_DEFINITION_LIMITS.bodyMaxDepth} levels).`);
  }
  return JSON.parse(serialized) as Record<string, unknown>;
}

/** One parameter: its name on the wire, where it travels (the query unless it says body) and — for a time — its format, operator prefix and whether the parameter is named after the field. A parameter with no name is not used. */
function parseParam(label: string, raw: unknown, problems: string[]): ParamSpec | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    problems.push(`${label} must be an object with a "name".`);
    return undefined;
  }
  const unknown = firstUnknownKey(raw, PARAM_KEYS);
  if (unknown) problems.push(`${label}: unknown setting "${unknown.slice(0, 30)}".`);
  const name = optionalText(raw.name, `${label}: the name`, problems);
  if (name === undefined) return undefined;
  const spec: ParamSpec = { name };
  const placement = optionalText(raw.in, `${label}: where it travels`, problems);
  if (placement === 'body') spec.in = 'body';
  else if (placement !== undefined && placement !== 'query') problems.push(`${label}: a parameter goes in the "query" or the "body".`);
  const format = optionalText(raw.format, `${label}: the time format`, problems);
  if (format !== undefined) spec.format = format as TimeFormat;
  const valuePrefix = optionalText(raw.valuePrefix, `${label}: the value prefix`, problems);
  if (valuePrefix !== undefined) spec.valuePrefix = valuePrefix;
  if (raw.filtersByField !== undefined && raw.filtersByField !== null) {
    if (typeof raw.filtersByField === 'boolean') {
      if (raw.filtersByField) spec.filtersByField = true;
    } else problems.push(`${label}: filtersByField is true or false.`);
  }
  return spec;
}

/** The paging scheme. A cursor scheme needs the parameter that carries the cursor and where the answer names the next one; a page or offset scheme needs its parameter. */
function parsePagination(raw: unknown, at: string, problems: string[]): PaginationConfig {
  if (raw === undefined || raw === null) return { type: 'none' };
  if (!isPlainObject(raw) || typeof raw.type !== 'string') {
    problems.push(`${at}: pagination needs a type: none, cursor, page or offset.`);
    return { type: 'none' };
  }
  const allowed = Object.prototype.hasOwnProperty.call(PAGINATION_KEYS, raw.type) ? PAGINATION_KEYS[raw.type] : undefined;
  if (!allowed) {
    problems.push(`${at}: unknown paging type "${raw.type.slice(0, 30)}": use none, cursor, page or offset.`);
    return { type: 'none' };
  }
  const unknown = firstUnknownKey(raw, allowed);
  if (unknown) problems.push(`${at}: paging type "${raw.type}" takes no "${unknown.slice(0, 30)}".`);
  const hasMorePath = optionalPath(raw.hasMorePath, `${at}: the has-more path`, problems);
  switch (raw.type) {
    case 'cursor': {
      const cursorParam = parseParam(`${at}: the cursor parameter`, raw.cursorParam, problems);
      const nextCursorPath = optionalPath(raw.nextCursorPath, `${at}: the next-cursor path`, problems);
      if (!cursorParam) problems.push(`${at}: cursor paging needs the name of the parameter that carries the cursor.`);
      if (nextCursorPath === undefined) problems.push(`${at}: cursor paging needs the path where the answer names the next cursor.`);
      return { type: 'cursor', cursorParam: cursorParam ?? { name: 'cursor' }, nextCursorPath: nextCursorPath ?? '', ...(hasMorePath !== undefined ? { hasMorePath } : {}) };
    }
    case 'page': {
      const pageParam = parseParam(`${at}: the page parameter`, raw.pageParam, problems);
      if (!pageParam) problems.push(`${at}: page paging needs the name of the page-number parameter.`);
      let firstPage: number | undefined;
      if (raw.firstPage !== undefined && raw.firstPage !== null && raw.firstPage !== '') {
        if (typeof raw.firstPage === 'number') firstPage = raw.firstPage;
        else problems.push(`${at}: the first page is 0 or 1.`);
      }
      // where the answer states how many pages there are in all (the list then ends at the last of them)
      const totalPagesPath = optionalPath(raw.totalPagesPath, `${at}: the total-pages path`, problems);
      return {
        type: 'page',
        pageParam: pageParam ?? { name: 'page' },
        ...(firstPage !== undefined ? { firstPage } : {}),
        ...(hasMorePath !== undefined ? { hasMorePath } : {}),
        ...(totalPagesPath !== undefined ? { totalPagesPath } : {}),
      };
    }
    case 'offset': {
      const offsetParam = parseParam(`${at}: the offset parameter`, raw.offsetParam, problems);
      if (!offsetParam) problems.push(`${at}: offset paging needs the name of the offset parameter.`);
      return { type: 'offset', offsetParam: offsetParam ?? { name: 'offset' }, ...(hasMorePath !== undefined ? { hasMorePath } : {}) };
    }
    default:
      return { type: 'none' };
  }
}

/** Where in the answer things are: the list of records, each record's id and — optionally — its change time, parent, fields, status and deletion marker. */
function parseResponse(raw: unknown, at: string, problems: string[]): ResponseSelectors {
  if (!isPlainObject(raw)) {
    problems.push(`${at}: the response settings are missing: say where the records and their ids are in the answer.`);
    return { recordsPath: '', idPath: '', fieldsPath: '' };
  }
  // a key an older release saved and this one no longer has is ignored (never stored again), not refused
  const unknown = firstUnknownKey(Object.fromEntries(Object.entries(raw).filter(([key]) => !RETIRED_RESPONSE_KEYS.includes(key))), RESPONSE_KEYS);
  if (unknown) problems.push(`${at}: unknown response setting "${unknown.slice(0, 30)}".`);
  const response: ResponseSelectors = {
    // `$` (the root) and the empty path both say "the answer itself is the list"; `$.records` is `records`
    recordsPath: pathOrEmpty(raw.recordsPath, `${at}: the records path`, problems),
    idPath: pathOrEmpty(raw.idPath, `${at}: the id path`, problems),
    fieldsPath: pathOrEmpty(raw.fieldsPath, `${at}: the fields path`, problems),
  };
  if (response.idPath === '') problems.push(`${at}: say where each record's id is (the id path).`);
  for (const key of OPTIONAL_PATH_KEYS) {
    const value = optionalPath(raw[key], `${at}: ${key}`, problems);
    if (value !== undefined) response[key] = value;
  }
  const updatedAtFormat = optionalText(raw.updatedAtFormat, `${at}: the change-time format`, problems);
  if (updatedAtFormat !== undefined) response.updatedAtFormat = updatedAtFormat as TimeFormat;
  const idFormat = optionalText(raw.idFormat, `${at}: the id format`, problems);
  if (idFormat !== undefined && idFormat !== 'any') response.idFormat = idFormat as 'numeric';
  const keyStyle = optionalText(raw.keyStyle, `${at}: the key style`, problems);
  if (keyStyle !== undefined) response.keyStyle = keyStyle as 'as_is' | 'snake_to_camel';
  if (raw.inactiveValues !== undefined && raw.inactiveValues !== null) {
    if (!Array.isArray(raw.inactiveValues) || raw.inactiveValues.some((value) => typeof value !== 'string')) problems.push(`${at}: the inactive values are a list of words.`);
    else {
      const words = (raw.inactiveValues as string[]).map((word) => word.trim()).filter((word) => word !== '');
      if (words.length > 0) response.inactiveValues = words;
    }
  }
  return response;
}

/**
 * ONE entity definition from what a client sent: the definition (the engine's `ProfileEntityDefinition`, normalized) or the problems, in words. Every problem names the entity type.
 */
export function parseEntityDefinition(entityType: string, raw: unknown): { definition: ProfileEntityDefinition | null; problems: string[] } {
  if (!ENTITY_TYPES.has(entityType)) return { definition: null, problems: [`"${entityType.slice(0, 40)}" is not an entity type CCB synchronizes.`] };
  const at = `entity "${entityType}"`;
  if (!isPlainObject(raw)) return { definition: null, problems: [`${at}: the definition must be an object.`] };

  const problems: string[] = [];
  const unknown = firstUnknownKey(raw, TOP_KEYS);
  if (unknown) problems.push(`${at}: unknown setting "${unknown.slice(0, 30)}".`);

  const method = raw.method === undefined || raw.method === null || raw.method === '' ? 'GET' : raw.method;
  if (method !== 'GET' && method !== 'POST') problems.push(`${at}: the method must be GET or POST.`);

  // a path is written below the Base URL: "master_meters" and "/master_meters" mean the same thing
  let path = textOrEmpty(raw.path, `${at}: the path`, problems);
  if (path !== '' && !path.startsWith('/')) path = `/${path}`;

  const staticQuery = stringMap(raw.staticQuery, `${at}: the constant query parameters`, problems, { credentialsRefused: true });
  const staticHeaders = stringMap(raw.staticHeaders, `${at}: the constant headers`, problems);
  const staticBody = staticBodyOf(raw.staticBody, at, problems);
  const orderParam = optionalText(raw.orderParam, `${at}: the order parameter`, problems);
  const entityTypeValue = optionalText(raw.entityTypeValue, `${at}: the entity name`, problems);
  const recordErrors = optionalText(raw.recordErrors, `${at}: what to do with an unreadable record`, problems);
  const defaultFieldMapping = stringMap(raw.defaultFieldMapping, `${at}: the default field mapping`, problems);
  const displayName = optionalText(raw.displayName, `${at}: the display name`, problems);
  const limits = parseLimits(raw.limits, at, problems);

  let params: ProfileEntityDefinition['params'] = {};
  if (raw.params !== undefined && raw.params !== null) {
    if (!isPlainObject(raw.params)) problems.push(`${at}: the parameters must be an object.`);
    else {
      const badParam = firstUnknownKey(raw.params, PARAMS_KEYS);
      if (badParam) problems.push(`${at}: unknown parameter "${badParam.slice(0, 30)}": use entityType, pageSize and updatedSince.`);
      const entityTypeParam = parseParam(`${at}: the entity-type parameter`, raw.params.entityType, problems);
      const pageSizeParam = parseParam(`${at}: the page-size parameter`, raw.params.pageSize, problems);
      const updatedSinceParam = parseParam(`${at}: the change-time parameter`, raw.params.updatedSince, problems);
      params = {
        ...(entityTypeParam ? { entityType: entityTypeParam } : {}),
        ...(pageSizeParam ? { pageSize: pageSizeParam } : {}),
        ...(updatedSinceParam ? { updatedSince: updatedSinceParam } : {}),
      };
    }
  }
  const pagination = parsePagination(raw.pagination, at, problems);
  const response = parseResponse(raw.response, at, problems);

  if (problems.length > 0) return { definition: null, problems };

  const definition: ProfileEntityDefinition = {
    method: method as 'GET' | 'POST',
    path,
    ...(staticQuery ? { staticQuery } : {}),
    ...(staticHeaders ? { staticHeaders } : {}),
    ...(staticBody ? { staticBody } : {}),
    ...(orderParam ? { orderParam } : {}),
    ...(entityTypeValue ? { entityTypeValue } : {}),
    params,
    pagination,
    response,
    ...(defaultFieldMapping ? { defaultFieldMapping } : {}),
    ...(recordErrors ? { recordErrors: recordErrors as 'abort' | 'collect' } : {}),
    ...(displayName ? { displayName } : {}),
    ...(limits ? { limits } : {}),
  };
  // the same checks every registered provider profile passes
  const deep = validateEntityDefinition(entityType, definition);
  if (deep.length > 0) return { definition: null, problems: deep };
  if (JSON.stringify(definition).length > API_DEFINITION_LIMITS.documentMaxLength) return { definition: null, problems: [`${at}: the definition is too large.`] };
  return { definition, problems: [] };
}

/**
 * The whole set a client sends — `[{ entityType, definition, origin? }]`, one per entity type — or every problem found, in words. An empty list is a valid set (no definitions of its own). Never throws.
 */
export function parseApiDefinitionSet(raw: unknown): ParsedApiDefinitions {
  if (!Array.isArray(raw)) return { ok: false, problems: ['The API definitions must be a list of { entityType, definition }.'] };
  if (raw.length > API_DEFINITION_LIMITS.entitiesMax) return { ok: false, problems: [`At most ${API_DEFINITION_LIMITS.entitiesMax} API definitions can be given: one for each entity type.`] };
  const problems: string[] = [];
  const definitions: ApiDefinitionMap = {};
  const origins: Partial<Record<MappedEntityType, ApiDefinitionOrigin>> = {};
  for (let index = 0; index < raw.length; index++) {
    const item: unknown = raw[index];
    if (!isPlainObject(item)) {
      problems.push(`API definition ${index + 1} must be an object with an entityType and a definition.`);
      continue;
    }
    const unknown = firstUnknownKey(item, new Set(['entityType', 'definition', 'origin']));
    if (unknown) {
      problems.push(`API definition ${index + 1}: unknown setting "${unknown.slice(0, 30)}".`);
      continue;
    }
    const entityType = typeof item.entityType === 'string' ? item.entityType : '';
    if (ENTITY_TYPES.has(entityType) && definitions[entityType as MappedEntityType] !== undefined) {
      problems.push(`${entityType} is defined twice.`);
      continue;
    }
    if (item.origin !== undefined && (typeof item.origin !== 'string' || !ORIGINS.includes(item.origin))) {
      problems.push(`API definition ${index + 1}: the origin is ${ORIGINS.join(', ')}.`);
      continue;
    }
    const parsed = parseEntityDefinition(entityType, item.definition);
    problems.push(...parsed.problems);
    if (parsed.definition) {
      definitions[entityType as MappedEntityType] = parsed.definition;
      origins[entityType as MappedEntityType] = (item.origin as ApiDefinitionOrigin | undefined) ?? API_DEFINITION_ORIGIN.CUSTOM;
    }
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, definitions, origins };
}
