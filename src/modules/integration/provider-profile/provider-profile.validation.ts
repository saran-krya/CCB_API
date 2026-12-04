import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { buildTestUrl } from '../connection-test/connection-test.config';
import { FORBIDDEN_TEST_HEADERS } from '../connection-test/connection-test.constants';
import { OWNABLE_FIELDS_BY_ENTITY, SYNC_DIRECTION } from '../integration.constants';
import { isValidJsonPath } from './json-path';
import { PROFILE_LIMITS, PROVIDER_KEY_PATTERN } from './provider-profile.constants';
import { PROFILE_AUTH_METHODS, PROFILE_CONNECTOR, PROFILE_STATUS, ParamSpec, ProfileEntityDefinition, ProviderProfile } from './provider-profile.types';

/**
 * The checks every profile passes before the registry will hold it. A profile is DATA that decides what request the engine sends and how it reads the answer, so a mistake in one (a path that
 * climbs out of the Base URL, a selector that reaches into the prototype chain, a paging scheme that cannot end) is refused when the registry is built — at start-up, with the profile named —
 * never discovered in the middle of a sync.
 */

const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const ENTITY_TYPES = new Set<string>(Object.values(MappedEntityType));
const DIRECTIONS = new Set<string>(Object.values(SYNC_DIRECTION));
const EXECUTABLE_STATUSES = new Set<string>([PROFILE_STATUS.IMPLEMENTED, PROFILE_STATUS.TEMPLATE]);

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
/** Printable ASCII and a tab: no line break, so a value can never end a header and start another. */
const HEADER_VALUE = /^[\t -~]*$/;
/** The name an entity type is sent under when the provider spells it its own way. */
const ENTITY_TYPE_VALUE = /^[A-Za-z0-9_.-]{1,64}$/;
/**
 * A name that looks like a credential. A definition is stored and shown in clear text; credentials belong to the connection's authentication (stored encrypted), so a header, a query parameter or a body field
 * that names one is refused wherever a definition is saved by a person.
 */
export const CREDENTIAL_LIKE_NAME = /(authori[sz]ation|cookie|token|secret|passw(or)?d|credential|api[-_]?key|apikey|session|signature|bearer)/i;

/** What is wrong with the constant headers of an entity definition, in words — undefined when they are acceptable. */
export function validateStaticHeaders(headers: unknown): string | undefined {
  if (!isPlainObject(headers)) return 'the static headers must be an object of name → value.';
  const entries = Object.entries(headers);
  if (entries.length > PROFILE_LIMITS.staticHeadersMax) return `too many static headers (at most ${PROFILE_LIMITS.staticHeadersMax}).`;
  const seen = new Set<string>();
  for (const [name, value] of entries) {
    if (!HEADER_NAME.test(name)) return `"${name.slice(0, 40)}" is not a valid header name.`;
    const lower = name.toLowerCase();
    if (FORBIDDEN_TEST_HEADERS.has(lower)) return `the ${name} header is set by CCB and cannot be given.`;
    if (CREDENTIAL_LIKE_NAME.test(name)) return `the ${name} header looks like a credential. Credentials belong to the connection's authentication (stored encrypted), not to an API definition.`;
    if (seen.has(lower)) return `the ${name} header is given twice.`;
    seen.add(lower);
    if (typeof value !== 'string' || value.length > PROFILE_LIMITS.staticValueMaxLength || !HEADER_VALUE.test(value)) {
      return `the value of the ${name} header must be plain text of at most ${PROFILE_LIMITS.staticValueMaxLength} characters.`;
    }
  }
  return undefined;
}

/** A profile that can be configured, enabled and synchronized: a working status on an engine that exists. */
export function isExecutableProfile(profile: Pick<ProviderProfile, 'status' | 'connector'>): boolean {
  return EXECUTABLE_STATUSES.has(profile.status) && (profile.connector === PROFILE_CONNECTOR.GENERIC_REST || profile.connector === PROFILE_CONNECTOR.MOCK);
}

const validParamName = (name: unknown): boolean => typeof name === 'string' && name.length <= PROFILE_LIMITS.paramNameMaxLength && PARAM_NAME.test(name);

function validateParam(label: string, spec: ParamSpec | undefined, method: 'GET' | 'POST', problems: string[], options: { time?: boolean } = {}): void {
  if (spec === undefined) return;
  if (!validParamName(spec.name)) problems.push(`${label}: "${String(spec.name)}" is not a valid parameter name.`);
  if (spec.in !== undefined && spec.in !== 'query' && spec.in !== 'body') problems.push(`${label}: a parameter goes in the "query" or the "body".`);
  if (spec.in === 'body' && method !== 'POST') problems.push(`${label}: a body parameter needs a POST.`);
  if (spec.format !== undefined) {
    if (!options.time) problems.push(`${label}: only a time parameter has a format.`);
    else if (!['iso', 'epoch_seconds', 'epoch_ms'].includes(spec.format)) problems.push(`${label}: unknown time format "${spec.format}".`);
  }
  if (spec.valuePrefix !== undefined) {
    if (!options.time) problems.push(`${label}: only a time parameter has a value prefix.`);
    else if (spec.in === 'body') problems.push(`${label}: a value prefix applies to a query parameter, not a body field.`);
    else if (typeof spec.valuePrefix !== 'string' || !/^[A-Za-z0-9._-]{1,20}$/.test(spec.valuePrefix)) problems.push(`${label}: the value prefix must be 1 to 20 letters, digits or . _ - characters.`);
  }
  if (spec.filtersByField !== undefined) {
    if (typeof spec.filtersByField !== 'boolean') problems.push(`${label}: filtersByField is true or false.`);
    else if (!options.time) problems.push(`${label}: only a time parameter can filter by a field.`);
    else if (spec.in === 'body') problems.push(`${label}: filtering by a field applies to a query parameter, not a body field.`);
  }
}

function validatePath(label: string, path: unknown, problems: string[], options: { allowQuery?: boolean } = {}): void {
  if (typeof path !== 'string') {
    problems.push(`${label}: the path must be text.`);
    return;
  }
  if (path === '') return;
  if (path.length > PROFILE_LIMITS.pathMaxLength) problems.push(`${label}: the path is too long.`);
  if (!path.startsWith('/')) problems.push(`${label}: the path must start with "/" (it is joined below the Base URL).`);
  // An entity's path carries no query (its constants are `staticQuery`); a connection TEST endpoint may — it is one request typed by a person, e.g. `/communities?limit=1`.
  if (path.includes('#') || (path.includes('?') && !options.allowQuery)) problems.push(`${label}: the path carries no query string or fragment (use staticQuery).`);
  const joined = buildTestUrl(new URL('https://base.invalid/api'), path);
  if (!('value' in joined)) problems.push(`${label}: ${joined.message}`);
}

function validateEntity(type: string, def: ProfileEntityDefinition, problems: string[]): void {
  const label = `entity "${type}"`;
  if (!ENTITY_TYPES.has(type)) {
    problems.push(`${label}: not an entity type CCB synchronizes.`);
    return;
  }
  if (def.method !== 'GET' && def.method !== 'POST') problems.push(`${label}: the method must be GET or POST.`);
  validatePath(label, def.path, problems);

  const wire = { query: new Set<string>(), body: new Set<string>() };
  const claim = (spec: ParamSpec | undefined): void => {
    if (!spec) return;
    const place = spec.in === 'body' ? 'body' : 'query';
    if (wire[place].has(spec.name)) problems.push(`${label}: "${spec.name}" is used twice in the ${place}.`);
    wire[place].add(spec.name);
  };

  validateParam(`${label} entityType parameter`, def.params.entityType, def.method, problems);
  validateParam(`${label} pageSize parameter`, def.params.pageSize, def.method, problems);
  validateParam(`${label} updatedSince parameter`, def.params.updatedSince, def.method, problems, { time: true });
  claim(def.params.entityType);
  claim(def.params.pageSize);
  claim(def.params.updatedSince);

  const pagination = def.pagination;
  switch (pagination.type) {
    case 'cursor':
      validateParam(`${label} cursor parameter`, pagination.cursorParam, def.method, problems);
      claim(pagination.cursorParam);
      if (!isValidJsonPath(pagination.nextCursorPath)) problems.push(`${label}: nextCursorPath is not a valid path.`);
      if (pagination.hasMorePath !== undefined && !isValidJsonPath(pagination.hasMorePath)) problems.push(`${label}: hasMorePath is not a valid path.`);
      break;
    case 'page':
      validateParam(`${label} page parameter`, pagination.pageParam, def.method, problems);
      claim(pagination.pageParam);
      if (pagination.firstPage !== undefined && (!Number.isInteger(pagination.firstPage) || pagination.firstPage < 0 || pagination.firstPage > 1)) problems.push(`${label}: firstPage must be 0 or 1.`);
      if (pagination.hasMorePath !== undefined && !isValidJsonPath(pagination.hasMorePath)) problems.push(`${label}: hasMorePath is not a valid path.`);
      if (pagination.totalPagesPath !== undefined && !isValidJsonPath(pagination.totalPagesPath)) problems.push(`${label}: totalPagesPath is not a valid path.`);
      if (pagination.hasMorePath === undefined && pagination.totalPagesPath === undefined && !def.params.pageSize) {
        problems.push(`${label}: page paging needs a pageSize parameter or a hasMorePath, or it cannot tell where the list ends (a totalPagesPath says it too).`);
      }
      break;
    case 'offset':
      validateParam(`${label} offset parameter`, pagination.offsetParam, def.method, problems);
      claim(pagination.offsetParam);
      if (pagination.hasMorePath !== undefined && !isValidJsonPath(pagination.hasMorePath)) problems.push(`${label}: hasMorePath is not a valid path.`);
      if (pagination.hasMorePath === undefined && !def.params.pageSize) problems.push(`${label}: offset paging needs a pageSize parameter or a hasMorePath, or it cannot tell where the list ends.`);
      break;
    case 'none':
      break;
    default:
      problems.push(`${label}: unknown paging type.`);
  }

  for (const [name] of Object.entries(def.staticQuery ?? {})) {
    if (!validParamName(name)) problems.push(`${label}: "${name}" is not a valid static query name.`);
    if (wire.query.has(name)) problems.push(`${label}: static query "${name}" clashes with a parameter of the engine.`);
  }
  if (Object.keys(def.staticQuery ?? {}).length > PROFILE_LIMITS.staticParamsMax) problems.push(`${label}: too many static query parameters.`);
  if (Object.values(def.staticQuery ?? {}).some((value) => typeof value !== 'string')) problems.push(`${label}: static query values are text.`);
  if (def.staticBody !== undefined) {
    if (def.method !== 'POST') problems.push(`${label}: a static body needs a POST.`);
    if (!isPlainObject(def.staticBody)) problems.push(`${label}: the static body must be an object.`);
    else {
      if (Object.keys(def.staticBody).length > PROFILE_LIMITS.staticParamsMax) problems.push(`${label}: too many static body fields.`);
      for (const name of Object.keys(def.staticBody)) if (wire.body.has(name)) problems.push(`${label}: static body "${name}" clashes with a parameter of the engine.`);
    }
  }
  if (def.staticHeaders !== undefined) {
    const headerProblem = validateStaticHeaders(def.staticHeaders);
    if (headerProblem) problems.push(`${label}: ${headerProblem}`);
  }
  if (def.entityTypeValue !== undefined) {
    if (typeof def.entityTypeValue !== 'string' || !ENTITY_TYPE_VALUE.test(def.entityTypeValue)) problems.push(`${label}: the entity name sent in the entity-type parameter must be 1 to 64 letters, digits or . _ - characters.`);
    if (!def.params.entityType) problems.push(`${label}: an entity name is sent only together with an entity-type parameter.`);
  }
  if (def.displayName !== undefined) {
    if (typeof def.displayName !== 'string' || def.displayName.trim() === '' || def.displayName.length > PROFILE_LIMITS.displayNameMaxLength || CONTROL.test(def.displayName)) {
      problems.push(`${label}: the display name is plain text of 1 to ${PROFILE_LIMITS.displayNameMaxLength} characters.`);
    }
  }
  if (def.limits !== undefined) {
    if (!isPlainObject(def.limits)) problems.push(`${label}: limits must be an object.`);
    else {
      const unknownLimit = Object.keys(def.limits).find((key) => !['pageSize', 'maxPages', 'maxRecords'].includes(key));
      if (unknownLimit) problems.push(`${label}: unknown limit "${unknownLimit.slice(0, 30)}": use pageSize, maxPages and maxRecords.`);
      const { pageSize, maxPages, maxRecords } = def.limits;
      const whole = (value: unknown, max: number): boolean => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max;
      if (pageSize !== undefined) {
        if (!whole(pageSize, PROFILE_LIMITS.pageSizeMax)) problems.push(`${label}: the page size is a whole number from 1 to ${PROFILE_LIMITS.pageSizeMax}.`);
        if (!def.params.pageSize) problems.push(`${label}: a page size is sent only together with a page-size parameter (name the parameter it travels in).`);
      }
      if (maxPages !== undefined && !whole(maxPages, PROFILE_LIMITS.maxPagesPerEntity)) problems.push(`${label}: the most pages is a whole number from 1 to ${PROFILE_LIMITS.maxPagesPerEntity}.`);
      if (maxRecords !== undefined && !whole(maxRecords, PROFILE_LIMITS.maxRecordsPerEntity)) problems.push(`${label}: the most records is a whole number from 1 to ${PROFILE_LIMITS.maxRecordsPerEntity}.`);
    }
  }

  const response = def.response;
  if (!isValidJsonPath(response.recordsPath, { allowEmpty: true })) problems.push(`${label}: recordsPath is not a valid path.`);
  if (!isValidJsonPath(response.idPath)) problems.push(`${label}: idPath is not a valid path.`);
  if (response.updatedAtPath !== undefined && !isValidJsonPath(response.updatedAtPath)) problems.push(`${label}: updatedAtPath is not a valid path.`);
  if (response.parentIdPath !== undefined && !isValidJsonPath(response.parentIdPath)) problems.push(`${label}: parentIdPath is not a valid path.`);
  if (response.aliasIdPath !== undefined && !isValidJsonPath(response.aliasIdPath)) problems.push(`${label}: aliasIdPath is not a valid path.`);
  if (response.idFormat !== undefined && response.idFormat !== 'numeric') problems.push(`${label}: unknown idFormat.`);
  if (!isValidJsonPath(response.fieldsPath, { allowEmpty: true })) problems.push(`${label}: fieldsPath is not a valid path.`);
  if (response.updatedAtFormat !== undefined && !['iso', 'epoch_seconds', 'epoch_ms'].includes(response.updatedAtFormat)) problems.push(`${label}: unknown updatedAtFormat.`);
  if (response.keyStyle !== undefined && !['as_is', 'snake_to_camel'].includes(response.keyStyle)) problems.push(`${label}: unknown keyStyle.`);
  if (response.statusPath !== undefined && !isValidJsonPath(response.statusPath)) problems.push(`${label}: statusPath is not a valid path.`);
  if (response.deletedAtPath !== undefined && !isValidJsonPath(response.deletedAtPath)) problems.push(`${label}: deletedAtPath is not a valid path.`);
  if (response.inactiveValues !== undefined && (!Array.isArray(response.inactiveValues) || response.inactiveValues.some((value) => typeof value !== 'string' || value === ''))) problems.push(`${label}: inactiveValues is a list of words.`);
  if (def.recordErrors !== undefined && !['abort', 'collect'].includes(def.recordErrors)) problems.push(`${label}: unknown recordErrors.`);
  if (def.orderParam !== undefined && !validParamName(def.orderParam)) problems.push(`${label}: "${String(def.orderParam)}" is not a valid order parameter name.`);

  const mapping = def.defaultFieldMapping ?? {};
  const targets = new Set<string>(OWNABLE_FIELDS_BY_ENTITY[type as MappedEntityType] ?? []);
  if (Object.keys(mapping).length > PROFILE_LIMITS.defaultMappingMax) problems.push(`${label}: too many default field mappings.`);
  for (const [external, ccb] of Object.entries(mapping)) {
    if (!external.trim() || external.length > 100) problems.push(`${label}: "${external.slice(0, 40)}" is not a usable external field name.`);
    if (typeof ccb !== 'string' || !targets.has(ccb)) problems.push(`${label}: the default mapping "${external}" → "${String(ccb)}" targets a field a source may not own.`);
  }
}

/**
 * What is wrong with ONE entity definition — the request that fetches an entity type and how its answer is read — empty when nothing is. The very checks a registered profile's definitions pass, applied to a definition
 * a source saves for itself (api-definition/): so a source's own definition can never be one the engine could not safely send or read. The caller has already shaped `def` (api-definition/api-definition.parser.ts).
 */
export function validateEntityDefinition(type: string, def: ProfileEntityDefinition): string[] {
  const problems: string[] = [];
  validateEntity(type, def, problems);
  return problems;
}

/** What is wrong with a profile, in words — empty when nothing is. */
export function validateProfile(profile: ProviderProfile): string[] {
  const problems: string[] = [];
  const id = `${profile.key}@${profile.version}`;
  const add = (message: string): void => void problems.push(`${id}: ${message}`);

  if (!PROVIDER_KEY_PATTERN.test(profile.key)) add('the key must be lower-case words joined by underscores (2 to 50 characters).');
  if (!Number.isInteger(profile.version) || profile.version < 1) add('the version must be a whole number from 1.');
  if (!profile.name?.trim()) add('a profile needs a name.');
  if (!profile.description?.trim()) add('a profile needs a description.');

  const executable = EXECUTABLE_STATUSES.has(profile.status);
  if (![PROFILE_STATUS.IMPLEMENTED, PROFILE_STATUS.TEMPLATE, PROFILE_STATUS.PLANNED].includes(profile.status)) add(`unknown status "${String(profile.status)}".`);
  if (profile.status === PROFILE_STATUS.PLANNED && profile.connector !== PROFILE_CONNECTOR.VENDOR_API) add('a planned profile names no working connector (its connector is "vendor_api").');
  if (executable && profile.connector === PROFILE_CONNECTOR.VENDOR_API) add('an implemented or template profile cannot depend on a vendor connector that does not exist.');
  if (profile.status === PROFILE_STATUS.PLANNED && Object.keys(profile.entities).length > 0) add('a planned profile defines no entities: nothing is called.');

  const methods = profile.auth.methods;
  if (methods.some((method) => !PROFILE_AUTH_METHODS.includes(method))) add('an authentication method is not one the engine implements.');
  if (methods.length > 0 && !methods.includes(profile.auth.default)) add('the default authentication method must be one of the allowed ones.');
  if (profile.auth.apiKeyHeader !== undefined && !validParamName(profile.auth.apiKeyHeader)) add('the default API key header is not a valid header name.');

  if (profile.syncDirections.some((direction) => !DIRECTIONS.has(direction))) add('unknown sync direction.');
  if (profile.defaults.syncDirection !== undefined && !profile.syncDirections.includes(profile.defaults.syncDirection)) add('the default sync direction is not one the profile supports.');
  const entityKeys = Object.keys(profile.entities);
  for (const type of profile.defaults.entities ?? []) if (!entityKeys.includes(type)) add(`the default entity "${type}" is not one the profile supplies.`);

  if (executable && profile.connector === PROFILE_CONNECTOR.GENERIC_REST && entityKeys.length === 0) add('a REST profile defines at least one entity.');
  if (executable && profile.connector === PROFILE_CONNECTOR.GENERIC_REST && profile.syncDirections.length === 0) add('a REST profile supports at least one sync direction.');

  if (profile.connectionTest.endpoint !== undefined) validatePath('connection test', profile.connectionTest.endpoint, problems, { allowQuery: true });
  const expected = profile.connectionTest.expectedStatusCodes;
  if (expected && expected.some((code) => !Number.isInteger(code) || code < 200 || code > 299)) add('the connection test expects success statuses only (200 to 299).');

  for (const [type, definition] of Object.entries(profile.entities)) {
    const before = problems.length;
    validateEntity(type, definition as ProfileEntityDefinition, problems);
    for (let i = before; i < problems.length; i++) problems[i] = `${id}: ${problems[i]}`;
  }
  return problems;
}

/**
 * What is wrong with the SYSTEM CATEGORIES of a set of profiles — the newest version of each key, as the registry passes them — empty when nothing is. A profile with `categoryOf` is offered by the catalog as a
 * category of the connector profile it names, so that connector must exist and must not itself be a category (categories do not nest), both must be able to run on the same engine, and within one connector
 * (the connector's own profile counts, for its own category) each system category is offered once. Checked when the registry is built, like every other rule here: start-up fails, with the profile named.
 */
export function validateCategories(latest: readonly ProviderProfile[]): string[] {
  const problems: string[] = [];
  const byKey = new Map(latest.map((profile) => [profile.key, profile] as const));
  /** The categories of each connector, in registry order. */
  const groups = new Map<string, ProviderProfile[]>();
  for (const profile of latest) {
    if (profile.categoryOf === undefined) continue;
    const id = `${profile.key}@${profile.version}`;
    if (profile.categoryOf === profile.key) {
      problems.push(`${id}: a profile cannot be a system category of itself.`);
      continue;
    }
    const target = byKey.get(profile.categoryOf);
    if (!target) {
      problems.push(`${id}: categoryOf names "${String(profile.categoryOf)}", which is not a provider profile.`);
      continue;
    }
    if (target.categoryOf !== undefined) {
      problems.push(`${id}: categoryOf names "${target.key}", which is itself a system category of "${String(target.categoryOf)}" — categories do not nest.`);
      continue;
    }
    if (!isExecutableProfile(profile)) problems.push(`${id}: a system category must be able to run (an implemented profile on an engine that exists).`);
    if (!isExecutableProfile(target)) problems.push(`${id}: "${target.key}" cannot run, so it cannot have system categories.`);
    if (profile.connector !== target.connector) problems.push(`${id}: a system category runs on the connector of the profile it belongs to ("${target.connector}"), not on "${profile.connector}".`);
    groups.set(target.key, [...(groups.get(target.key) ?? []), profile]);
  }
  for (const [targetKey, members] of groups) {
    const target = byKey.get(targetKey) as ProviderProfile;
    const offeredBy = new Map<string, string>([[target.sourceType, target.key]]);
    for (const member of members) {
      const first = offeredBy.get(member.sourceType);
      if (first !== undefined) problems.push(`${member.key}@${member.version}: the system category "${member.sourceType}" is already offered by "${first}" among the categories of "${targetKey}" — each is offered once.`);
      else offeredBy.set(member.sourceType, member.key);
    }
  }
  return problems;
}
