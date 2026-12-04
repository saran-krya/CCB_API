import { isValidDateFormat, isValidTimeZone } from './date-parser';
import { isSafeRegex } from './field-mapper';
import { currentMeterKeyStrategy, FieldRule, MappingConfig, MappingIssue, METER_KEY_STRATEGIES, PAYLOAD_FORMATS, TransformStep } from './mapping.types';
import { isValidPath, parsePath } from './safe-path';
import { buildConversionTable } from './unit-normalization';

export interface MappingValidation {
  ok: boolean;
  issues: MappingIssue[];
  /** The mapping with every default applied; present only when `ok`. */
  config?: MappingConfig;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const TRANSFORM_OPS = ['trim', 'upper', 'lower', 'strip', 'replace', 'prefix', 'suffix', 'substring', 'extract'];
const MAX_TRANSFORMS = 10;
const MAX_JSON_BYTES = 64 * 1024;

/** The built-in preset that reproduces the existing SFTP file layout: columns meter_id, reading_date, reading_value, unit; date as YYYY-MM-DD.
 *  `strict` converts to kWh with the unit column; the legacy SFTP source uses passthrough (its files have always been taken as they come). */
export function standardFileMapping(options: { strict: boolean; format?: 'csv' | 'xlsx' } = { strict: true }): MappingConfig {
  return {
    version: 1,
    format: options.format ?? 'csv',
    fields: {
      meterKey: { from: 'meter_id' },
      readingDate: { from: 'reading_date' },
      value: { from: 'reading_value' },
      unit: { from: 'unit' },
    },
    meterKey: { strategy: 'sub_meter_code' },
    date: { format: 'YYYY-MM-DD', timezone: 'Asia/Dubai', pick: 'only' },
    value: { semantics: 'cumulative_register', decimalSeparator: '.' },
    units: { mode: options.strict ? 'strict' : 'passthrough', conversions: {} },
    frequency: 'daily',
  };
}

function onlyKeys(obj: Record<string, unknown>, allowed: readonly string[], path: string, issues: MappingIssue[]): void {
  for (const key of Object.keys(obj)) if (!allowed.includes(key)) issues.push({ path: `${path}.${key}`, message: `"${key}" is not a recognised setting.` });
}

function validateTransforms(raw: unknown, path: string, issues: MappingIssue[]): TransformStep[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_TRANSFORMS) {
    issues.push({ path, message: `transforms must be a list of at most ${MAX_TRANSFORMS} steps.` });
    return undefined;
  }
  const steps: TransformStep[] = [];
  raw.forEach((step, i) => {
    const p = `${path}[${i}]`;
    if (!isRecord(step) || typeof step.op !== 'string' || !TRANSFORM_OPS.includes(step.op)) {
      issues.push({ path: p, message: `a step is { "op": one of ${TRANSFORM_OPS.join(', ')} }.` });
      return;
    }
    const text = (key: string, max = 100) => typeof step[key] === 'string' && (step[key] as string).length <= max;
    switch (step.op) {
      case 'trim':
      case 'upper':
      case 'lower':
        onlyKeys(step, ['op'], p, issues);
        break;
      case 'strip':
        onlyKeys(step, ['op', 'chars'], p, issues);
        if (!text('chars', 20)) issues.push({ path: `${p}.chars`, message: 'chars must be a text of at most 20 characters.' });
        break;
      case 'replace':
        onlyKeys(step, ['op', 'find', 'with'], p, issues);
        if (!text('find') || step.find === '') issues.push({ path: `${p}.find`, message: 'find must be a non-empty text.' });
        if (typeof step.with !== 'string' || (step.with as string).length > 100) issues.push({ path: `${p}.with`, message: 'with must be a text of at most 100 characters.' });
        break;
      case 'prefix':
      case 'suffix':
        onlyKeys(step, ['op', 'value'], p, issues);
        if (!text('value')) issues.push({ path: `${p}.value`, message: 'value must be a text of at most 100 characters.' });
        break;
      case 'substring':
        onlyKeys(step, ['op', 'start', 'end'], p, issues);
        if (!Number.isInteger(step.start) || (step.start as number) < 0) issues.push({ path: `${p}.start`, message: 'start must be a whole number from 0.' });
        if (step.end !== undefined && (!Number.isInteger(step.end) || (step.end as number) < 0)) issues.push({ path: `${p}.end`, message: 'end must be a whole number from 0.' });
        break;
      case 'extract':
        onlyKeys(step, ['op', 'pattern', 'group'], p, issues);
        if (typeof step.pattern !== 'string' || !isSafeRegex(step.pattern)) issues.push({ path: `${p}.pattern`, message: 'pattern must be a safe regular expression (at most 120 characters, no back-references or nested repetition).' });
        if (step.group !== undefined && (!Number.isInteger(step.group) || (step.group as number) < 0 || (step.group as number) > 9)) issues.push({ path: `${p}.group`, message: 'group must be 0-9.' });
        break;
    }
    steps.push(step as unknown as TransformStep);
  });
  return steps;
}

function validateRule(raw: unknown, path: string, config: { format: string; allowConst: boolean }, fileGroups: Set<string>, issues: MappingIssue[]): FieldRule | undefined {
  if (!isRecord(raw)) {
    issues.push({ path, message: 'is required: { "from": … }.' });
    return undefined;
  }
  onlyKeys(raw, ['from', 'fromFileName', 'const', 'default', 'transforms'], path, issues);
  const sources = ['from', 'fromFileName', 'const'].filter((k) => raw[k] !== undefined);
  if (sources.length !== 1) issues.push({ path, message: 'needs exactly one of "from", "fromFileName" or "const".' });
  if (raw.from !== undefined) {
    if (typeof raw.from !== 'string' || raw.from.trim() === '' || raw.from.length > 200) issues.push({ path: `${path}.from`, message: 'must be a column name or a path of at most 200 characters.' });
    else if ((config.format === 'json' || config.format === 'xml') && !isValidPath(raw.from)) {
      try {
        parsePath(raw.from);
      } catch (err) {
        issues.push({ path: `${path}.from`, message: err instanceof Error ? err.message : 'invalid path' });
      }
    }
  }
  if (raw.fromFileName !== undefined && (typeof raw.fromFileName !== 'string' || !fileGroups.has(raw.fromFileName))) {
    issues.push({ path: `${path}.fromFileName`, message: `must name a group of fileName.pattern (${[...fileGroups].join(', ') || 'no pattern is set'}).` });
  }
  if (raw.const !== undefined) {
    if (!config.allowConst) issues.push({ path: `${path}.const`, message: 'a fixed value is only allowed for the unit.' });
    else if (typeof raw.const !== 'string' && typeof raw.const !== 'number') issues.push({ path: `${path}.const`, message: 'must be a text or a number.' });
  }
  if (raw.default !== undefined && (typeof raw.default !== 'string' || raw.default.length > 100)) issues.push({ path: `${path}.default`, message: 'must be a text of at most 100 characters.' });
  const transforms = validateTransforms(raw.transforms, `${path}.transforms`, issues);
  return { from: raw.from as string | undefined, fromFileName: raw.fromFileName as string | undefined, const: raw.const as string | number | undefined, default: raw.default as string | undefined, transforms };
}

/** Validates an administrator-supplied mapping and returns it with defaults applied. Strict: unknown settings are errors, not ignored. */
export function validateMapping(input: unknown, options: { allowPassthrough: boolean }): MappingValidation {
  const issues: MappingIssue[] = [];
  if (!isRecord(input)) return { ok: false, issues: [{ path: '$', message: 'The mapping must be an object.' }] };
  if (JSON.stringify(input).length > MAX_JSON_BYTES) return { ok: false, issues: [{ path: '$', message: `The mapping is larger than ${MAX_JSON_BYTES / 1024} KB.` }] };
  onlyKeys(input, ['version', 'format', 'csv', 'xlsx', 'recordsPath', 'fileName', 'fields', 'meterKey', 'date', 'value', 'units', 'frequency'], '$', issues);

  if (input.version !== undefined && input.version !== 1) issues.push({ path: '$.version', message: 'only version 1 exists.' });
  const format = input.format as string;
  if (!PAYLOAD_FORMATS.includes(format as never)) issues.push({ path: '$.format', message: `must be one of ${PAYLOAD_FORMATS.join(', ')}.` });

  if (input.csv !== undefined) {
    if (!isRecord(input.csv)) issues.push({ path: '$.csv', message: 'must be an object.' });
    else {
      const csv = input.csv;
      onlyKeys(csv, ['delimiter', 'encoding', 'hasHeader', 'headers', 'skipLines', 'quote'], '$.csv', issues);
      if (csv.delimiter !== undefined && (typeof csv.delimiter !== 'string' || csv.delimiter.length !== 1)) issues.push({ path: '$.csv.delimiter', message: 'must be one character.' });
      if (csv.quote !== undefined && (typeof csv.quote !== 'string' || csv.quote.length !== 1)) issues.push({ path: '$.csv.quote', message: 'must be one character.' });
      if (csv.encoding !== undefined && !['utf-8', 'utf-16le', 'latin1'].includes(csv.encoding as string)) issues.push({ path: '$.csv.encoding', message: 'must be utf-8, utf-16le or latin1.' });
      if (csv.skipLines !== undefined && (!Number.isInteger(csv.skipLines) || (csv.skipLines as number) < 0 || (csv.skipLines as number) > 100)) issues.push({ path: '$.csv.skipLines', message: 'must be 0-100.' });
      if (csv.hasHeader === false && (!Array.isArray(csv.headers) || csv.headers.length === 0)) issues.push({ path: '$.csv.headers', message: 'are required when the file has no header row.' });
      if (csv.headers !== undefined && (!Array.isArray(csv.headers) || csv.headers.some((h) => typeof h !== 'string' || h.length > 100))) issues.push({ path: '$.csv.headers', message: 'must be a list of column names.' });
    }
  }
  if (input.xlsx !== undefined) {
    if (!isRecord(input.xlsx)) issues.push({ path: '$.xlsx', message: 'must be an object.' });
    else {
      onlyKeys(input.xlsx, ['sheet', 'headerRow'], '$.xlsx', issues);
      if (input.xlsx.headerRow !== undefined && (!Number.isInteger(input.xlsx.headerRow) || (input.xlsx.headerRow as number) < 1)) issues.push({ path: '$.xlsx.headerRow', message: 'must be 1 or more.' });
    }
  }
  if (input.recordsPath !== undefined) {
    if (typeof input.recordsPath !== 'string' || !isValidPath(input.recordsPath)) issues.push({ path: '$.recordsPath', message: 'is not a valid path (only keys, [n], [*] and [\'key\'] are supported).' });
    if (format === 'csv' || format === 'xlsx') issues.push({ path: '$.recordsPath', message: 'only applies to json and xml.' });
  }

  const fileGroups = new Set<string>();
  if (input.fileName !== undefined) {
    if (!isRecord(input.fileName) || typeof input.fileName.pattern !== 'string') issues.push({ path: '$.fileName', message: 'must be { "pattern": "<regular expression>" }.' });
    else {
      onlyKeys(input.fileName, ['pattern'], '$.fileName', issues);
      if (!isSafeRegex(input.fileName.pattern)) issues.push({ path: '$.fileName.pattern', message: 'must be a safe regular expression (at most 120 characters, no back-references or nested repetition).' });
      else for (const m of input.fileName.pattern.matchAll(/\(\?<([A-Za-z][A-Za-z0-9_]*)>/g)) fileGroups.add(m[1]);
    }
  }

  const fields = isRecord(input.fields) ? input.fields : null;
  let meterKeyRule: FieldRule | undefined, dateRule: FieldRule | undefined, valueRule: FieldRule | undefined, timeRule: FieldRule | undefined, unitRule: FieldRule | undefined;
  if (!fields) issues.push({ path: '$.fields', message: 'is required: { "meterKey", "readingDate", "value" }.' });
  else {
    onlyKeys(fields, ['meterKey', 'readingDate', 'readingTime', 'value', 'unit'], '$.fields', issues);
    const cfg = (allowConst: boolean) => ({ format, allowConst });
    meterKeyRule = validateRule(fields.meterKey, '$.fields.meterKey', cfg(false), fileGroups, issues);
    dateRule = validateRule(fields.readingDate, '$.fields.readingDate', cfg(false), fileGroups, issues);
    valueRule = validateRule(fields.value, '$.fields.value', cfg(false), fileGroups, issues);
    if (fields.readingTime !== undefined) timeRule = validateRule(fields.readingTime, '$.fields.readingTime', cfg(false), fileGroups, issues);
    if (fields.unit !== undefined) unitRule = validateRule(fields.unit, '$.fields.unit', cfg(true), fileGroups, issues);
  }

  const meterKey = isRecord(input.meterKey) ? input.meterKey : {};
  if (input.meterKey !== undefined && !isRecord(input.meterKey)) issues.push({ path: '$.meterKey', message: 'must be { "strategy": … }.' });
  onlyKeys(meterKey, ['strategy'], '$.meterKey', issues);
  // a saved source may still say `business_code` (the sub meter code's old name): it is read as `sub_meter_code`, and written back that way
  const strategy = meterKey.strategy === undefined ? 'sub_meter_code' : currentMeterKeyStrategy(meterKey.strategy);
  if (!strategy) issues.push({ path: '$.meterKey.strategy', message: `must be one of ${METER_KEY_STRATEGIES.join(', ')}.` });

  const date = isRecord(input.date) ? input.date : null;
  if (!date) issues.push({ path: '$.date', message: 'is required: { "format", "timezone" }.' });
  else {
    onlyKeys(date, ['format', 'timezone', 'pick'], '$.date', issues);
    if (typeof date.format !== 'string' || !isValidDateFormat(date.format)) issues.push({ path: '$.date.format', message: 'must be iso, epoch_s, epoch_ms or a pattern of YYYY/YY MM DD [HH mm ss SSS] with - / . : space T separators.' });
    if (typeof date.timezone !== 'string' || !isValidTimeZone(date.timezone)) issues.push({ path: '$.date.timezone', message: 'must be an IANA time zone such as Asia/Dubai.' });
    if (date.pick !== undefined && !['only', 'last_in_day', 'first_in_day'].includes(date.pick as string)) issues.push({ path: '$.date.pick', message: 'must be only, last_in_day or first_in_day.' });
  }

  const value = isRecord(input.value) ? input.value : {};
  if (input.value !== undefined && !isRecord(input.value)) issues.push({ path: '$.value', message: 'must be an object.' });
  onlyKeys(value, ['semantics', 'decimalSeparator', 'thousandsSeparator'], '$.value', issues);
  const semantics = (value.semantics as string | undefined) ?? 'cumulative_register';
  if (semantics !== 'cumulative_register') issues.push({ path: '$.value.semantics', message: 'only "cumulative_register" is supported: a feed of consumption deltas cannot be used because the checks and billing work on meter registers.' });
  if (value.decimalSeparator !== undefined && !['.', ','].includes(value.decimalSeparator as string)) issues.push({ path: '$.value.decimalSeparator', message: 'must be "." or ",".' });
  if (value.thousandsSeparator !== undefined && ![',', '.', ' ', "'"].includes(value.thousandsSeparator as string)) issues.push({ path: '$.value.thousandsSeparator', message: 'must be ",", ".", a space or \'.' });
  if (value.thousandsSeparator !== undefined && value.thousandsSeparator === (value.decimalSeparator ?? '.')) issues.push({ path: '$.value.thousandsSeparator', message: 'cannot be the same as the decimal separator.' });

  const units = isRecord(input.units) ? input.units : {};
  if (input.units !== undefined && !isRecord(input.units)) issues.push({ path: '$.units', message: 'must be an object.' });
  onlyKeys(units, ['mode', 'defaultUnit', 'conversions'], '$.units', issues);
  const mode = (units.mode as string | undefined) ?? 'strict';
  if (!['strict', 'passthrough'].includes(mode)) issues.push({ path: '$.units.mode', message: 'must be strict or passthrough.' });
  if (mode === 'passthrough' && !options.allowPassthrough) issues.push({ path: '$.units.mode', message: 'passthrough is reserved for the legacy SFTP source: every other source must convert to kWh ("strict").' });
  if (units.defaultUnit !== undefined && (typeof units.defaultUnit !== 'string' || units.defaultUnit.trim() === '' || units.defaultUnit.length > 20)) issues.push({ path: '$.units.defaultUnit', message: 'must be a unit label of at most 20 characters.' });
  const conversionsRaw = units.conversions === undefined ? {} : units.conversions;
  if (!isRecord(conversionsRaw)) issues.push({ path: '$.units.conversions', message: 'must be { "<unit>": <factor to kWh> }.' });
  else {
    for (const message of buildConversionTable(conversionsRaw as Record<string, number>).issues) issues.push({ path: '$.units.conversions', message });
  }
  if (mode === 'strict' && !unitRule && units.defaultUnit === undefined) issues.push({ path: '$.units', message: 'a strict source must either read a unit from the payload ("fields.unit") or declare a "defaultUnit" — a unit is never assumed.' });

  if (input.frequency !== undefined && input.frequency !== 'daily') issues.push({ path: '$.frequency', message: 'only "daily" (one cumulative reading per meter per day) is supported.' });

  if (issues.length > 0 || !meterKeyRule || !dateRule || !valueRule || !date || !fields) return { ok: false, issues };
  const config: MappingConfig = {
    version: 1,
    format: format as MappingConfig['format'],
    ...(input.csv !== undefined ? { csv: input.csv as MappingConfig['csv'] } : {}),
    ...(input.xlsx !== undefined ? { xlsx: input.xlsx as MappingConfig['xlsx'] } : {}),
    ...(input.recordsPath !== undefined ? { recordsPath: input.recordsPath as string } : {}),
    ...(input.fileName !== undefined ? { fileName: input.fileName as MappingConfig['fileName'] } : {}),
    fields: { meterKey: meterKeyRule, readingDate: dateRule, ...(timeRule ? { readingTime: timeRule } : {}), value: valueRule, ...(unitRule ? { unit: unitRule } : {}) },
    meterKey: { strategy: strategy as MappingConfig['meterKey']['strategy'] },
    date: { format: date.format as string, timezone: date.timezone as string, pick: ((date.pick as string | undefined) ?? 'only') as MappingConfig['date']['pick'] },
    value: { semantics: 'cumulative_register', decimalSeparator: ((value.decimalSeparator as string | undefined) ?? '.') as '.' | ',', ...(value.thousandsSeparator !== undefined ? { thousandsSeparator: value.thousandsSeparator as MappingConfig['value']['thousandsSeparator'] } : {}) },
    units: { mode: mode as 'strict' | 'passthrough', ...(units.defaultUnit !== undefined ? { defaultUnit: (units.defaultUnit as string).trim() } : {}), conversions: conversionsRaw as Record<string, number> },
    frequency: 'daily',
  };
  return { ok: true, issues: [], config };
}
