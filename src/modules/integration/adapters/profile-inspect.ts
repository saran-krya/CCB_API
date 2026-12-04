import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { PARENT_ENTITY_TYPE } from '../integration.constants';
import { applyFieldMapping, FlatMapping } from '../provider-profile/field-mapping';
import { ProfileEntityDefinition } from '../provider-profile/provider-profile.types';
import { ContractCheck } from '../sync-contract/sync-contract.types';
import { NormalizedExternalRecord } from './provider-adapter.interface';
import { readPaging, readRecord, readRecordList, readTotalPages, RecordProblem } from './profile-response';

/**
 * What ONE answer says about whether a synchronization can read it — the report a sync contract validation is built from. It uses the very primitives the sync parser uses (profile-response.ts), so
 * what is accepted here is exactly what a sync accepts; it only goes on after a problem instead of stopping at the first, and it reports STRUCTURE only: counts, the profile's own paths, CCB's own
 * field names — and the NAMES of the first record's fields (capped), never a value and never any other text of the provider's.
 */

/** How many records of the page are looked at (the validation asks for a handful; a provider that ignores the page size is not read to the end). */
export const INSPECT_SAMPLE_SIZE = 20;
export const SAMPLE_FIELD_NAMES_MAX = 50;
export const SAMPLE_FIELD_NAME_MAX_LENGTH = 100;

export interface InspectOptions {
  /** The effective field mapping of the entity type (what the source states over the profile's defaults). Empty: the provider's field names are CCB's. */
  mapping?: FlatMapping;
  /** The WHOLE mapping of one record's provider fields to CCB's, as a sync does it — the rename mapping and the field rules together (provider-profile/field-mapper.ts). When given it is used instead of `mapping`. */
  mapFields?: (raw: Record<string, unknown>) => Record<string, unknown>;
  /** The CCB fields a record needs to be CREATED — checked against what the first records produce under the mapping. */
  requiredFields?: readonly string[];
}

export interface BodyInspection {
  checks: ContractCheck[];
  recordCount?: number;
  hasMore?: boolean;
  sampleFieldNames: string[];
}

const check = (id: string, severity: ContractCheck['severity'], ok: boolean, message: string): ContractCheck => ({ id, severity, ok, message });

/** The field names a person may be shown: text only, no control characters, none too long, none twice, at most `SAMPLE_FIELD_NAMES_MAX`. */
export function sanitizeFieldNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const raw of names) {
    // eslint-disable-next-line no-control-regex
    const name = String(raw).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, SAMPLE_FIELD_NAME_MAX_LENGTH);
    if (name) seen.add(name);
    if (seen.size >= SAMPLE_FIELD_NAMES_MAX) break;
  }
  return [...seen];
}

const plural = (count: number, one: string, many: string): string => (count === 1 ? one : many);

/** Looks at one parsed JSON answer the way a sync would read it. */
export function inspectBody(
  body: unknown,
  entityType: MappedEntityType,
  definition: ProfileEntityDefinition,
  input: { cursor?: string | null; pageSize: number },
  options: InspectOptions = {},
): BodyInspection {
  const selectors = definition.response;
  const list = readRecordList(body, definition);
  if (!list.ok) {
    return { checks: [check('records-list', 'error', false, selectors.recordsPath === '' ? 'The answer is not a list of records.' : `The answer holds no list of records at "${selectors.recordsPath}".`)], sampleFieldNames: [] };
  }
  const checks: ContractCheck[] = [check('records-list', 'error', true, selectors.recordsPath === '' ? 'The answer is a list of records.' : `The answer holds the list of records at "${selectors.recordsPath}".`)];

  const recordCount = list.value.length;
  // A page with nothing in it has the structure the sync reads but cannot show a record's: said, as a warning — it does not make the endpoint invalid.
  if (recordCount === 0) checks.push(check('records-sample', 'warning', false, 'The page holds no records, so the structure of a record could not be checked.'));
  const sampled = list.value.slice(0, INSPECT_SAMPLE_SIZE);
  const problems: Record<RecordProblem, number> = { not_object: 0, no_id: 0, no_fields: 0, bad_id: 0, bad_parent: 0 };
  const readable: NormalizedExternalRecord[] = [];
  sampled.forEach((entry, index) => {
    const record = readRecord(entry, entityType, index, selectors);
    if (record.ok) readable.push(record.value);
    else if (record.problem) problems[record.problem] += 1;
  });

  if (sampled.length > 0) {
    const of = `of ${sampled.length} sampled ${plural(sampled.length, 'record', 'records')}`;
    checks.push(check('record-object', 'error', problems.not_object === 0, problems.not_object === 0 ? 'Every sampled record is an object.' : `${problems.not_object} ${of} ${plural(problems.not_object, 'is', 'are')} not an object.`));
    checks.push(
      check('record-id', 'error', problems.no_id === 0, problems.no_id === 0 ? `Every sampled record has an id at "${selectors.idPath}".` : `${problems.no_id} ${of} ${plural(problems.no_id, 'has', 'have')} no text or number id at "${selectors.idPath}".`),
    );
    // A connection that identifies records by their numeric id says whether the ids it was sent are that — never silently assuming the provider already does.
    if (selectors.idFormat === 'numeric') {
      checks.push(
        check(
          'record-id-format',
          'error',
          problems.bad_id === 0,
          problems.bad_id === 0
            ? `Every sampled id at "${selectors.idPath}" is a whole number.`
            : `${problems.bad_id} ${of} ${plural(problems.bad_id, 'has', 'have')} an id at "${selectors.idPath}" that is not a whole number: this connection identifies records by their numeric id, so an id such as a business code is refused.`,
        ),
      );
      if (selectors.parentIdPath) {
        checks.push(
          check(
            'parent-id-format',
            'error',
            problems.bad_parent === 0,
            problems.bad_parent === 0
              ? `Every parent reference at "${selectors.parentIdPath}" is a whole number.`
              : `${problems.bad_parent} ${of} ${plural(problems.bad_parent, 'names', 'name')} its parent at "${selectors.parentIdPath}" with something that is not a whole number: this connection identifies records by their numeric id.`,
          ),
        );
      }
    }
    const fieldsWhere = selectors.fieldsPath === '' ? 'the record itself' : `"${selectors.fieldsPath}"`;
    checks.push(
      check('record-fields', 'error', problems.no_fields === 0, problems.no_fields === 0 ? `Every sampled record has its fields at ${fieldsWhere}.` : `${problems.no_fields} ${of} ${plural(problems.no_fields, 'has', 'have')} no fields object at ${fieldsWhere}.`),
    );
  }

  // The parent of a record decides where it is created: a property under its community, a unit under its property, a meter under its property or master meter.
  if (PARENT_ENTITY_TYPE[entityType]) {
    if (!selectors.parentIdPath) {
      checks.push(check('parent-id', 'warning', false, `The provider profile names no parent id for ${entityType}, so a record cannot be created under its ${PARENT_ENTITY_TYPE[entityType]}.`));
    } else if (readable.length > 0) {
      const withoutParent = readable.filter((record) => record.parentExternalId === undefined).length;
      checks.push(
        check(
          'parent-id',
          'warning',
          withoutParent === 0,
          withoutParent === 0 ? `Every sampled record names its parent at "${selectors.parentIdPath}".` : `${withoutParent} of ${readable.length} readable ${plural(readable.length, 'record', 'records')} name no parent at "${selectors.parentIdPath}"; a record is created under its parent, so those would fail.`,
        ),
      );
    }
  }

  // Incremental sync compares the provider's own change times with what CCB holds.
  if (definition.params.updatedSince && selectors.updatedAtPath && readable.length > 0) {
    const readableTimes = readable.filter((record) => record.externalUpdatedAt !== undefined).length;
    checks.push(
      check(
        'updated-at',
        'warning',
        readableTimes > 0,
        readableTimes > 0 ? `Records carry a readable change time at "${selectors.updatedAtPath}".` : `No sampled record has a readable change time at "${selectors.updatedAtPath}", so an incremental sync cannot tell what changed.`,
      ),
    );
  }

  // Paging: can the next page be reached, and does the provider respect the page size it was asked for?
  const paging = readPaging(body, definition, { cursor: input.cursor ?? null, pageSize: definition.params.pageSize ? input.pageSize : undefined, recordCount });
  if (definition.pagination.type === 'cursor') {
    const stuck = paging.hasMore && paging.nextCursor === null;
    checks.push(
      check(
        'paging',
        'error',
        !stuck,
        stuck ? `The answer says there is another page but names no cursor at "${definition.pagination.nextCursorPath}": a synchronization could never reach it.` : 'The answer names where the next page starts, or says there is none.',
      ),
    );
  }
  // A page-number scheme that reads the end of the list from a page count the answer states: say whether this answer does state it (and how many pages it says there are), or what the end is read from instead.
  if (definition.pagination.type === 'page' && definition.pagination.totalPagesPath !== undefined) {
    const totalPages = readTotalPages(body, definition.pagination);
    const fallback = definition.pagination.hasMorePath !== undefined ? 'its has-more path' : definition.params.pageSize ? 'a page shorter than the page size' : 'nothing (name a has-more path or a page size)';
    checks.push(
      check(
        'paging-total',
        'warning',
        totalPages !== undefined,
        totalPages !== undefined
          ? `The answer states ${totalPages} page${totalPages === 1 ? '' : 's'} in all at "${definition.pagination.totalPagesPath}".`
          : `The answer holds no page count at "${definition.pagination.totalPagesPath}", so the end of the list is read from ${fallback}.`,
      ),
    );
  }
  if (definition.params.pageSize && recordCount > input.pageSize) {
    checks.push(check('page-size', 'warning', false, `The endpoint returned more records than the page size asked for (${recordCount} instead of at most ${input.pageSize}).`));
  }

  // Can the CCB fields a new record needs be produced from what the provider sends, under the mapping the source will use?
  if (options.requiredFields && options.requiredFields.length > 0 && readable.length > 0) {
    const mapping = options.mapping ?? {};
    const missing = new Set<string>();
    for (const record of readable) {
      const produced = options.mapFields ? options.mapFields(record.fields) : applyFieldMapping(record.fields, mapping);
      for (const field of options.requiredFields) {
        const value = produced[field];
        if (value === undefined || value === null || value === '') missing.add(field);
      }
    }
    checks.push(
      check(
        'required-fields',
        'warning',
        missing.size === 0,
        missing.size === 0
          ? `The CCB fields a new ${entityType} record needs (${options.requiredFields.join(', ')}) can be produced from the sampled records.`
          : `The CCB ${plural(missing.size, 'field', 'fields')} ${[...missing].join(', ')} could not be produced from every sampled record: map a field of the provider to ${plural(missing.size, 'it', 'each')}, or new ${entityType} records cannot be created.`,
      ),
    );
  }

  return {
    checks,
    recordCount,
    hasMore: paging.hasMore,
    sampleFieldNames: readable.length > 0 ? sanitizeFieldNames(Object.keys(readable[0].fields)) : [],
  };
}
