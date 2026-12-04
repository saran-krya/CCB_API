import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { CONTEXT_FIELDS_BY_ENTITY, OWNABLE_FIELDS_BY_ENTITY } from '../integration.constants';
import { currentFieldName } from '../sync/legacy-field-names';
import { getByPath, isValidJsonPath } from './json-path';

/**
 * FIELD RULES — the rule-based half of a source's field mapping (docs/INTEGRATION_ENGINE.md, "Field rules"). The rename mapping (field-mapping.ts: external field name → CCB field name) says WHICH provider field
 * becomes which CCB field; a rule says HOW: it reads one provider field (or the first present of several, at any depth: `address.city`), changes it with a short pipeline of transformations (trim, change case,
 * convert a type, re-format a date …), translates the provider's words into CCB's through a value map, falls back to a default, and says whether the field is required and whether an explicit null is accepted.
 * A rule can also just state a constant.
 *
 * The rules of a source live in its `fieldMapping` (`{ rules: { <entityType>: FieldRule[] } }`), editable in the wizard, stored per integration source and applied by every sync, webhook delivery, preview and
 * sync contract validation through ONE function (`applyFieldRules`, via field-mapper.ts). Nothing here knows a provider, a client or a field name of one: the engine's vocabulary is the short list of operations
 * below; everything else — which field, which words, which format — is the DATA of a rule. Pure: nothing here touches the network or the database, and no rule can make the engine do more than read, convert and
 * rename values (no expressions, no scripts, no patterns of the person's own — a replacement is a literal text, a date format is a fixed set of tokens).
 */

/** What a rule's constant, default or value-map entry may be. */
export type RuleScalar = string | number | boolean | null;

export const TRANSFORM_OPS = ['trim', 'lowercase', 'uppercase', 'string', 'number', 'integer', 'boolean', 'replace', 'prefix', 'suffix', 'substring', 'split', 'join', 'date'] as const;
export type TransformOp = (typeof TRANSFORM_OPS)[number];

export type DateFrom = 'iso' | 'epoch_seconds' | 'epoch_ms' | 'pattern';

/** One step of a rule's pipeline. Each takes the value the step before produced. */
export type TransformStep =
  | { op: 'trim' }
  | { op: 'lowercase' }
  | { op: 'uppercase' }
  | { op: 'string' }
  | { op: 'number' }
  | { op: 'integer' }
  | { op: 'boolean' }
  | { op: 'replace'; find: string; with: string }
  | { op: 'prefix'; text: string }
  | { op: 'suffix'; text: string }
  | { op: 'substring'; start: number; length?: number }
  | { op: 'split'; separator: string; index: number }
  | { op: 'join'; separator: string }
  | { op: 'date'; from: DateFrom; pattern?: string; to?: 'iso' | 'date' };

export type UnmappedValuePolicy = 'keep' | 'default' | 'null' | 'fail';

/** A provider's words → CCB's. `unmapped`: what happens to a value the map does not list (default: it is kept as it is). */
export interface ValueMap {
  map: Record<string, RuleScalar>;
  unmapped?: UnmappedValuePolicy;
}

export interface FieldRule {
  /** The CCB field the rule fills (a field this source may own, or one it may report: see `ruleTargetsOf`). One rule fills a field. */
  target: string;
  /** The provider field the value is read from: a name as the provider sends it, or a dot path into it (`address.city`, `items.0.sku`). */
  source?: string;
  /** Alternatives: the first of these the provider sent, non-empty, is used. */
  sources?: string[];
  /** A constant, final value: the rule needs no source and takes no transformations. */
  value?: RuleScalar;
  transforms?: TransformStep[];
  valueMap?: ValueMap;
  /** The value used when the provider sent nothing usable (a final CCB value: it is not transformed). */
  default?: RuleScalar;
  /** A record whose value is missing (and has no default) fails with a sentence naming the field. */
  required?: boolean;
  /** An explicit null from the provider is accepted as null instead of being treated as missing. */
  nullable?: boolean;
}

export const FIELD_RULE_LIMITS = {
  rulesPerEntityMax: 60,
  sourcePathMaxLength: 150,
  sourcesMax: 5,
  transformsMax: 8,
  textMaxLength: 200,
  separatorMaxLength: 20,
  valueMapEntriesMax: 200,
  valueMapKeyMaxLength: 150,
  valueMapValueMaxLength: 200,
  constantMaxLength: 500,
  patternMaxLength: 40,
} as const;

const ENTITY_TYPES = new Set<string>(Object.values(MappedEntityType));
const RULE_KEYS = new Set(['target', 'source', 'sources', 'value', 'transforms', 'valueMap', 'default', 'required', 'nullable']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UNMAPPED_POLICIES: readonly string[] = ['keep', 'default', 'null', 'fail'];
const DATE_FROM: readonly string[] = ['iso', 'epoch_seconds', 'epoch_ms', 'pattern'];

/** What each operation takes, beside its `op`. */
const TRANSFORM_PARAMS: Record<TransformOp, readonly string[]> = {
  trim: [],
  lowercase: [],
  uppercase: [],
  string: [],
  number: [],
  integer: [],
  boolean: [],
  replace: ['find', 'with'],
  prefix: ['text'],
  suffix: ['text'],
  substring: ['start', 'length'],
  split: ['separator', 'index'],
  join: ['separator'],
  date: ['from', 'pattern', 'to'],
};

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isScalar = (value: unknown): value is RuleScalar => value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || typeof value === 'string';
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** The CCB fields a rule may fill for an entity type: the fields a source may own, and the ones it may report beside them (kept for review, never applied). */
export function ruleTargetsOf(entityType: MappedEntityType): Set<string> {
  return new Set<string>([...(OWNABLE_FIELDS_BY_ENTITY[entityType] ?? []), ...(CONTEXT_FIELDS_BY_ENTITY[entityType] ?? [])]);
}

/* ─────────────────────────────── validation ─────────────────────────────── */

function validateSourcePath(path: unknown): string | undefined {
  if (typeof path !== 'string' || path.trim() === '' || path.length > FIELD_RULE_LIMITS.sourcePathMaxLength || CONTROL.test(path)) {
    return `a source field is a name or a path of 1 to ${FIELD_RULE_LIMITS.sourcePathMaxLength} characters.`;
  }
  return undefined;
}

function validateScalar(label: string, value: unknown, maxLength: number): string | undefined {
  if (!isScalar(value)) return `"${label}" is text, a number, true / false or null.`;
  if (typeof value === 'string' && (value.length > maxLength || CONTROL.test(value))) return `"${label}" is at most ${maxLength} characters of plain text.`;
  return undefined;
}

function validateText(label: string, value: unknown, options: { max?: number; allowEmpty?: boolean } = {}): string | undefined {
  const max = options.max ?? FIELD_RULE_LIMITS.textMaxLength;
  if (typeof value !== 'string' || (!options.allowEmpty && value === '') || value.length > max || CONTROL.test(value)) {
    return `"${label}" is ${options.allowEmpty ? '' : 'non-empty '}plain text of at most ${max} characters.`;
  }
  return undefined;
}

function validateTransform(step: unknown): string | undefined {
  if (!isPlainObject(step)) return 'a transformation is an object with an "op".';
  const op = step.op;
  if (typeof op !== 'string' || !(TRANSFORM_OPS as readonly string[]).includes(op)) return `unknown transformation "${String(op).slice(0, 30)}".`;
  const { op: _op, ...params } = step;
  void _op;
  const allowed = TRANSFORM_PARAMS[op as TransformOp];
  const extra = Object.keys(params).find((key) => !allowed.includes(key));
  if (extra) return `"${op}" takes no "${extra.slice(0, 30)}".`;
  const whole = (value: unknown, min: number, max: number): boolean => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
  switch (op as TransformOp) {
    case 'replace':
      return validateText('find', params.find) ?? validateText('with', params.with, { allowEmpty: true });
    case 'prefix':
    case 'suffix':
      return validateText('text', params.text);
    case 'substring':
      if (!whole(params.start, 0, 1000)) return '"start" is a whole number from 0 to 1000.';
      if (params.length !== undefined && !whole(params.length, 1, 1000)) return '"length" is a whole number from 1 to 1000.';
      return undefined;
    case 'split':
      return validateText('separator', params.separator, { max: FIELD_RULE_LIMITS.separatorMaxLength }) ?? (whole(params.index, 0, 50) ? undefined : '"index" is a whole number from 0 to 50.');
    case 'join':
      return validateText('separator', params.separator, { max: FIELD_RULE_LIMITS.separatorMaxLength, allowEmpty: true });
    case 'date': {
      if (typeof params.from !== 'string' || !DATE_FROM.includes(params.from)) return '"from" is iso, epoch_seconds, epoch_ms or pattern.';
      if (params.to !== undefined && params.to !== 'iso' && params.to !== 'date') return '"to" is iso or date.';
      if (params.from === 'pattern') {
        const problem = validateText('pattern', params.pattern, { max: FIELD_RULE_LIMITS.patternMaxLength });
        if (problem) return problem;
        if (!String(params.pattern).includes('YYYY')) return 'a date pattern needs the year (YYYY); it may also use MM, DD, HH, mm and ss.';
      } else if (params.pattern !== undefined) {
        return '"pattern" is only for a date read by a pattern.';
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

/** What is wrong with the rules of ONE entity type, in words — undefined when they are acceptable. */
export function validateFieldRules(entityType: MappedEntityType, rules: unknown): string | undefined {
  const label = `The rules for ${entityType}`;
  if (!Array.isArray(rules)) return `${label} must be a list.`;
  if (rules.length > FIELD_RULE_LIMITS.rulesPerEntityMax) return `${label}: at most ${FIELD_RULE_LIMITS.rulesPerEntityMax} rules.`;
  const targets = ruleTargetsOf(entityType);
  const seen = new Set<string>();
  for (let index = 0; index < rules.length; index++) {
    const rule: unknown = rules[index];
    const at = `${label}, rule ${index + 1}`;
    if (!isPlainObject(rule)) return `${at}: a rule is an object.`;
    const unknownKey = Object.keys(rule).find((key) => !RULE_KEYS.has(key));
    if (unknownKey) return `${at}: unknown setting "${unknownKey.slice(0, 30)}".`;
    if (typeof rule.target !== 'string' || !targets.has(rule.target)) return `${at}: "${String(rule.target).slice(0, 40)}" is not a CCB field a source can fill on ${entityType}.`;
    if (seen.has(rule.target)) return `${at}: "${rule.target}" is filled by two rules — one rule fills a field.`;
    seen.add(rule.target);

    if (rule.source !== undefined && rule.sources !== undefined) return `${at}: give either "source" or "sources", not both.`;
    if (rule.source !== undefined) {
      const problem = validateSourcePath(rule.source);
      if (problem) return `${at}: ${problem}`;
    }
    if (rule.sources !== undefined) {
      if (!Array.isArray(rule.sources) || rule.sources.length === 0 || rule.sources.length > FIELD_RULE_LIMITS.sourcesMax) return `${at}: "sources" is a list of 1 to ${FIELD_RULE_LIMITS.sourcesMax} field names.`;
      for (const path of rule.sources as unknown[]) {
        const problem = validateSourcePath(path);
        if (problem) return `${at}: ${problem}`;
      }
    }
    for (const key of ['value', 'default'] as const) {
      if (rule[key] === undefined) continue;
      const problem = validateScalar(key, rule[key], FIELD_RULE_LIMITS.constantMaxLength);
      if (problem) return `${at}: ${problem}`;
    }
    if (rule.source === undefined && rule.sources === undefined && rule.value === undefined && rule.default === undefined) return `${at}: a rule needs a source field, a constant value or a default.`;
    if (rule.value !== undefined && (rule.source !== undefined || rule.sources !== undefined || rule.transforms !== undefined || rule.valueMap !== undefined)) {
      return `${at}: a constant "value" is final — it takes no source, transformations or value map.`;
    }

    if (rule.transforms !== undefined) {
      if (!Array.isArray(rule.transforms) || rule.transforms.length > FIELD_RULE_LIMITS.transformsMax) return `${at}: "transforms" is a list of at most ${FIELD_RULE_LIMITS.transformsMax} steps.`;
      for (let step = 0; step < rule.transforms.length; step++) {
        const problem = validateTransform(rule.transforms[step]);
        if (problem) return `${at}, step ${step + 1}: ${problem}`;
      }
    }
    if (rule.valueMap !== undefined) {
      const map = rule.valueMap;
      if (!isPlainObject(map) || !isPlainObject(map.map)) return `${at}: "valueMap" is { map: { provider value: CCB value }, unmapped? }.`;
      const unknownMapKey = Object.keys(map).find((key) => key !== 'map' && key !== 'unmapped');
      if (unknownMapKey) return `${at}: the value map takes no "${unknownMapKey.slice(0, 30)}".`;
      const entries = Object.entries(map.map);
      if (entries.length === 0 || entries.length > FIELD_RULE_LIMITS.valueMapEntriesMax) return `${at}: a value map lists 1 to ${FIELD_RULE_LIMITS.valueMapEntriesMax} values.`;
      for (const [from, to] of entries) {
        if (from.trim() === '' || from.length > FIELD_RULE_LIMITS.valueMapKeyMaxLength || CONTROL.test(from) || FORBIDDEN_KEYS.has(from)) return `${at}: "${from.slice(0, 30)}" is not a usable value to translate.`;
        const problem = validateScalar(`value for ${from.slice(0, 20)}`, to, FIELD_RULE_LIMITS.valueMapValueMaxLength);
        if (problem) return `${at}: ${problem}`;
      }
      if (map.unmapped !== undefined && (typeof map.unmapped !== 'string' || !UNMAPPED_POLICIES.includes(map.unmapped))) return `${at}: "unmapped" is keep, default, null or fail.`;
      if (map.unmapped === 'default' && rule.default === undefined) return `${at}: a value map that falls back to the default needs a default.`;
    }
    for (const key of ['required', 'nullable'] as const) if (rule[key] !== undefined && typeof rule[key] !== 'boolean') return `${at}: "${key}" is true or false.`;
  }
  return undefined;
}

/** What is wrong with the `rules` of a stored field mapping (`{ <entityType>: FieldRule[] }`), in words — undefined when they are acceptable. */
export function validateStoredFieldRules(raw: unknown): string | undefined {
  if (!isPlainObject(raw)) return 'The field rules must be an object of entity type → list of rules.';
  for (const [type, rules] of Object.entries(raw)) {
    if (!ENTITY_TYPES.has(type)) return `"${type.slice(0, 40)}" is not an entity type CCB synchronizes.`;
    const problem = validateFieldRules(type as MappedEntityType, rules);
    if (problem) return problem;
  }
  return undefined;
}

/** The rules of an entity type as stored, tolerantly: whatever is stored, a malformed rule is left out — never thrown at a running sync (the save refuses them; this is for what an older release may have stored). */
export function usableRules(entityType: MappedEntityType, stored: unknown): FieldRule[] {
  if (!Array.isArray(stored)) return [];
  const targets = ruleTargetsOf(entityType);
  return stored.flatMap((rule): FieldRule[] => {
    if (!isPlainObject(rule) || typeof rule.target !== 'string') return [];
    // a rule saved before each entity had only its own code may still target `code` / `businessCode`: it fills the field it stands for today (a rule onto the retired `businessCode` is left out)
    const target = currentFieldName(entityType, rule.target);
    if (target === null || !targets.has(target)) return [];
    return [(target === rule.target ? rule : { ...rule, target }) as unknown as FieldRule];
  });
}

/* ─────────────────────────────── application ─────────────────────────────── */

type Converted = { ok: true; value: unknown } | { ok: false; message: string };
const accept = (value: unknown): Converted => ({ ok: true, value });
const refuse = (message: string): Converted => ({ ok: false, message });

/** A value as text — a string, or a number / boolean written out. Anything else (an object, a list) is not text. */
const asText = (value: unknown): string | undefined => (typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : undefined);

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A date format made of the tokens YYYY MM DD HH mm ss and literal characters, as a pattern that matches exactly that and names the tokens in the order they appear. */
function compilePattern(pattern: string): { regex: RegExp; tokens: string[] } {
  const tokens: string[] = [];
  let source = '';
  let last = 0;
  const finder = /YYYY|MM|DD|HH|mm|ss/g;
  let match: RegExpExecArray | null = finder.exec(pattern);
  while (match !== null) {
    source += escapeRegex(pattern.slice(last, match.index));
    source += match[0] === 'YYYY' ? '(\\d{4})' : '(\\d{2})';
    tokens.push(match[0]);
    last = match.index + match[0].length;
    match = finder.exec(pattern);
  }
  source += escapeRegex(pattern.slice(last));
  return { regex: new RegExp(`^${source}$`), tokens };
}

function parsePatternDate(text: string, pattern: string): Date | undefined {
  const { regex, tokens } = compilePattern(pattern);
  const found = regex.exec(text.trim());
  if (!found) return undefined;
  const parts: Record<string, number> = { YYYY: Number.NaN, MM: 1, DD: 1, HH: 0, mm: 0, ss: 0 };
  tokens.forEach((token, position) => {
    parts[token] = Number(found[position + 1]);
  });
  const { YYYY: year, MM: month, DD: day, HH: hour, mm: minute, ss: second } = parts;
  if (!Number.isInteger(year) || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return undefined;
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  // a day that does not exist in its month (31 February) rolls over into the next one: refused, never repaired
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date : undefined;
}

function readDate(value: unknown, step: Extract<TransformStep, { op: 'date' }>): Date | undefined {
  const valid = (date: Date): Date | undefined => (Number.isNaN(date.getTime()) ? undefined : date);
  if (step.from === 'epoch_seconds' || step.from === 'epoch_ms') {
    const number = typeof value === 'number' ? value : Number(asText(value));
    if (!Number.isFinite(number)) return undefined;
    return valid(new Date(step.from === 'epoch_seconds' ? number * 1000 : number));
  }
  const text = asText(value);
  if (text === undefined) return undefined;
  if (step.from === 'pattern') return step.pattern ? parsePatternDate(text, step.pattern) : undefined;
  return valid(new Date(text.trim()));
}

const TRUE_WORDS = new Set(['true', 'yes', 'y', '1', 'on']);
const FALSE_WORDS = new Set(['false', 'no', 'n', '0', 'off']);

function applyTransform(value: unknown, step: TransformStep): Converted {
  switch (step.op) {
    case 'trim': {
      const text = asText(value);
      return text === undefined ? refuse('is not text, so it cannot be trimmed') : accept(text.trim());
    }
    case 'lowercase': {
      const text = asText(value);
      return text === undefined ? refuse('is not text, so its case cannot be changed') : accept(text.toLowerCase());
    }
    case 'uppercase': {
      const text = asText(value);
      return text === undefined ? refuse('is not text, so its case cannot be changed') : accept(text.toUpperCase());
    }
    case 'string': {
      const text = asText(value);
      return text === undefined ? refuse('cannot be turned into text') : accept(text);
    }
    case 'number':
    case 'integer': {
      const text = typeof value === 'number' ? String(value) : asText(value)?.trim();
      const number = text === undefined || text === '' ? Number.NaN : Number(text);
      if (!Number.isFinite(number)) return refuse('is not a number');
      if (step.op === 'integer' && !Number.isInteger(number)) return refuse('is not a whole number');
      return accept(number);
    }
    case 'boolean': {
      if (typeof value === 'boolean') return accept(value);
      const word = asText(value)?.trim().toLowerCase();
      if (word !== undefined && TRUE_WORDS.has(word)) return accept(true);
      if (word !== undefined && FALSE_WORDS.has(word)) return accept(false);
      return refuse('is not a yes / no value');
    }
    case 'replace': {
      const text = asText(value);
      return text === undefined ? refuse('is not text, so a part of it cannot be replaced') : accept(text.split(step.find).join(step.with));
    }
    case 'prefix': {
      const text = asText(value);
      return text === undefined ? refuse('is not text') : accept(`${step.text}${text}`);
    }
    case 'suffix': {
      const text = asText(value);
      return text === undefined ? refuse('is not text') : accept(`${text}${step.text}`);
    }
    case 'substring': {
      const text = asText(value);
      return text === undefined ? refuse('is not text') : accept(text.slice(step.start, step.length === undefined ? undefined : step.start + step.length));
    }
    case 'split': {
      const text = asText(value);
      return text === undefined ? refuse('is not text, so it cannot be split') : accept(text.split(step.separator)[step.index] ?? '');
    }
    case 'join': {
      if (!Array.isArray(value)) return refuse('is not a list, so it cannot be joined');
      return accept(value.map(asText).filter((part): part is string => part !== undefined).join(step.separator));
    }
    case 'date': {
      const date = readDate(value, step);
      if (!date) return refuse('is not a date this rule can read');
      return accept(step.to === 'date' ? date.toISOString().slice(0, 10) : date.toISOString());
    }
    default:
      return refuse('uses a transformation this release does not know');
  }
}

/** The value a value map gives a provider value: the exact entry, else the same word compared without case and surrounding space. */
function lookup(map: Record<string, RuleScalar>, value: unknown): { found: boolean; value?: RuleScalar } {
  const key = asText(value);
  if (key === undefined) return { found: false };
  if (Object.prototype.hasOwnProperty.call(map, key)) return { found: true, value: map[key] };
  const wanted = key.trim().toLowerCase();
  for (const [candidate, mapped] of Object.entries(map)) if (candidate.trim().toLowerCase() === wanted) return { found: true, value: mapped };
  return { found: false };
}

/** A provider field as a rule reads it: the name exactly as sent, else a path into the record. */
function readSource(raw: Record<string, unknown>, path: string): { found: boolean; value: unknown } {
  if (Object.prototype.hasOwnProperty.call(raw, path)) return { found: true, value: raw[path] };
  if (isValidJsonPath(path)) {
    const value = getByPath(raw, path);
    if (value !== undefined) return { found: true, value };
  }
  return { found: false, value: undefined };
}

const sourcesOf = (rule: FieldRule): string[] => (Array.isArray(rule.sources) ? rule.sources : typeof rule.source === 'string' ? [rule.source] : []);
const shown = (value: unknown): string => String(asText(value) ?? typeof value).slice(0, 40);

interface RuleOutcome {
  /** The rule produced a value (possibly null) for its field. */
  set: boolean;
  value?: unknown;
  problem?: string;
}

function applyRule(raw: Record<string, unknown>, rule: FieldRule): RuleOutcome {
  // a constant is final
  if (rule.value !== undefined) return { set: true, value: rule.value };

  const paths = sourcesOf(rule);
  let value: unknown;
  let present = false;
  let sawNull = false;
  for (const path of paths) {
    const read = readSource(raw, path);
    if (!read.found) continue;
    if (read.value === null) {
      sawNull = true;
      continue;
    }
    if (read.value === '') continue;
    value = read.value;
    present = true;
    break;
  }

  const absent = (): RuleOutcome => {
    if (sawNull && rule.nullable === true) return { set: true, value: null };
    if (rule.default !== undefined) return { set: true, value: rule.default };
    if (rule.required === true) {
      return { set: false, problem: `${rule.target} is required, but the provider sent ${paths.length === 1 ? `no "${paths[0]}"` : paths.length > 1 ? `none of ${paths.map((path) => `"${path}"`).join(', ')}` : 'nothing for it'}.` };
    }
    return { set: false };
  };
  if (!present) return absent();

  let current: unknown = value;
  for (const step of rule.transforms ?? []) {
    const converted = applyTransform(current, step);
    if (!converted.ok) return { set: false, problem: `${rule.target}: the value from "${paths.join('" / "')}" ${converted.message}.` };
    current = converted.value;
  }
  if (rule.valueMap && isPlainObject(rule.valueMap.map)) {
    const mapped = lookup(rule.valueMap.map, current);
    if (mapped.found) current = mapped.value;
    else {
      switch (rule.valueMap.unmapped ?? 'keep') {
        case 'null':
          return { set: true, value: null };
        case 'default':
          return rule.default !== undefined ? { set: true, value: rule.default } : { set: false };
        case 'fail':
          return { set: false, problem: `${rule.target}: the value "${shown(current)}" is not in the value map.` };
        default:
          break;
      }
    }
  }
  // a transformation can leave nothing (an empty text): that is missing again
  if (current === '') return absent();
  return { set: true, value: current };
}

/**
 * What the rules of an entity type make of ONE record's provider fields: the CCB fields they fill (a field a rule could not fill is simply not in the result, so what CCB already holds is never overwritten
 * with a guess) and, in words, why a rule could not — a required field the provider did not send, a value that cannot be converted, a value the value map refuses. A rule's problem makes the record fail; it
 * never makes the run fail. Never throws.
 */
export function applyFieldRules(raw: Record<string, unknown>, rules: readonly FieldRule[]): { fields: Record<string, unknown>; problems: string[] } {
  const fields: Record<string, unknown> = {};
  const problems: string[] = [];
  for (const rule of rules) {
    try {
      const outcome = applyRule(raw, rule);
      if (outcome.problem) problems.push(outcome.problem);
      else if (outcome.set) fields[rule.target] = outcome.value;
    } catch {
      problems.push(`${String(rule?.target)}: the rule could not be applied.`);
    }
  }
  return { fields, problems };
}

/** The provider fields the rules read, by their first name (`address.city` → `address`), each with the CCB field it feeds — what a report of used and unused provider fields needs. */
export function ruleReadsOf(rules: readonly FieldRule[]): Record<string, string> {
  const reads: Record<string, string> = {};
  for (const rule of rules) {
    for (const path of sourcesOf(rule)) {
      const top = path.split('.')[0];
      if (top && reads[top] === undefined) reads[top] = rule.target;
    }
  }
  return reads;
}

/* ─────────────────────────────── the vocabulary, for the screens ─────────────────────────────── */

export interface TransformCatalogParam {
  name: string;
  label: string;
  kind: 'text' | 'number' | 'choice';
  required: boolean;
  choices?: string[];
  help?: string;
}

export interface TransformCatalogEntry {
  op: TransformOp;
  label: string;
  description: string;
  params: TransformCatalogParam[];
}

/** The transformations a rule may use, in words and with the settings each takes. Sent to the web so no screen keeps a list of its own. */
export const TRANSFORM_CATALOG: readonly TransformCatalogEntry[] = [
  { op: 'trim', label: 'Trim spaces', description: 'Removes spaces at the start and the end of the text.', params: [] },
  { op: 'lowercase', label: 'Lower case', description: 'Writes the text in lower case.', params: [] },
  { op: 'uppercase', label: 'Upper case', description: 'Writes the text in upper case.', params: [] },
  { op: 'string', label: 'To text', description: 'Writes a number or a yes / no as text.', params: [] },
  { op: 'number', label: 'To number', description: 'Reads the value as a number (a point as the decimal mark, no thousands separator).', params: [] },
  { op: 'integer', label: 'To whole number', description: 'Reads the value as a whole number; a fraction is refused.', params: [] },
  { op: 'boolean', label: 'To yes / no', description: 'Reads true / false, yes / no, y / n, 1 / 0 and on / off.', params: [] },
  {
    op: 'replace',
    label: 'Replace text',
    description: 'Replaces every occurrence of a text with another (literal text, not a pattern).',
    params: [
      { name: 'find', label: 'Find', kind: 'text', required: true },
      { name: 'with', label: 'Replace with', kind: 'text', required: false, help: 'Empty removes the text.' },
    ],
  },
  { op: 'prefix', label: 'Add before', description: 'Puts a text in front of the value.', params: [{ name: 'text', label: 'Text', kind: 'text', required: true }] },
  { op: 'suffix', label: 'Add after', description: 'Puts a text after the value.', params: [{ name: 'text', label: 'Text', kind: 'text', required: true }] },
  {
    op: 'substring',
    label: 'Take a part',
    description: 'Keeps a part of the text, counting characters from 0.',
    params: [
      { name: 'start', label: 'Start', kind: 'number', required: true },
      { name: 'length', label: 'Length', kind: 'number', required: false, help: 'Empty keeps the rest.' },
    ],
  },
  {
    op: 'split',
    label: 'Split and take one',
    description: 'Splits the text at a separator and keeps one part, counting from 0.',
    params: [
      { name: 'separator', label: 'Separator', kind: 'text', required: true },
      { name: 'index', label: 'Part', kind: 'number', required: true },
    ],
  },
  { op: 'join', label: 'Join a list', description: 'Joins the items of a list into one text.', params: [{ name: 'separator', label: 'Separator', kind: 'text', required: false, help: 'Empty joins with nothing between.' }] },
  {
    op: 'date',
    label: 'Format a date',
    description: 'Reads a date and writes it as an ISO 8601 time (UTC) or as a plain date.',
    params: [
      { name: 'from', label: 'Read as', kind: 'choice', required: true, choices: ['iso', 'epoch_seconds', 'epoch_ms', 'pattern'], help: 'iso: 2026-11-30T08:00:00Z. pattern: your own format.' },
      { name: 'pattern', label: 'Pattern', kind: 'text', required: false, help: 'Only for "pattern": YYYY MM DD HH mm ss and any other characters, for example DD/MM/YYYY HH:mm.' },
      { name: 'to', label: 'Write as', kind: 'choice', required: false, choices: ['iso', 'date'], help: 'iso: the full time. date: YYYY-MM-DD.' },
    ],
  },
];
