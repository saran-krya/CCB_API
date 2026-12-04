import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { OWNABLE_FIELDS_BY_ENTITY } from '../integration.constants';
import { currentFieldMap, currentFieldName } from '../sync/legacy-field-names';
import { FieldRule, validateStoredFieldRules } from './field-rules';
import { PROFILE_LIMITS } from './provider-profile.constants';

/**
 * How a source's `fieldMapping` is stored, read and applied. Two shapes live in the same JSON column, so every source saved before entity-specific mappings existed keeps working untouched:
 *
 *   LEGACY (flat)    `{ "property_name": "name", "addr": "address" }` — one external-name → CCB-field map for every entity type the source supplies. Exactly what sources have always saved.
 *   ENTITY-SCOPED    `{ "default": { … }, "entities": { "units": { "unit_no": "unitNumber" }, "properties": { … } } }` — `default` applies to every entity type, `entities.<type>` to that type only.
 *   RULES            `{ "rules": { "units": [ { "target": "unitType", "source": "kind", "valueMap": … } ] } }` — beside either shape: field rules (field-rules.ts) say HOW a value is read and changed; the rename mapping above is unchanged by them.
 *
 * The map a record is read with — the EFFECTIVE mapping of one entity type — is the provider profile's default mapping for the type, overridden key by key by the source's `default`, overridden in turn
 * by the source's `entities.<type>`. A `null` value in the source's own maps removes a default ("do not map this one"). An effective mapping with nothing in it leaves the provider's field names as
 * they are (the original behaviour of an empty mapping); one with entries keeps only the fields it names (the original behaviour of a mapping).
 */

export type FlatMapping = Record<string, string>;
/** A map as a source may state it: a value of `null` removes a mapping the profile (or the source's default) gives. */
export type OverrideMapping = Record<string, string | null>;

export interface EntityScopedMapping {
  default?: OverrideMapping;
  entities?: Partial<Record<MappedEntityType, OverrideMapping>>;
  /** Field rules per entity type (field-rules.ts): nested paths, transformations, value maps, defaults, required / nullable. */
  rules?: Partial<Record<MappedEntityType, FieldRule[]>>;
}

const ENTITY_TYPES = new Set<string>(Object.values(MappedEntityType));

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A stored mapping in the entity-scoped shape: it has an `entities`, a `default` or `rules` that is itself an object. (A legacy mapping's values are all text, so it can never be mistaken for one.) */
export function isEntityScoped(raw: unknown): raw is EntityScopedMapping {
  return isPlainObject(raw) && (isPlainObject(raw.entities) || isPlainObject(raw.default) || isPlainObject(raw.rules));
}

/** The map one entity type is read with, as the profile and the source state it between them. Tolerant of whatever is stored — a malformed entry is ignored, never thrown at a running sync. */
export function effectiveFieldMapping(entityType: MappedEntityType, stored: unknown, profileDefault?: FlatMapping | null): FlatMapping {
  const layers: Array<Record<string, unknown>> = [];
  if (profileDefault) layers.push(profileDefault);
  if (isEntityScoped(stored)) {
    if (isPlainObject(stored.default)) layers.push(stored.default);
    const own = isPlainObject(stored.entities) ? stored.entities[entityType] : undefined;
    if (isPlainObject(own)) layers.push(own);
  } else if (isPlainObject(stored)) {
    layers.push(stored);
  }
  const merged: Record<string, unknown> = {};
  for (const layer of layers) for (const [external, ccb] of Object.entries(layer)) merged[external] = ccb;
  const effective: FlatMapping = {};
  for (const [external, ccb] of Object.entries(merged)) if (typeof ccb === 'string' && ccb !== '') effective[external] = ccb;
  // a mapping saved before each entity had only its own code still names `code` / `businessCode`: read it as the field it stands for today (a mapping onto the retired `businessCode` is dropped)
  return currentFieldMap(entityType, effective);
}

/** Reads a record's fields through a mapping: with no entries the fields pass through as they are, otherwise only the mapped ones are kept, under their CCB names. */
export function applyFieldMapping(rawFields: Record<string, unknown>, mapping: FlatMapping): Record<string, unknown> {
  const entries = Object.entries(mapping);
  if (entries.length === 0) return rawFields;
  const mapped: Record<string, unknown> = {};
  for (const [external, ccb] of entries) if (external in rawFields) mapped[ccb] = rawFields[external];
  return mapped;
}

/** What is wrong with a mapping a caller wants to store, in words — undefined when it is acceptable. `undefined` / `null` (no mapping) is acceptable. */
export function validateStoredFieldMapping(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) return 'The field mapping must be an object.';

  const checkMap = (label: string, map: unknown, entityType: MappedEntityType | null, allowNull: boolean): string | undefined => {
    if (!isPlainObject(map)) return `${label} must be an object of external field name → CCB field name.`;
    const entries = Object.entries(map);
    if (entries.length > PROFILE_LIMITS.defaultMappingMax) return `${label} has too many entries (at most ${PROFILE_LIMITS.defaultMappingMax}).`;
    for (const [external, ccb] of entries) {
      if (!external.trim() || external.length > 100) return `${label}: "${external.slice(0, 40)}" is not a usable external field name.`;
      if (ccb === null) {
        if (!allowNull) return `${label}: "${external}" must name a CCB field.`;
        continue;
      }
      if (typeof ccb !== 'string' || !ccb.trim() || ccb.length > 100) return `${label}: "${external}" must name a CCB field.`;
      // the generic business code no longer exists on the five synchronized entities: each has its own code field (communityCode, propertyCode, unitCode, masterMeterCode, subMeterCode)
      if (currentFieldName(entityType ?? MappedEntityType.COMMUNITY, ccb.trim()) === null) return `${label}: "${ccb}" is not a CCB field any more. Map the provider's code to the entity's own code field (communityCode, propertyCode, unitCode, masterMeterCode or subMeterCode).`;
      // An entity-scoped map is checked against what the entity type may own; a field outside it could never be applied.
      if (entityType !== null && !(OWNABLE_FIELDS_BY_ENTITY[entityType] ?? []).includes(ccb)) return `${label}: "${ccb}" is not a field a source may own on ${entityType}.`;
    }
    return undefined;
  };

  if (!isEntityScoped(raw)) {
    // legacy: one flat map of text → text, exactly as it has always been saved
    if (Object.values(raw).some((ccb) => typeof ccb === 'object' && ccb !== null)) {
      return 'The field mapping mixes the flat and the per-entity forms. Use either external → CCB pairs, or { default, entities }.';
    }
    return checkMap('The field mapping', raw, null, false);
  }

  const { default: general, entities, rules, ...others } = raw as Record<string, unknown>;
  const [unknownKey] = Object.keys(others);
  if (unknownKey) return `Unknown field mapping key "${unknownKey}": use "default", "entities" and "rules".`;
  if (rules !== undefined) {
    const rulesProblem = validateStoredFieldRules(rules);
    if (rulesProblem) return rulesProblem;
  }
  if (general !== undefined) {
    const problem = checkMap('The default mapping', general, null, true);
    if (problem) return problem;
  }
  if (entities !== undefined) {
    if (!isPlainObject(entities)) return 'The per-entity mappings must be an object of entity type → mapping.';
    for (const [type, map] of Object.entries(entities)) {
      if (!ENTITY_TYPES.has(type)) return `"${type}" is not an entity type CCB synchronizes.`;
      const problem = checkMap(`The mapping for ${type}`, map, type as MappedEntityType, true);
      if (problem) return problem;
    }
  }
  return undefined;
}
