import { MappedEntityType } from '../entities/entity-source-mapping.entity';

/**
 * What a record from an external system must look like BEFORE CCB writes any of it: every owned field is checked against what the database column can hold (length, whole number, allowed words). A value
 * that does not fit is reported, in words, with the field named — never cut off to fit, never replaced by a default, never dropped. The caller turns each problem into a failed record the administrator can read.
 *
 * THE SOURCE'S VALUES ARE KEPT AS THEY WERE SENT (docs/SOURCE_DATA_PRESERVATION.md). Text is NOT trimmed, re-cased, de-duplicated or cut; an empty text stays empty text and a null stays null (a field the
 * record did not carry is not here at all, so it is never written). The only changes made are the ones a typed column makes unavoidable, and each of them is REPORTED in `notes` instead of happening quietly:
 *   - a number sent as text is read as that number (the column is numeric);
 *   - a decimal with more places than the column holds is rounded to the column's places — the value as sent is kept in the source record (EntitySourceMapping.sourceRecord);
 *   - a category word is matched to CCB's own category code without regard to case ("Residential" → `residential`) — CCB's code is its internal representation of the category, the source's word is kept in
 *     the source record.
 *
 * Pure: no database, no network. The limits are the column definitions of `communities`, `properties` and `units` (baseline migration), so a value that passes here is a value the table accepts.
 */

export interface MasterDataValidation {
  /** The fields to write: only the ones the record carried. */
  fields: Record<string, unknown>;
  errors: string[];
  /** What was not stored exactly as sent, in words — never an error. The record is written; the history says what differs and where the value as sent is kept. */
  notes: string[];
}

type FieldRule =
  | { kind: 'text'; max: number; required?: boolean; identifier?: boolean }
  | { kind: 'email'; max: number }
  | { kind: 'integer'; min: number; max: number; required?: boolean }
  | { kind: 'decimal'; min: number; max: number; decimals: number }
  | { kind: 'enum'; values: readonly string[]; required?: boolean }
  | { kind: 'boolean' }
  | { kind: 'text_list'; maxItems: number; maxLength: number };

const CONTACT_FIELDS: Record<string, FieldRule> = {
  description: { kind: 'text', max: 10_000 },
  location: { kind: 'text', max: 255 },
  address: { kind: 'text', max: 255 },
  city: { kind: 'text', max: 100 },
  state: { kind: 'text', max: 100 },
  zipCode: { kind: 'text', max: 20 },
  country: { kind: 'text', max: 100 },
  contactPerson: { kind: 'text', max: 160 },
  contactEmail: { kind: 'email', max: 160 },
  contactPhone: { kind: 'text', max: 30 },
};

export const PROPERTY_TYPE_VALUES = ['residential', 'commercial', 'mixed'] as const;
export const UNIT_TYPE_VALUES = ['apartment', 'studio', 'office', 'shop', 'garage'] as const;

const RULES: Partial<Record<MappedEntityType, Record<string, FieldRule>>> = {
  [MappedEntityType.COMMUNITY]: {
    name: { kind: 'text', max: 160, required: true },
    // the community's own code (communities.code, 50 characters): required, kept exactly as sent
    communityCode: { kind: 'text', max: 50, required: true },
    ...CONTACT_FIELDS,
  },
  [MappedEntityType.PROPERTY]: {
    name: { kind: 'text', max: 160, required: true },
    // the property's own code (properties.property_code, 50 characters): required, kept exactly as sent
    propertyCode: { kind: 'text', max: 50, required: true },
    propertyType: { kind: 'enum', values: PROPERTY_TYPE_VALUES },
    numberOfFloors: { kind: 'integer', min: 1, max: 32_767 },
    ...CONTACT_FIELDS,
  },
  [MappedEntityType.UNIT]: {
    unitNumber: { kind: 'text', max: 50, required: true },
    // the code the unit's source gives it (units.unit_code, 50 characters): kept exactly as sent; a blank one is a code NOT sent, so it never clears the code the unit holds
    unitCode: { kind: 'text', max: 50, identifier: true },
    floorNumber: { kind: 'integer', min: -32_768, max: 32_767, required: true },
    unitType: { kind: 'enum', values: UNIT_TYPE_VALUES, required: true },
    unitSize: { kind: 'decimal', min: 0, max: 99_999_999.99, decimals: 2 },
    bedrooms: { kind: 'integer', min: 0, max: 255 },
    bathrooms: { kind: 'integer', min: 0, max: 255 },
    balcony: { kind: 'boolean' },
    parkingSpaces: { kind: 'integer', min: 0, max: 255 },
    amenities: { kind: 'text_list', maxItems: 50, maxLength: 80 },
    description: { kind: 'text', max: 10_000 },
  },
};

/**
 * Columns that carry a DATABASE DEFAULT, which fills them when a record is created without the field. A source that does not send the field must not be given a value it never sent:
 *   - `nullable`: the column can hold NULL, so a created record is written with NULL explicitly (the default is never injected);
 *   - `required`: the column is NOT NULL, so it cannot be left empty and CCB's default has to stand in — the history of the created record says so, and the source record shows the source sent nothing.
 */
export const DEFAULTED_FIELDS: Partial<Record<MappedEntityType, { nullable: readonly string[]; required: readonly string[] }>> = {
  [MappedEntityType.COMMUNITY]: { nullable: ['country'], required: [] },
  [MappedEntityType.PROPERTY]: { nullable: [], required: ['propertyType', 'numberOfFloors'] },
  [MappedEntityType.UNIT]: { nullable: [], required: ['balcony', 'parkingSpaces'] },
};

/** What a created record of this type needs said about its defaults: the fields to write as NULL, and those CCB's default has to fill — only the ones the record did not carry. */
export function unsuppliedDefaults(entityType: MappedEntityType, fields: Record<string, unknown>): { asNull: string[]; filledByDefault: string[] } {
  const defaults = DEFAULTED_FIELDS[entityType];
  const missing = (name: string) => !(name in fields);
  return { asNull: (defaults?.nullable ?? []).filter(missing), filledByDefault: (defaults?.required ?? []).filter(missing) };
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const TRUE_WORDS = new Set(['true', 'yes', 'y', '1']);
const FALSE_WORDS = new Set(['false', 'no', 'n', '0']);

const isMissing = (value: unknown): boolean => value === undefined || value === null;
/** Nothing to read as a number, a category or a yes/no: empty or only spaces (an empty cell of a file). Text fields never use this — an empty text is a value. */
const isBlank = (value: unknown): boolean => isMissing(value) || (typeof value === 'string' && value.trim() === '');

/** The text of a value, EXACTLY as sent. An identifier that arrives as a number (a unit number 1204, a code 7) is the text of that number. */
function readText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

/** How many places a number is written with (as text or as a number); undefined when it is written in a form that has no plain decimal part (an exponent). */
function placesOf(value: unknown): number | undefined {
  const text = typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
  if (/e/i.test(text)) return undefined;
  const dot = text.indexOf('.');
  return dot < 0 ? 0 : text.length - dot - 1;
}

const sent = (value: unknown): string => (typeof value === 'string' ? value : String(value)).slice(0, 40);

/** Validates the owned fields of one record, keeping each value as the source sent it (see the header). Fields the entity type has no rule for are passed through untouched (the allow-list has already decided what may be written). */
export function validateMasterDataFields(entityType: MappedEntityType, fields: Record<string, unknown>): MasterDataValidation {
  const rules = RULES[entityType];
  if (!rules) return { fields, errors: [], notes: [] };
  const out: Record<string, unknown> = {};
  const errors: string[] = [];
  const notes: string[] = [];

  for (const [name, value] of Object.entries(fields)) {
    const rule = rules[name];
    if (!rule) {
      out[name] = value;
      continue;
    }
    // An identifier that is empty (or only spaces) is not a code: it is treated as NOT sent — never written as an empty string, never clearing the code the record already holds.
    if ('identifier' in rule && rule.identifier && isBlank(value)) continue;
    const isText = rule.kind === 'text' || rule.kind === 'email';
    const required = 'required' in rule && rule.required;
    // An identifier or name that is empty (or only spaces) says nothing: a required field must carry something.
    if (required && isBlank(value)) {
      errors.push(`${name} is required and is empty.`);
      continue;
    }
    // null stays null (the source said "no value"); for a text field an EMPTY text stays an empty text, spaces and all. Everything else that is empty has no number / category / yes-no to read, so it is no value.
    if (isMissing(value) || (!isText && isBlank(value))) {
      out[name] = null;
      continue;
    }
    switch (rule.kind) {
      case 'text': {
        const text = readText(value);
        if (text === undefined) errors.push(`${name} must be text.`);
        else if (text.length > rule.max) errors.push(`${name} is too long (${text.length} characters; at most ${rule.max}).`);
        else if (CONTROL_CHARACTERS.test(text)) errors.push(`${name} contains control characters.`);
        else out[name] = text;
        break;
      }
      case 'email': {
        const text = readText(value);
        if (text === undefined || (text !== '' && !EMAIL.test(text))) errors.push(`${name} is not a valid e-mail address.`);
        else if (text.length > rule.max) errors.push(`${name} is too long (at most ${rule.max} characters).`);
        else out[name] = text;
        break;
      }
      case 'integer': {
        const number = typeof value === 'number' ? value : typeof value === 'string' && /^-?\d+(\.0+)?$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
        if (!Number.isInteger(number)) errors.push(`${name} must be a whole number.`);
        else if (number < rule.min || number > rule.max) errors.push(`${name} must be from ${rule.min} to ${rule.max} (got ${number}).`);
        else out[name] = number;
        break;
      }
      case 'decimal': {
        const number = typeof value === 'number' ? value : typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
        if (!Number.isFinite(number)) errors.push(`${name} must be a number.`);
        else if (number < rule.min || number > rule.max) errors.push(`${name} must be from ${rule.min} to ${rule.max} (got ${number}).`);
        else {
          const stored = Math.round(number * 10 ** rule.decimals) / 10 ** rule.decimals;
          const places = placesOf(value);
          // the column holds `decimals` places: more is rounded to them, and that is said (the value as sent is kept in the source record), never done quietly
          if (places === undefined ? stored !== number : places > rule.decimals) notes.push(`${name} ${sent(value)} is stored as ${stored} (the column keeps ${rule.decimals} decimal places); the value sent is kept in the source record.`);
          out[name] = stored;
        }
        break;
      }
      case 'enum': {
        const text = readText(value);
        const code = text?.toLowerCase();
        if (text === undefined || code === undefined || !rule.values.includes(code)) errors.push(`${name} must be one of ${rule.values.join(', ')} (got "${sent(value)}").`);
        else {
          if (text !== code) notes.push(`${name} "${sent(text)}" is stored as CCB's category "${code}"; the word sent is kept in the source record.`);
          out[name] = code;
        }
        break;
      }
      case 'boolean': {
        if (typeof value === 'boolean') out[name] = value;
        else {
          const word = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim().toLowerCase() : '';
          if (TRUE_WORDS.has(word)) out[name] = true;
          else if (FALSE_WORDS.has(word)) out[name] = false;
          else errors.push(`${name} must be true or false.`);
        }
        break;
      }
      case 'text_list': {
        // A list the source sent as a list is kept item for item — nothing trimmed, nothing de-duplicated, nothing dropped. Only a list written as ONE comma-separated text is split (that is its syntax), each piece without
        // the spaces that follow a comma and without the empty pieces between two commas.
        const items = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',').map((piece) => piece.trim()).filter((piece) => piece !== '') : null;
        if (items === null) {
          errors.push(`${name} must be a list of words.`);
          break;
        }
        const read = items.map((item) => readText(item));
        if (read.some((item) => item === undefined)) errors.push(`${name} must be a list of words.`);
        else if (read.length > rule.maxItems) errors.push(`${name} has too many entries (at most ${rule.maxItems}).`);
        else if (read.some((item) => (item as string).length > rule.maxLength)) errors.push(`${name} has an entry longer than ${rule.maxLength} characters.`);
        else out[name] = read as string[];
        break;
      }
    }
  }
  return { fields: out, errors, notes };
}

/** The natural key the database and the adoption step identify a record by (never an id). `null` when the record does not carry enough to have one. */
export function naturalKeyOf(entityType: MappedEntityType, fields: Record<string, unknown>): { communityCode?: string; propertyCode?: string; unitNumber?: string } | null {
  if (entityType === MappedEntityType.COMMUNITY) {
    return typeof fields.communityCode === 'string' && fields.communityCode !== '' ? { communityCode: fields.communityCode } : null;
  }
  if (entityType === MappedEntityType.PROPERTY) {
    return typeof fields.propertyCode === 'string' && fields.propertyCode !== '' ? { propertyCode: fields.propertyCode } : null;
  }
  if (entityType === MappedEntityType.UNIT) {
    return typeof fields.unitNumber === 'string' && fields.unitNumber !== '' ? { unitNumber: fields.unitNumber } : null;
  }
  return null;
}
