import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { DEFAULT_INACTIVE_VALUES } from '../provider-profile/connector-settings';
import { getByPath } from '../provider-profile/json-path';
import { PaginationConfig, ProfileEntityDefinition, ResponseSelectors, TimeFormat } from '../provider-profile/provider-profile.types';
import { ExternalRecordState, FetchPageResult, InvalidExternalRecord, NormalizedExternalRecord } from './provider-adapter.interface';

/**
 * How an answer is read, from the entity's definition in the provider profile: where the list of records is, where each record keeps its id, change time, parent and fields, and how the next page is
 * found. Pure — the ONE parser: a synchronization throws on the first problem it meets (`parsePage`, `parseSingleRecord`), a sync contract validation collects every problem (`profile-inspect.ts`)
 * from the very same primitives (`readRecordList`, `readRecord`, `readPaging`), so what validation accepts is exactly what a sync can read.
 *
 * Read with the original CCB contract's selectors, this is byte for byte what `GenericRestAdapter` has always done — same checks, same messages.
 */

/** Why a record could not be read. `bad_id` / `bad_parent`: the connection identifies records by numeric ids (`ResponseSelectors.idFormat`) and this record's id, or the id it names its parent by, is not one. */
export type RecordProblem = 'not_object' | 'no_id' | 'no_fields' | 'bad_id' | 'bad_parent';

/** A whole-number id: a JSON integer, or text made only of digits. */
export function isNumericId(value: unknown): boolean {
  return (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) || (typeof value === 'string' && /^\d{1,18}$/.test(value));
}

/** A reference a record reports: a number, or text that is not blank. */
const isReference = (value: unknown): value is string | number => (typeof value === 'string' && value.trim() !== '') || typeof value === 'number';

export type Read<T, P = never> = { ok: true; value: T } | { ok: false; message: string; problem?: P };

const isCcbContract = (definition: ProfileEntityDefinition): boolean =>
  definition.response.recordsPath === 'records' &&
  definition.pagination.type === 'cursor' &&
  definition.pagination.nextCursorPath === 'nextCursor' &&
  definition.pagination.hasMorePath === 'hasMore';

/** What a body that is not (or does not hold) the list of records is told as. The original contract keeps its original sentence. */
export function shapeMessage(definition: ProfileEntityDefinition): string {
  if (isCcbContract(definition)) return 'Unexpected response shape — expected { records: [...], nextCursor, hasMore }.';
  const where = definition.response.recordsPath === '' ? 'as the whole answer' : `at "${definition.response.recordsPath}"`;
  return `Unexpected response shape — expected the list of records ${where}.`;
}

/** The list of records of an answer. */
export function readRecordList(body: unknown, definition: ProfileEntityDefinition): Read<unknown[]> {
  const list = getByPath(body, definition.response.recordsPath);
  return Array.isArray(list) ? { ok: true, value: list } : { ok: false, message: shapeMessage(definition) };
}

/** A change time as a date, or undefined when the provider gave none this format can read. */
export function readTime(value: unknown, format: TimeFormat = 'iso'): Date | undefined {
  if (format === 'iso') {
    return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value) : undefined;
  }
  const number = typeof value === 'number' ? value : typeof value === 'string' && /^\d+(\.\d+)?$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isFinite(number)) return undefined;
  const date = new Date(format === 'epoch_seconds' ? number * 1000 : number);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** `unit_number` → `unitNumber`. A name without an underscore is returned as it is. */
export function snakeToCamel(name: string): string {
  return name.replace(/_+([A-Za-z0-9])/g, (_match, char: string) => char.toUpperCase());
}

/** The fields with, for every snake_case name, its camelCase twin beside it (never replacing a name the provider itself sent). The original names stay: a mapping written against them still works. */
export function withCamelAliases(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...fields };
  for (const [name, value] of Object.entries(fields)) {
    const alias = snakeToCamel(name);
    if (alias !== name && !(alias in out)) out[alias] = value;
  }
  return out;
}

/** What a record says about its own standing at the source (a deleted-at marker, a status that means "no longer in use") — undefined when the connection reads neither. */
export function readSourceState(entry: unknown, selectors: ResponseSelectors): ExternalRecordState | undefined {
  if (!selectors.deletedAtPath && !selectors.statusPath) return undefined;
  const reasons: string[] = [];
  let deleted = false;
  let inactive = false;
  if (selectors.deletedAtPath) {
    const marker = getByPath(entry, selectors.deletedAtPath);
    if (marker !== null && marker !== undefined && marker !== '' && marker !== false) {
      deleted = true;
      reasons.push(typeof marker === 'string' ? `deleted at the source (${marker.slice(0, 40)})` : 'deleted at the source');
    }
  }
  if (selectors.statusPath) {
    const raw = getByPath(entry, selectors.statusPath);
    const status = raw === null || raw === undefined ? '' : String(raw).trim().toLowerCase();
    const inactiveValues = selectors.inactiveValues && selectors.inactiveValues.length > 0 ? selectors.inactiveValues : DEFAULT_INACTIVE_VALUES;
    if (status !== '' && inactiveValues.includes(status)) {
      inactive = true;
      reasons.push(`status is "${status.slice(0, 30)}"`);
    }
  }
  return { deleted, inactive, ...(reasons.length > 0 ? { reason: reasons.join('; ') } : {}) };
}

/** One record of the list. `index` is only for the message. */
export function readRecord(entry: unknown, entityType: MappedEntityType, index: number, selectors: ResponseSelectors): Read<NormalizedExternalRecord, RecordProblem> {
  if (typeof entry !== 'object' || entry === null) {
    return { ok: false, problem: 'not_object', message: `${entityType} record at index ${index} is not an object.` };
  }
  const id = getByPath(entry, selectors.idPath);
  if (typeof id !== 'string' && typeof id !== 'number') {
    return { ok: false, problem: 'no_id', message: `${entityType} record at index ${index} is missing a string/number "${selectors.idPath}".` };
  }
  // A connection that identifies records by their numeric id refuses any other as a problem of THAT record: kept as the identity of a record, a business code would orphan it the day the provider sends the number.
  if (selectors.idFormat === 'numeric' && !isNumericId(id)) {
    return {
      ok: false,
      problem: 'bad_id',
      message: `${entityType} record at index ${index} has the id "${String(id).slice(0, 40)}" at "${selectors.idPath}", which is not a whole number: this connection identifies records by their numeric id (a business code is not an id).`,
    };
  }
  const fields = selectors.fieldsPath === '' ? entry : getByPath(entry, selectors.fieldsPath);
  // Any object is accepted, a list included — exactly as the original adapter did (`typeof fields === 'object'`): some providers (PHP's json_encode among them) send an EMPTY `fields` as `[]`, and a record
  // that worked before must not start to fail.
  if (typeof fields !== 'object' || fields === null) {
    return { ok: false, problem: 'no_fields', message: `${entityType} record at index ${index} ("${id}") is missing a "${selectors.fieldsPath}" object.` };
  }
  const parent = selectors.parentIdPath ? getByPath(entry, selectors.parentIdPath) : undefined;
  if (selectors.idFormat === 'numeric' && isReference(parent) && !isNumericId(parent)) {
    return {
      ok: false,
      problem: 'bad_parent',
      message: `${entityType} record at index ${index} ("${id}") names its parent as "${String(parent).slice(0, 40)}" at "${selectors.parentIdPath}", which is not a whole number: this connection identifies records by their numeric id.`,
    };
  }
  // a second identifier the record carries, when the connection says where: a missing, blank or non-scalar value is simply no alias (never a problem of the record)
  const alias = selectors.aliasIdPath ? getByPath(entry, selectors.aliasIdPath) : undefined;
  const sourceState = readSourceState(entry, selectors);
  return {
    ok: true,
    value: {
      externalId: String(id),
      externalUpdatedAt: selectors.updatedAtPath ? readTime(getByPath(entry, selectors.updatedAtPath), selectors.updatedAtFormat) : undefined,
      fields: selectors.keyStyle === 'snake_to_camel' && isObject(fields) ? withCamelAliases(fields) : (fields as Record<string, unknown>),
      // The record as the source sent it is kept apart (EntitySourceMapping.sourceRecord) whenever `fields` is not that: the WHOLE entry — its own id, updatedAt and parentId beside the nested `fields` — when the attributes
      // sit under `fieldsPath` (the source's numeric id, the timestamp to the microsecond and its parent's id are source data too, and none of them is in `fields`), and the entry again when CCB adds camelCase twins to `fields`
      // (those twins are CCB's, not sent by the source). A flat record (`fieldsPath` ''): `fields` already is the entry.
      ...(isObject(entry) && (selectors.fieldsPath !== '' || (selectors.keyStyle === 'snake_to_camel' && isObject(fields))) ? { sourceRecord: entry } : {}),
      parentExternalId: parent != null ? String(parent) : undefined,
      ...(isReference(alias) ? { aliasExternalId: String(alias) } : {}),
      ...(sourceState ? { sourceState } : {}),
    },
  };
}

export interface PagingInput {
  /** The position the page was asked for at (empty: the first page). */
  cursor: string | null;
  /** The page size asked for, when the profile sends one. */
  pageSize: number | undefined;
  recordCount: number;
}

/**
 * The page count an answer states (`totalPagesPath` of a page-number scheme): a whole number, or text made only of digits. Undefined when the scheme names no such path or this answer holds none (a hole in one
 * answer never ends or extends a list by itself: the end is then read the way a scheme without a page count reads it).
 */
export function readTotalPages(body: unknown, pagination: PaginationConfig): number | undefined {
  if (pagination.type !== 'page' || pagination.totalPagesPath === undefined) return undefined;
  const value = getByPath(body, pagination.totalPagesPath);
  const count = typeof value === 'number' ? value : typeof value === 'string' && /^\d{1,9}$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
  return Number.isInteger(count) && count >= 0 ? count : undefined;
}

/** Where the next page is, and whether there is one. A cursor provider says so itself; a page-number or offset provider is followed until its own signal (the page count it states, a has-more flag), a short page, or an empty page (which ALWAYS ends
 *  the list, so no provider can keep a synchronization asking forever); an unpaged provider has one page. */
export function readPaging(body: unknown, definition: ProfileEntityDefinition, input: PagingInput): { nextCursor: string | null; hasMore: boolean } {
  const pagination = definition.pagination;
  switch (pagination.type) {
    case 'cursor': {
      const next = getByPath(body, pagination.nextCursorPath);
      const nextCursor = typeof next === 'string' ? next : null;
      const hasMore = pagination.hasMorePath !== undefined ? Boolean(getByPath(body, pagination.hasMorePath)) : Boolean(nextCursor);
      return { nextCursor, hasMore };
    }
    case 'page':
    case 'offset': {
      const first = pagination.type === 'page' ? (pagination.firstPage ?? 1) : 0;
      const current = input.cursor && /^\d{1,9}$/.test(input.cursor) ? Number(input.cursor) : first;
      // a page-number provider that states how many pages there are in all: the list ends at the last of them (pages are numbered from `first`)
      const totalPages = readTotalPages(body, pagination);
      const signalled =
        totalPages !== undefined
          ? current < first + totalPages - 1
          : pagination.hasMorePath !== undefined
            ? Boolean(getByPath(body, pagination.hasMorePath))
            : input.pageSize !== undefined && input.recordCount >= input.pageSize;
      const hasMore = input.recordCount > 0 && signalled;
      const next = pagination.type === 'page' ? current + 1 : current + input.recordCount;
      return { nextCursor: hasMore ? String(next) : null, hasMore };
    }
    default:
      return { nextCursor: null, hasMore: false };
  }
}

/** One page of an answer, or the first thing wrong with it as an error. */
export function parsePage(body: unknown, entityType: MappedEntityType, definition: ProfileEntityDefinition, input: { cursor?: string | null; pageSize: number }): FetchPageResult {
  const list = readRecordList(body, definition);
  if (!list.ok) throw new Error(list.message);
  // An answer that is not the expected list is wrong as a whole and always stops the fetch. A single unreadable RECORD stops it too — unless the connection collects record errors, in which case it is
  // reported (never dropped) and the rest of the page is still read.
  const collect = definition.recordErrors === 'collect';
  const records: NormalizedExternalRecord[] = [];
  const invalid: InvalidExternalRecord[] = [];
  list.value.forEach((entry, index) => {
    const record = readRecord(entry, entityType, index, definition.response);
    if (record.ok) records.push(record.value);
    else if (collect) invalid.push({ externalId: externalIdOf(entry, definition.response.idPath), message: record.message });
    else throw new Error(record.message);
  });
  // Paging counts the rows the provider SENT, readable or not: an unreadable row still occupies its place in an offset, and a page full of them is not a short page.
  const paging = readPaging(body, definition, {
    cursor: input.cursor ?? null,
    pageSize: definition.params.pageSize ? input.pageSize : undefined,
    recordCount: list.value.length,
  });
  return { records, ...paging, ...(collect ? { invalid } : {}) };
}

/** The id of a record that could not be read, when it has one (for the report only). */
function externalIdOf(entry: unknown, idPath: string): string | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const id = getByPath(entry, idPath);
  return typeof id === 'string' || typeof id === 'number' ? String(id) : null;
}

/** The ONE record a webhook delivery carries — the payload is the record, read with the same selectors. */
export function parseSingleRecord(entityType: MappedEntityType, payload: unknown, definition: ProfileEntityDefinition): NormalizedExternalRecord {
  const record = readRecord(payload, entityType, 0, definition.response);
  if (!record.ok) throw new Error(record.message);
  return record.value;
}
