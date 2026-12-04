import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { NormalizedExternalRecord, InvalidExternalRecord } from '../adapters/provider-adapter.interface';
import { readRecord } from '../adapters/profile-response';
import { ResponseSelectors } from '../provider-profile/provider-profile.types';
import { TABLE_FORMAT_DEFAULTS } from '../provider-profile/table-format';
import { DEFAULT_INACTIVE_VALUES } from '../provider-profile/connector-settings';

/**
 * FILE LAYOUT — what each column of an uploaded file means, per entity type. A source that is fed by files says, in its connector settings, which COLUMN is the record's id, its parent in the same source, its
 * second identifier, its change time and its status; everything else in the row is the record's data under the file's own column names, which the source's field mapping turns into CCB fields exactly as it does
 * for an API's answer. A file row is read by the very function a REST answer is (`readRecord`), so an id, a parent, an alias and a "no longer in use" marker mean the same thing whichever way a record arrived.
 *
 * Column names are matched ignoring case, spaces and punctuation ("Community ID", "community_id" and "COMMUNITY-ID" are one column), on both sides: the names a person typed in the settings and the
 * header of the file. Where a source states nothing, the conventional names apply (`id`, `updated_at`, `community_id`, `property_id`, `master_meter_id`) — the same ones a table-based API uses — so an export
 * that follows CCB's own naming needs no settings at all.
 *
 * Names only: nothing here names a host, a path or a credential. Pure — no I/O.
 */

export const FILE_IMPORT_LIMITS = {
  maxBytes: 10 * 1024 * 1024,
  maxRows: 20_000,
  /** The most rows a PREVIEW evaluates (it reads the database for every row; the import itself runs in the background and has no such limit). */
  previewRows: 2_000,
  /** The most problem rows a preview lists by name (the counts cover every row it evaluated). */
  previewSamples: 50,
} as const;

export interface FileEntityLayout {
  /** The column that is the record's external id. */
  idField?: string;
  /** The column that names the record's parent in the SAME source (a property's community, a unit's property, a sub meter's master meter). Not used for a community or a master meter. */
  parentIdField?: string;
  /** The column that holds a second identifier of the record (the system's own primary key, say), by which a reference from another record of this source may also find it. */
  aliasField?: string;
  /** The column that says when the row last changed (an ISO date or date-time). */
  updatedAtField?: string;
  /** The column that holds the record's status, and the values that mean "no longer in use". */
  statusField?: string;
  inactiveValues?: string[];
  /** A column whose non-empty value means the record was deleted at the source. */
  deletedAtField?: string;
}

export interface FileImportSettings {
  entities?: Partial<Record<MappedEntityType, FileEntityLayout>>;
}

const FILE_LAYOUT_KEYS = ['idField', 'parentIdField', 'aliasField', 'updatedAtField', 'statusField', 'inactiveValues', 'deletedAtField'] as const;
const COLUMN_NAME_MAX = 100;
const INACTIVE_VALUES_MAX = 20;
const ENTITY_TYPES = new Set<string>(Object.values(MappedEntityType));
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A column name in the form columns are compared in: lower case, every run of characters that are not letters or digits one underscore, none at either end. "Community ID" → "community_id". */
export function normalizeColumnName(name: string): string {
  return name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '_')
    .replace(/^_+|_+$/g, '');
}

/** What is wrong with the file settings a caller wants to store, in words — undefined when they are acceptable (`undefined` / `null`: none, acceptable). */
export function validateFileImportSettings(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) return 'The file settings must be an object.';
  const { entities, ...others } = raw;
  const [unknownKey] = Object.keys(others);
  if (unknownKey) return `"${unknownKey.slice(0, 40)}" is not a setting of a source that imports files (only the column of each entity type can be named).`;
  if (entities === undefined) return undefined;
  if (!isPlainObject(entities)) return 'The columns must be an object of entity type → column names.';
  for (const [type, layout] of Object.entries(entities)) {
    if (!ENTITY_TYPES.has(type)) return `"${type.slice(0, 40)}" is not an entity type CCB imports.`;
    if (!isPlainObject(layout)) return `The columns for ${type} must be an object.`;
    const [unknownLayoutKey] = Object.keys(layout).filter((key) => !(FILE_LAYOUT_KEYS as readonly string[]).includes(key));
    if (unknownLayoutKey) return `Unknown setting "${unknownLayoutKey.slice(0, 40)}" for ${type}.`;
    for (const key of ['idField', 'parentIdField', 'aliasField', 'updatedAtField', 'statusField', 'deletedAtField'] as const) {
      const value = layout[key];
      if (value === undefined) continue;
      if (typeof value !== 'string' || value.trim() === '' || value.length > COLUMN_NAME_MAX || CONTROL.test(value) || normalizeColumnName(value) === '') {
        return `The ${key.replace(/Field$/, '')} column for ${type} must be a column name (at most ${COLUMN_NAME_MAX} characters).`;
      }
    }
    const inactive = layout.inactiveValues;
    if (inactive !== undefined && (!Array.isArray(inactive) || inactive.length > INACTIVE_VALUES_MAX || inactive.some((value) => typeof value !== 'string' || value.trim() === '' || value.length > 40))) {
      return `The inactive values for ${type} must be a short list of words.`;
    }
  }
  return undefined;
}

/** The columns of an entity type as the file is read: what the source states, with the conventional names for what it does not. Names are normalised. */
export function effectiveFileLayout(settings: FileImportSettings | null | undefined, entityType: MappedEntityType): Required<Pick<FileEntityLayout, 'idField'>> & FileEntityLayout {
  const stated = settings?.entities?.[entityType] ?? {};
  const defaults = TABLE_FORMAT_DEFAULTS[entityType];
  const pick = (value: string | undefined, fallback: string | undefined): string | undefined => {
    const text = typeof value === 'string' ? normalizeColumnName(value) : '';
    if (text !== '') return text;
    return fallback ? normalizeColumnName(fallback) : undefined;
  };
  const optional = (value: string | undefined): string | undefined => {
    const text = typeof value === 'string' ? normalizeColumnName(value) : '';
    return text === '' ? undefined : text;
  };
  const inactive = Array.isArray(stated.inactiveValues) ? stated.inactiveValues.map((word) => word.trim().toLowerCase()).filter((word) => word !== '') : undefined;
  return {
    idField: pick(stated.idField, defaults?.idField) ?? 'id',
    parentIdField: pick(stated.parentIdField, defaults?.parentIdField),
    aliasField: optional(stated.aliasField),
    updatedAtField: pick(stated.updatedAtField, defaults?.updatedAtField),
    statusField: optional(stated.statusField),
    ...(inactive && inactive.length > 0 ? { inactiveValues: inactive } : {}),
    deletedAtField: optional(stated.deletedAtField),
  };
}

/** The selectors a file row of an entity type is read with — the shape a REST answer's records are read with, so the same function reads both. */
export function fileSelectorsFor(settings: FileImportSettings | null | undefined, entityType: MappedEntityType): ResponseSelectors {
  const layout = effectiveFileLayout(settings, entityType);
  return {
    recordsPath: '',
    idPath: layout.idField,
    ...(layout.updatedAtField ? { updatedAtPath: layout.updatedAtField, updatedAtFormat: 'iso' as const } : {}),
    ...(layout.parentIdField ? { parentIdPath: layout.parentIdField } : {}),
    ...(layout.aliasField ? { aliasIdPath: layout.aliasField } : {}),
    fieldsPath: '',
    keyStyle: 'snake_to_camel',
    ...(layout.statusField ? { statusPath: layout.statusField, inactiveValues: layout.inactiveValues && layout.inactiveValues.length > 0 ? layout.inactiveValues : [...DEFAULT_INACTIVE_VALUES] } : {}),
    ...(layout.deletedAtField ? { deletedAtPath: layout.deletedAtField } : {}),
  };
}

/** One row of a file as the reader gives it: where it is (`row 14`) and its cells by the file's own header. */
export interface FileRow {
  ref: string;
  data: Record<string, string>;
}

/** The row with its header normalised and EMPTY cells left out, so an empty cell is "not sent" (an optional column that is empty never clears or overwrites anything). A cell with content is kept EXACTLY as the file has it — spaces and case included. The first of two columns that normalise alike wins. */
export function normalizeRow(data: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [header, cell] of Object.entries(data)) {
    const name = normalizeColumnName(header);
    if (name === '' || name in out) continue;
    const text = typeof cell === 'string' ? cell : String(cell ?? '');
    if (text !== '') out[name] = text;
  }
  return out;
}

export interface ReadFileRows {
  records: NormalizedExternalRecord[];
  invalid: InvalidExternalRecord[];
}

/**
 * The file's rows read as records of `entityType`, row by row: a readable row is a record (its `sourceRow` says where it came from), a row that cannot be read — no id, a missing value — is reported with its
 * row and the reason, never dropped. A row with nothing in it is skipped (a spreadsheet's trailing blank rows are not records).
 */
export function readFileRows(rows: readonly FileRow[], entityType: MappedEntityType, settings: FileImportSettings | null | undefined): ReadFileRows {
  const selectors = fileSelectorsFor(settings, entityType);
  const records: NormalizedExternalRecord[] = [];
  const invalid: InvalidExternalRecord[] = [];
  for (const row of rows) {
    const data = normalizeRow(row.data);
    // a row whose cells are all empty or only spaces is a spreadsheet's trailing blank row, not a record
    if (Object.values(data).every((cell) => cell.trim() === '')) continue;
    const read = readRecord(data, entityType, 0, selectors);
    if (read.ok) {
      records.push({ ...read.value, sourceRow: row.ref });
    } else {
      const id = data[selectors.idPath];
      invalid.push({
        externalId: id ?? null,
        row: row.ref,
        message: read.problem === 'no_id' ? `No id: the "${selectors.idPath}" column is empty or missing in this row.` : read.message.replace(/^\S+ record at index 0 /, 'This row '),
      });
    }
  }
  return { records, invalid };
}
