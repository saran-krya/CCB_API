import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { applyFieldMapping, effectiveFieldMapping, FlatMapping } from './field-mapping';
import { applyFieldRules, FieldRule, ruleReadsOf, usableRules } from './field-rules';

/**
 * THE one place a provider's record fields become CCB fields — for a synchronization, a webhook delivery, a preview and the sync contract validation alike. It composes the two halves of a source's field mapping:
 *
 *   rename mapping   `field-mapping.ts` — which provider field is which CCB field (the provider profile's default, the source's "all entity types" map, the source's own map for the entity type), exactly as it
 *                    has always worked: with no entries the provider's field names are passed through, with entries only the mapped fields are kept;
 *   field rules      `field-rules.ts` — how a value is read and changed on the way (nested paths, transformations, value maps, defaults, required / nullable), stored beside it as `fieldMapping.rules`.
 *
 * The rename mapping is applied first; the rules then read the provider's own fields and write their CCB fields over its result, so a rule always wins for the field it fills. A source with no rules is
 * mapped by the rename mapping alone — byte for byte what it was before rules existed.
 */
export interface FieldMapper {
  /** The CCB fields one record's provider fields produce, and — in words — why a rule could not fill its field (such a record fails; the run never does). */
  apply(raw: Record<string, unknown>): { fields: Record<string, unknown>; problems: string[] };
  /** The rename mapping in force (empty: the provider's field names pass through). */
  rename: FlatMapping;
  /** The provider fields the rules read (by their first name), each with the CCB field it feeds. */
  ruleReads: Record<string, string>;
  rules: readonly FieldRule[];
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The rules a stored field mapping holds for an entity type (`{ rules: { <entityType>: FieldRule[] } }`), tolerantly read. None: an empty list. */
export function storedRulesOf(stored: unknown, entityType: MappedEntityType): FieldRule[] {
  if (!isPlainObject(stored) || !isPlainObject(stored.rules)) return [];
  return usableRules(entityType, stored.rules[entityType]);
}

/** The mapper of one entity type under a source's stored field mapping and the provider profile's default rename mapping for it. */
export function fieldMapperFor(entityType: MappedEntityType, stored: unknown, profileDefault?: FlatMapping | null): FieldMapper {
  const rename = effectiveFieldMapping(entityType, stored, profileDefault);
  const rules = storedRulesOf(stored, entityType);
  return {
    rename,
    rules,
    ruleReads: ruleReadsOf(rules),
    apply(raw) {
      const renamed = applyFieldMapping(raw, rename);
      if (rules.length === 0) return { fields: renamed, problems: [] };
      const applied = applyFieldRules(raw, rules);
      return { fields: { ...renamed, ...applied.fields }, problems: applied.problems };
    },
  };
}
