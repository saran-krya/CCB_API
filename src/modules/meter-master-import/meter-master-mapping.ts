import { createHash } from 'crypto';
import { isValidDateFormat, parseDateTime } from '../reading-ingestion/mapping/date-parser';
import { readField } from '../reading-ingestion/mapping/field-mapper';
import { CsvOptions, PAYLOAD_FORMATS, PayloadFormat, RawRecord, XlsxOptions } from '../reading-ingestion/mapping/mapping.types';

/**
 * The FIELD MAPPING of a provider's meter master data: which column / path of the provider's file or payload holds which CCB field, and how the provider's property and
 * unit references identify CCB properties and units. Providers differ, so nothing here assumes any provider's names or formats — the administrator supplies them.
 * It is plain data (never code) and is validated strictly: an unknown setting is an error, not silently ignored.
 */
export const MASTER_FIELD_KEYS = ['externalMeterId', 'serialNumber', 'manufacturer', 'model', 'propertyRef', 'unitRef', 'installedAt', 'additionalIdentifier'] as const;
export type MasterFieldKey = (typeof MASTER_FIELD_KEYS)[number];

/** Exactly one of `from` (a column header, or a path within one record of a JSON / XML payload) or `const` (the same text for every record). */
export interface MasterFieldRule {
  from?: string;
  const?: string;
}

export interface MasterMatchingConfig {
  /** What the provider's property reference is compared with. */
  propertyKey: 'property_code' | 'property_name';
  /** What the provider's unit reference is compared with (within the property, except a unit code, which is unique on its own). */
  unitKey: 'unit_number' | 'unit_code';
  /** Only when configured: the CCB meter field the record's additional identifier is compared with (exactly, and it must match one meter). */
  additionalIdentifier?: 'sub_meter_code' | 'm_bus_address';
  /** A record without a serial number may be matched on its verified property / unit alone (the unit's active meter). Default true. */
  unitOnly: boolean;
}

export interface MeterMasterMapping {
  version: 1;
  format: PayloadFormat;
  csv?: CsvOptions;
  xlsx?: XlsxOptions;
  /** json / xml: the path to the array / repeated element holding one meter each. */
  recordsPath?: string;
  fields: { externalMeterId: MasterFieldRule } & Partial<Record<Exclude<MasterFieldKey, 'externalMeterId'>, MasterFieldRule>>;
  /** How the installation date is written (`iso`, `DD/MM/YYYY` …). Default `iso`. */
  installedAtFormat: string;
  matching: MasterMatchingConfig;
}

export interface MasterMappingIssue {
  path: string;
  message: string;
}

export const DEFAULT_MASTER_MATCHING: MasterMatchingConfig = { propertyKey: 'property_code', unitKey: 'unit_number', unitOnly: true };

/** A starting point for the form (the administrator fills in the provider's column names). */
export const DEFAULT_MASTER_MAPPING: MeterMasterMapping = {
  version: 1,
  format: 'csv',
  fields: { externalMeterId: { from: '' } },
  installedAtFormat: 'iso',
  matching: { ...DEFAULT_MASTER_MATCHING },
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const FIELD_LIMITS: Record<MasterFieldKey, number> = { externalMeterId: 100, serialNumber: 100, manufacturer: 100, model: 100, propertyRef: 160, unitRef: 100, installedAt: 40, additionalIdentifier: 100 };

function unknownKeys(value: Record<string, unknown>, allowed: readonly string[], path: string, issues: MasterMappingIssue[]): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) issues.push({ path: `${path}.${key}`, message: `"${key}" is not a setting of the meter master mapping.` });
}

/** Validates an administrator-supplied mapping and returns it with its defaults applied. */
export function validateMasterMapping(input: unknown): { ok: boolean; config?: MeterMasterMapping; issues: MasterMappingIssue[] } {
  const issues: MasterMappingIssue[] = [];
  if (!isObject(input)) return { ok: false, issues: [{ path: 'mapping', message: 'The mapping must be an object.' }] };
  unknownKeys(input, ['version', 'format', 'csv', 'xlsx', 'recordsPath', 'fields', 'installedAtFormat', 'matching'], 'mapping', issues);
  if (input.version !== undefined && input.version !== 1) issues.push({ path: 'mapping.version', message: 'Only version 1 exists.' });

  const format = input.format;
  if (typeof format !== 'string' || !(PAYLOAD_FORMATS as readonly string[]).includes(format)) issues.push({ path: 'mapping.format', message: `The format must be one of ${PAYLOAD_FORMATS.join(', ')}.` });

  let csv: CsvOptions | undefined;
  if (input.csv !== undefined) {
    if (!isObject(input.csv)) issues.push({ path: 'mapping.csv', message: 'CSV options must be an object.' });
    else {
      unknownKeys(input.csv, ['delimiter', 'encoding', 'hasHeader', 'headers', 'skipLines', 'quote'], 'mapping.csv', issues);
      csv = input.csv as CsvOptions;
      if (csv.delimiter !== undefined && (typeof csv.delimiter !== 'string' || csv.delimiter.length !== 1)) issues.push({ path: 'mapping.csv.delimiter', message: 'The delimiter is one character.' });
      if (csv.skipLines !== undefined && (!Number.isInteger(csv.skipLines) || csv.skipLines < 0 || csv.skipLines > 1000)) issues.push({ path: 'mapping.csv.skipLines', message: 'Skip 0-1000 lines.' });
    }
  }
  let xlsx: XlsxOptions | undefined;
  if (input.xlsx !== undefined) {
    if (!isObject(input.xlsx)) issues.push({ path: 'mapping.xlsx', message: 'Excel options must be an object.' });
    else {
      unknownKeys(input.xlsx, ['sheet', 'headerRow'], 'mapping.xlsx', issues);
      xlsx = input.xlsx as XlsxOptions;
    }
  }
  if (input.recordsPath !== undefined && (typeof input.recordsPath !== 'string' || input.recordsPath.length > 200)) issues.push({ path: 'mapping.recordsPath', message: 'The records path is text of at most 200 characters.' });

  const fields: Record<string, MasterFieldRule> = {};
  if (!isObject(input.fields)) issues.push({ path: 'mapping.fields', message: 'Name the fields.' });
  else {
    unknownKeys(input.fields, MASTER_FIELD_KEYS, 'mapping.fields', issues);
    for (const key of MASTER_FIELD_KEYS) {
      const rule = (input.fields as Record<string, unknown>)[key];
      if (rule === undefined) continue;
      if (!isObject(rule)) {
        issues.push({ path: `mapping.fields.${key}`, message: 'A field is { "from": "<column or path>" } or { "const": "<text>" }.' });
        continue;
      }
      unknownKeys(rule, ['from', 'const'], `mapping.fields.${key}`, issues);
      const from = typeof rule.from === 'string' ? rule.from.trim() : undefined;
      const constant = typeof rule.const === 'string' || typeof rule.const === 'number' ? String(rule.const).trim() : undefined;
      if ((from === undefined) === (constant === undefined)) {
        if (from === undefined) issues.push({ path: `mapping.fields.${key}`, message: key === 'externalMeterId' ? 'Name the column or path that holds the provider\'s meter identifier.' : 'Give "from" or "const".' });
        else issues.push({ path: `mapping.fields.${key}`, message: 'Give "from" or "const", not both.' });
        continue;
      }
      if (from !== undefined && (from === '' || from.length > 200)) {
        if (key !== 'externalMeterId' && from === '') continue; // an empty optional field is simply not mapped
        issues.push({ path: `mapping.fields.${key}`, message: key === 'externalMeterId' ? 'Name the column or path that holds the provider\'s meter identifier.' : 'The column or path is 1-200 characters.' });
        continue;
      }
      if (constant !== undefined && constant.length > FIELD_LIMITS[key]) {
        issues.push({ path: `mapping.fields.${key}`, message: `The fixed value is longer than ${FIELD_LIMITS[key]} characters.` });
        continue;
      }
      fields[key] = from !== undefined ? { from } : { const: constant };
    }
    if (!fields.externalMeterId && !issues.some((i) => i.path === 'mapping.fields.externalMeterId')) issues.push({ path: 'mapping.fields.externalMeterId', message: 'Name the column or path that holds the provider\'s meter identifier.' });
  }

  const installedAtFormat = input.installedAtFormat === undefined ? 'iso' : input.installedAtFormat;
  if (typeof installedAtFormat !== 'string' || !isValidDateFormat(installedAtFormat)) issues.push({ path: 'mapping.installedAtFormat', message: 'Use "iso" or a date format such as DD/MM/YYYY.' });

  const matching: MasterMatchingConfig = { ...DEFAULT_MASTER_MATCHING };
  if (input.matching !== undefined) {
    if (!isObject(input.matching)) issues.push({ path: 'mapping.matching', message: 'The matching rules must be an object.' });
    else {
      const m = input.matching;
      unknownKeys(m, ['propertyKey', 'unitKey', 'additionalIdentifier', 'unitOnly'], 'mapping.matching', issues);
      // a saved mapping may still say `business_code` (the generic code every entity once had): it is read as the entity's own code and written back that way
      if (m.propertyKey !== undefined) {
        if (m.propertyKey === 'property_code' || m.propertyKey === 'business_code') matching.propertyKey = 'property_code';
        else if (m.propertyKey === 'property_name') matching.propertyKey = 'property_name';
        else issues.push({ path: 'mapping.matching.propertyKey', message: 'The provider\'s property reference is compared with property_code or property_name.' });
      }
      if (m.unitKey !== undefined) {
        if (m.unitKey === 'unit_number') matching.unitKey = 'unit_number';
        else if (m.unitKey === 'unit_code' || m.unitKey === 'business_code') matching.unitKey = 'unit_code';
        else issues.push({ path: 'mapping.matching.unitKey', message: 'The provider\'s unit reference is compared with unit_number or unit_code.' });
      }
      if (m.additionalIdentifier !== undefined && m.additionalIdentifier !== null && m.additionalIdentifier !== '') {
        if (m.additionalIdentifier === 'sub_meter_code' || m.additionalIdentifier === 'business_code') matching.additionalIdentifier = 'sub_meter_code';
        else if (m.additionalIdentifier === 'm_bus_address') matching.additionalIdentifier = 'm_bus_address';
        else issues.push({ path: 'mapping.matching.additionalIdentifier', message: 'An additional identifier is compared with a CCB meter\'s sub_meter_code or m_bus_address.' });
      }
      if (m.unitOnly !== undefined) {
        if (typeof m.unitOnly === 'boolean') matching.unitOnly = m.unitOnly;
        else issues.push({ path: 'mapping.matching.unitOnly', message: 'unitOnly is true or false.' });
      }
    }
  }
  if (matching.additionalIdentifier && !fields.additionalIdentifier) issues.push({ path: 'mapping.fields.additionalIdentifier', message: 'Name the column or path of the additional identifier you configured to match on.' });

  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    issues,
    config: {
      version: 1,
      format: format as PayloadFormat,
      ...(csv ? { csv } : {}),
      ...(xlsx ? { xlsx } : {}),
      ...(typeof input.recordsPath === 'string' && input.recordsPath.trim() ? { recordsPath: input.recordsPath.trim() } : {}),
      fields: fields as MeterMasterMapping['fields'],
      installedAtFormat: installedAtFormat as string,
      matching,
    },
  };
}

/** One provider row, read through the mapping. `problems` is non-empty for a row that cannot be used at all. */
export interface NormalizedMasterRecord {
  rowRef: string;
  externalMeterId: string | null;
  serialNumber: string | null;
  manufacturer: string | null;
  model: string | null;
  propertyRef: string | null;
  unitRef: string | null;
  installedAt: string | null;
  additionalIdentifier: string | null;
  raw: Record<string, unknown>;
  /** `externalMeterId`, or `invalid:<hash of the row>` for a row that has none (so the same bad row is stored once). */
  recordKey: string;
  /** SHA-256 of the normalised fields and the matching rules: the same details under the same rules = nothing changed. */
  contentHash: string;
  problems: string[];
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const RAW_JSON_LIMIT = 20_000;

/** Reads every parsed row through the mapping. Never throws for a bad row: the row carries its `problems`. */
export function normalizeMasterRecords(records: readonly RawRecord[], mapping: MeterMasterMapping, timezone: string): NormalizedMasterRecord[] {
  const matchingFingerprint = JSON.stringify(mapping.matching);
  return records.map((record) => {
    const problems: string[] = [];
    const read = (key: MasterFieldKey): string | null => {
      const rule = mapping.fields[key];
      if (!rule) return null;
      let text: string;
      try {
        text = readField(record, rule, { format: mapping.format }, {}).trim();
      } catch (err) {
        problems.push(`${key}: ${err instanceof Error ? err.message : 'could not be read'}`);
        return null;
      }
      if (text === '') return null;
      if (text.length > FIELD_LIMITS[key]) {
        problems.push(`${key} is longer than ${FIELD_LIMITS[key]} characters`);
        return null;
      }
      return text;
    };

    const externalMeterId = read('externalMeterId');
    const serialNumber = read('serialNumber');
    const manufacturer = read('manufacturer');
    const model = read('model');
    const propertyRef = read('propertyRef');
    const unitRef = read('unitRef');
    const additionalIdentifier = read('additionalIdentifier');
    const installedRaw = read('installedAt');
    let installedAt: string | null = null;
    if (installedRaw) {
      const parsed = parseDateTime(installedRaw, { format: mapping.installedAtFormat, timezone });
      if (parsed.ok) installedAt = parsed.date;
      else problems.push(`installation date: ${parsed.reason}`);
    }
    if (!externalMeterId) problems.push('the provider\'s meter identifier is missing');

    const data = isObject(record.data) ? record.data : { value: record.data };
    const rawText = JSON.stringify(data);
    const raw = rawText.length > RAW_JSON_LIMIT ? { _truncated: true, _note: `The row is larger than ${RAW_JSON_LIMIT} characters; the original file has it whole.` } : (data as Record<string, unknown>);
    const fields = [externalMeterId, serialNumber, manufacturer, model, propertyRef, unitRef, installedAt, additionalIdentifier];
    return {
      rowRef: record.ref,
      externalMeterId,
      serialNumber,
      manufacturer,
      model,
      propertyRef,
      unitRef,
      installedAt,
      additionalIdentifier,
      raw,
      recordKey: externalMeterId ?? `invalid:${sha256(rawText)}`,
      contentHash: sha256(JSON.stringify([fields, matchingFingerprint, problems])),
      problems,
    };
  });
}
