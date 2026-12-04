import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { ENTITY_CODE_SLOT } from '../sync/source-entity-code';
import { acceptsAnyWebhook, API_STYLES, ApiStyleSpec, readOf, styleEntityDefinition, suppliedEntityTypes, tableDefaultOrder } from './api-styles';
import { CATEGORY_LABEL, PROFILE_STATUS_LABEL } from './provider-profile.constants';
import { isExecutableProfile } from './provider-profile.validation';
import {
  ApiStyleDescriptor,
  ContractGroup,
  ContractParam,
  PROFILE_CONNECTOR,
  ParamSpec,
  ProfileEntityDefinition,
  ProviderCategoryOption,
  ProviderContractDocs,
  ProviderProfile,
  ProviderProfileDescriptor,
  TimeFormat,
} from './provider-profile.types';

/**
 * What the API tells the web about a profile (GET /integration/provider-profiles). Everything the catalog and the wizard show — the status, the entities, the authentication offered, the defaults and the
 * written contract — is derived HERE from the profile the engine runs on, so the documentation can never say something the engine does not do.
 */

const TIME_EXAMPLE: Record<TimeFormat, { description: string; example: string }> = {
  iso: { description: 'an ISO 8601 time', example: '2026-11-28T08:30:00Z' },
  epoch_seconds: { description: 'a Unix time in seconds', example: '1795854600' },
  epoch_ms: { description: 'a Unix time in milliseconds', example: '1795854600000' },
};

const ENTITY_LIST = Object.values(MappedEntityType).join(', ');

/** Sets `value` at a dot path of `target`, creating the objects (and, for a numeric step, the lists) on the way. Used only to draw an example answer. */
function setAtPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const steps = path.split('.');
  let current: Record<string, unknown> | unknown[] = target;
  steps.forEach((step, index) => {
    const last = index === steps.length - 1;
    const key: string | number = Array.isArray(current) ? Number(step) : step;
    const slot = current as Record<string | number, unknown>;
    if (last) {
      slot[key] = value;
      return;
    }
    if (slot[key] === undefined) slot[key] = /^\d+$/.test(steps[index + 1]) ? [] : {};
    current = slot[key] as Record<string, unknown> | unknown[];
  });
}

const placement = (spec: ParamSpec | undefined): 'query' | 'body' => (spec?.in === 'body' ? 'body' : 'query');

function requestParams(type: MappedEntityType, def: ProfileEntityDefinition): { query: ContractParam[]; body: ContractParam[] } {
  const query: ContractParam[] = [];
  const body: ContractParam[] = [];
  const put = (spec: ParamSpec | undefined, param: ContractParam): void => {
    if (!spec) return;
    (placement(spec) === 'body' ? body : query).push({ ...param, name: spec.name });
  };
  for (const [name, value] of Object.entries(def.staticQuery ?? {})) query.push({ name, required: true, description: 'Always sent with this value.', example: value });
  for (const [name, value] of Object.entries(def.staticBody ?? {})) body.push({ name, required: true, description: 'Always sent with this value.', example: JSON.stringify(value) });
  put(def.params.entityType, { name: '', required: true, description: `The kind of record wanted: ${ENTITY_LIST}.`, example: type });
  put(def.params.pageSize, { name: '', required: true, description: 'The most records the page may hold. CCB asks for 100.', example: '100' });
  const pagination = def.pagination;
  if (pagination.type === 'cursor') put(pagination.cursorParam, { name: '', required: false, description: 'Where the next page starts: the nextCursor of the previous answer. Absent for the first page.', example: 'opaque-cursor' });
  if (pagination.type === 'page') put(pagination.pageParam, { name: '', required: false, description: `The page number, counted from ${pagination.firstPage ?? 1}.`, example: String(pagination.firstPage ?? 1) });
  if (pagination.type === 'offset') put(pagination.offsetParam, { name: '', required: false, description: 'How many records to skip. 0 for the first page.', example: '0' });
  const since = def.params.updatedSince;
  if (since) {
    const format = TIME_EXAMPLE[since.format ?? 'iso'];
    put(since, { name: '', required: false, description: `Only records changed at or after this time (${format.description}). Sent for an incremental sync, absent for a full one.`, example: format.example });
  }
  return { query, body };
}

function exampleAnswer(def: ProfileEntityDefinition, type: MappedEntityType): unknown {
  const selectors = def.response;
  const record: Record<string, unknown> = {};
  // the entity's own code, under the name CCB reads it by (`communityCode`, `propertyCode`, `unitCode`, `masterMeterCode`, `subMeterCode`): there is no generic code
  const fields = { name: 'Palm Tower', [ENTITY_CODE_SLOT[type].attribute]: 'PT-01' };
  const numeric = selectors.idFormat === 'numeric';
  setAtPath(record, selectors.idPath, numeric ? 1001 : 'ext-1001');
  if (selectors.updatedAtPath) setAtPath(record, selectors.updatedAtPath, selectors.updatedAtFormat === 'epoch_seconds' ? 1795854600 : selectors.updatedAtFormat === 'epoch_ms' ? 1795854600000 : '2026-11-28T08:30:00Z');
  if (selectors.parentIdPath) setAtPath(record, selectors.parentIdPath, numeric ? 10 : 'ext-10');
  if (selectors.fieldsPath === '') Object.assign(record, fields);
  else setAtPath(record, selectors.fieldsPath, fields);

  const records = [record];
  const answer: Record<string, unknown> = {};
  if (selectors.recordsPath === '') return records;
  setAtPath(answer, selectors.recordsPath, records);
  const pagination = def.pagination;
  if (pagination.type === 'cursor') {
    setAtPath(answer, pagination.nextCursorPath, 'opaque-cursor-or-null');
    if (pagination.hasMorePath) setAtPath(answer, pagination.hasMorePath, false);
  } else if ((pagination.type === 'page' || pagination.type === 'offset') && pagination.hasMorePath) {
    setAtPath(answer, pagination.hasMorePath, false);
  }
  return answer;
}

function responseFields(def: ProfileEntityDefinition): ContractParam[] {
  const selectors = def.response;
  const within = (path: string): string => (selectors.recordsPath ? `${selectors.recordsPath}[].${path}` : `[].${path}`);
  const fields: ContractParam[] = [
    { name: selectors.recordsPath || '(the answer itself)', required: true, description: 'The page of records, as a list.' },
    {
      name: within(selectors.idPath),
      required: true,
      description: selectors.idFormat === 'numeric' ? "The record's own stable identifier: its numeric id (a whole number). A business code or a serial number is a field of the record, never its id." : "The record's own stable identifier (text or number).",
    },
  ];
  if (selectors.updatedAtPath) fields.push({ name: within(selectors.updatedAtPath), required: false, description: `When the record last changed (${TIME_EXAMPLE[selectors.updatedAtFormat ?? 'iso'].description}). Needed for incremental sync.` });
  if (selectors.parentIdPath) {
    fields.push({
      name: within(selectors.parentIdPath),
      required: false,
      description: `${selectors.idFormat === 'numeric' ? 'The numeric id of the record’s parent (a whole number).' : 'The external identifier of the record’s parent.'} Required for properties, units and sub meters: each is created under its parent from the same source.`,
    });
  }
  fields.push({
    name: selectors.fieldsPath === '' ? '(the record itself)' : within(selectors.fieldsPath),
    required: true,
    description: "The record's data under the source's own field names; the field mapping turns them into CCB fields.",
  });
  const pagination = def.pagination;
  if (pagination.type === 'cursor') {
    fields.push({ name: pagination.nextCursorPath, required: false, description: 'Where the next page starts. Absent or null on the last page.' });
    if (pagination.hasMorePath) fields.push({ name: pagination.hasMorePath, required: false, description: 'true while there is another page.' });
  } else if ((pagination.type === 'page' || pagination.type === 'offset') && pagination.hasMorePath) {
    fields.push({ name: pagination.hasMorePath, required: false, description: 'true while there is another page.' });
  }
  return fields;
}

function paginationText(def: ProfileEntityDefinition): string {
  const pagination = def.pagination;
  switch (pagination.type) {
    case 'cursor':
      return pagination.hasMorePath
        ? `Cursor paging: while ${pagination.hasMorePath} is true, CCB asks for the next page with ${pagination.cursorParam.name}=<${pagination.nextCursorPath}>.`
        : `Cursor paging: while an answer names a ${pagination.nextCursorPath}, CCB asks for the next page with ${pagination.cursorParam.name}=<${pagination.nextCursorPath}>.`;
    case 'page':
      return `Page-number paging: CCB asks for page ${pagination.firstPage ?? 1}, then the next, until ${pagination.hasMorePath ? `${pagination.hasMorePath} is false` : 'a page comes back shorter than the page size'} or empty.`;
    case 'offset':
      return `Offset paging: CCB asks from offset 0, then after each page, until ${pagination.hasMorePath ? `${pagination.hasMorePath} is false` : 'a page comes back shorter than the page size'} or empty.`;
    default:
      return 'The whole list arrives in one answer.';
  }
}

/** The request and answer of each group of entity types that share them, written for a person. A planned (or internal) profile calls nothing, so it documents nothing. */
export function describeContract(profile: ProviderProfile): ProviderContractDocs | null {
  if (!isExecutableProfile(profile) || profile.connector !== PROFILE_CONNECTOR.GENERIC_REST) return null;
  const groups = new Map<string, ContractGroup>();
  for (const [type, def] of Object.entries(profile.entities) as Array<[MappedEntityType, ProfileEntityDefinition]>) {
    const params = requestParams(type, def);
    // The entity type itself is the only thing that differs between the requests of a provider that answers every entity at one address.
    const signature = JSON.stringify([def.method, def.path, { ...params, query: params.query.map((p) => ({ ...p, example: p.name === def.params.entityType?.name ? '' : p.example })) }, def.response, def.pagination, def.staticQuery, def.staticBody]);
    const existing = groups.get(signature);
    if (existing) {
      existing.entityTypes.push(type);
      continue;
    }
    groups.set(signature, {
      entityTypes: [type],
      request: { method: def.method, url: def.path ? `{Base URL}${def.path}` : '{Base URL}', query: params.query, body: params.body },
      response: { description: `A JSON ${def.response.recordsPath === '' ? 'list' : 'object'} holding the page of records.`, example: exampleAnswer(def, type), fields: responseFields(def) },
      pagination: { type: def.pagination.type, description: paginationText(def) },
      incremental: def.params.updatedSince ? 'Incremental sync: CCB sends the time of the newest record it holds and expects only records changed at or after it.' : null,
    });
  }
  return {
    summary:
      profile.connector === PROFILE_CONNECTOR.GENERIC_REST
        ? `CCB calls the Base URL you enter with the request below and reads the JSON answer as shown. ${profile.name} runs on the shared CCB Generic REST connector: the system, or a thin adapter in front of it, has to answer this format.`
        : '',
    groups: [...groups.values()],
  };
}

/**
 * One API style as the web is told about it, generated from the style's METADATA (api-styles.ts) and the provider profile the source is read through — so what is documented is the request the engine builds, and
 * the web keeps no copy of how any system is asked. `entityDefaults` has an entry for exactly the entity types the style reads as TABLES: that is how the wizard knows which ones get a table and columns.
 */
export function describeApiStyle(style: ApiStyleSpec, profile: ProviderProfile): ApiStyleDescriptor {
  const entities = suppliedEntityTypes(style, profile);
  const definitions = Object.fromEntries(entities.map((type) => [type, styleEntityDefinition(style, type, profile) as ProfileEntityDefinition]));
  // The plain contract's own documentation is the descriptor's `contract`; a style with entity types of its own documents what it asks for them.
  const docs = style.entities === 'profile' ? null : describeContract({ ...profile, entities: definitions });
  const entityDefaults: ApiStyleDescriptor['entityDefaults'] = {};
  for (const type of entities) {
    const read = readOf(style, type);
    if (read?.read !== 'table') continue;
    const names = read.defaults;
    entityDefaults[type] = {
      table: names.table,
      idField: names.idField,
      updatedAtField: names.updatedAtField,
      parentIdField: names.parentIdField ?? null,
      orderBy: tableDefaultOrder(read),
    };
  }
  return {
    key: style.key,
    label: style.label,
    description: style.description,
    entities,
    contract: docs ? { ...docs, summary: style.contractSummary ?? docs.summary } : null,
    connectionTest: style.connectionTest ? { endpoint: style.connectionTest.endpoint, method: style.connectionTest.method, expectedStatusCodes: [...style.connectionTest.expectedStatusCodes] } : null,
    auth: style.auth ? { ...style.auth } : null,
    entityDefaults,
    webhook: profile.webhook && acceptsAnyWebhook(style),
  };
}

/** The ways the system behind a Generic REST source may answer, with the names the wizard pre-fills. Empty for a profile that does not run on the REST connector. */
export function describeApiStyles(profile: ProviderProfile): ApiStyleDescriptor[] {
  if (!isExecutableProfile(profile) || profile.connector !== PROFILE_CONNECTOR.GENERIC_REST) return [];
  return API_STYLES.map((style) => describeApiStyle(style, profile));
}

/**
 * `categories` are the system categories of the connector this profile IS (`ProviderProfileRegistry.categoriesOf`) — none for a profile that has none. They are handed in because only the registry knows the
 * other profiles; the default is none, so a caller that has no registry at hand describes a profile on its own.
 */
export function toDescriptor(profile: ProviderProfile, categories: ProviderCategoryOption[] = []): ProviderProfileDescriptor {
  const category = CATEGORY_LABEL[profile.sourceType];
  return {
    key: profile.key,
    version: profile.version,
    name: profile.name,
    description: profile.description,
    category: profile.sourceType,
    categoryLabel: category.label,
    categoryShortLabel: category.short,
    categoryOf: profile.categoryOf ?? null,
    categories: categories.map((option) => ({ ...option })),
    connector: profile.connector,
    status: profile.status,
    statusLabel: PROFILE_STATUS_LABEL[profile.status],
    statusNote: profile.statusNote ?? null,
    executable: isExecutableProfile(profile),
    logo: profile.logo,
    auth: { methods: [...profile.auth.methods], default: profile.auth.default, apiKeyHeader: profile.auth.apiKeyHeader ?? null },
    connectionTest: {
      endpoint: profile.connectionTest.endpoint ?? null,
      method: profile.connectionTest.method ?? 'GET',
      expectedStatusCodes: [...(profile.connectionTest.expectedStatusCodes ?? [200])],
    },
    syncDirections: [...profile.syncDirections],
    webhook: profile.webhook,
    entities: (Object.entries(profile.entities) as Array<[MappedEntityType, ProfileEntityDefinition]>).map(([entityType, def]) => ({
      entityType,
      method: def.method,
      path: def.path,
      incremental: Boolean(def.params.updatedSince),
      pagination: def.pagination.type,
      defaultFieldMapping: { ...(def.defaultFieldMapping ?? {}) },
    })),
    defaults: {
      entities: [...(profile.defaults.entities ?? [])],
      syncDirection: profile.defaults.syncDirection ?? null,
      syncFrequency: profile.defaults.syncFrequency ?? null,
    },
    contract: describeContract(profile),
    apiStyles: describeApiStyles(profile),
  };
}
