import { MappedEntityType } from '../entities/entity-source-mapping.entity';

/**
 * Names that a SAVED integration configuration (a source's `fieldMapping` and `ownershipRules`, written before each of the five entities had only its own code) may still carry, and what they are today:
 *
 *   Community   `code`          -> `communityCode`    (the same column, communities.code)
 *   Property    `code`          -> `propertyCode`     (the same column, properties.property_code)
 *   every one   `businessCode`  -> gone: no entity has a generic business code any more, so there is nothing to map it to
 *
 * The rename keeps what an administrator chose; the removal drops a choice that no longer has a target (it is never turned into a different field). Reading a saved configuration through these functions is what lets
 * every source saved before the change keep working, and show — when it is opened again — the CCB field names the screens offer today. Pure: no database.
 */
const RENAMED_FIELDS: Partial<Record<MappedEntityType, Readonly<Record<string, string>>>> = {
  [MappedEntityType.COMMUNITY]: { code: 'communityCode' },
  [MappedEntityType.PROPERTY]: { code: 'propertyCode' },
};

const RETIRED_FIELDS: readonly string[] = ['businessCode'];

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const ENTITY_TYPES = new Set<string>(Object.values(MappedEntityType));

/** The CCB field a saved name stands for today, or null when the field no longer exists. */
export function currentFieldName(entityType: MappedEntityType, name: string): string | null {
  if (RETIRED_FIELDS.includes(name)) return null;
  return RENAMED_FIELDS[entityType]?.[name] ?? name;
}

/** A list of CCB field names (an ownership choice) as it reads today: renamed, retired ones dropped, no name twice, order kept. An empty list stays empty — "none selected" is a choice of its own. */
export function currentFieldList(entityType: MappedEntityType, names: readonly string[]): string[] {
  const out: string[] = [];
  for (const name of names) {
    const current = typeof name === 'string' ? currentFieldName(entityType, name) : null;
    if (current !== null && !out.includes(current)) out.push(current);
  }
  return out;
}

/** A map of provider field -> CCB field (a rename mapping) as it reads today: the CCB side renamed, a mapping onto a retired field dropped. A `null` ("do not map this one") is kept as it is. */
export function currentFieldMap<T extends string | null>(entityType: MappedEntityType, map: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [provider, ccb] of Object.entries(map)) {
    if (ccb === null) {
      out[provider] = ccb;
      continue;
    }
    if (typeof ccb !== 'string') continue;
    const current = currentFieldName(entityType, ccb);
    if (current !== null) out[provider] = current as T;
  }
  return out;
}

/** Saved ownership rules as they read today (per entity type). Absent stays absent ("not set"), an empty list stays empty ("none selected"). */
export function currentOwnershipRules(rules: unknown): Record<string, string[]> | null {
  if (!isPlainObject(rules)) return null;
  const out: Record<string, string[]> = {};
  for (const [entityType, list] of Object.entries(rules)) {
    out[entityType] = ENTITY_TYPES.has(entityType) && Array.isArray(list) ? currentFieldList(entityType as MappedEntityType, list as string[]) : (list as string[]);
  }
  return out;
}

/**
 * A stored field mapping as it reads today, for the shapes whose CCB side belongs to ONE entity type: the per-entity maps (`entities.<type>`) and the field rules' targets (`rules.<type>[].target`). A flat map
 * and the `default` map apply to every entity type, so the same saved name can mean two different fields there (`code`: a community's or a property's) — those are read per entity type when a record is mapped
 * (effectiveFieldMapping), and here only a mapping onto the retired `businessCode` is dropped, which is the same for all of them.
 */
export function currentStoredFieldMapping(stored: unknown): unknown {
  if (!isPlainObject(stored)) return stored;
  const withoutRetired = <T extends string | null>(map: Record<string, T>): Record<string, T> => {
    const out: Record<string, T> = {};
    for (const [provider, ccb] of Object.entries(map)) if (!(typeof ccb === 'string' && RETIRED_FIELDS.includes(ccb))) out[provider] = ccb;
    return out;
  };
  const scoped = isPlainObject(stored.entities) || isPlainObject(stored.default) || isPlainObject(stored.rules);
  if (!scoped) return withoutRetired(stored as Record<string, string>);

  const next: Record<string, unknown> = { ...stored };
  if (isPlainObject(stored.default)) next.default = withoutRetired(stored.default as Record<string, string | null>);
  if (isPlainObject(stored.entities)) {
    next.entities = Object.fromEntries(
      Object.entries(stored.entities).map(([type, map]) => [type, ENTITY_TYPES.has(type) && isPlainObject(map) ? currentFieldMap(type as MappedEntityType, map as Record<string, string | null>) : map]),
    );
  }
  if (isPlainObject(stored.rules)) {
    next.rules = Object.fromEntries(
      Object.entries(stored.rules).map(([type, rules]) => [
        type,
        ENTITY_TYPES.has(type) && Array.isArray(rules)
          ? rules.flatMap((rule) => {
              if (!isPlainObject(rule) || typeof rule.target !== 'string') return [rule];
              const target = currentFieldName(type as MappedEntityType, rule.target);
              return target === null ? [] : [target === rule.target ? rule : { ...rule, target }];
            })
          : rules,
      ]),
    );
  }
  return next;
}
