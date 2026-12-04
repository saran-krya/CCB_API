/**
 * What becomes of each field a provider sends (the "unmapped / ignored fields" report of a sync preview). Pure: it reads a record's own field names through the source's mapping, exactly as a sync does
 * (applyFieldMapping: with no mapping the fields pass through under their own names, with one only the mapped fields are read), and says for each provider field whether it is
 *   - applied      a CCB field this source owns: a sync writes it;
 *   - reference    kept beside the mapping for a person to read (a meter's unit / floor / location …), never applied;
 *   - ignored      read, but not written: it is a CCB field this source does not own, or not a CCB field at all;
 *   - unmapped     not read at all: the source has a mapping and this provider field is not in it (or, with no mapping, its name is not a CCB field).
 */
import { EntityCodeSlot, isEntityCodeName } from './source-entity-code';

export type FieldUseKind = 'applied' | 'reference' | 'ignored' | 'unmapped';

export interface FieldUseRow {
  /** The provider's own field name. */
  field: string;
  kind: FieldUseKind;
  /** The CCB field it maps to, when it maps to one. */
  ccbField: string | null;
  reason: string;
  /** How many records carried it. */
  records: number;
}

export interface FieldUseRules {
  /** The CCB fields this source may write for the entity type (its ownership rules). */
  allowed: ReadonlySet<string>;
  /** Every CCB field a source can own for the entity type. */
  ownable: readonly string[];
  /** The CCB names of what a source may report beside what it owns (kept for reference). */
  reference: readonly string[];
  /** The entity's own code (`communityCode`, `propertyCode`, `unitCode`, `masterMeterCode`, `subMeterCode`): read from the record whatever the mapping says (applySourceEntityCode), so never reported as unread. */
  entityCode?: EntityCodeSlot;
}

/** A value of a map by its OWN key (a provider field called `constructor` is not an entry of an object). */
const own = (map: Record<string, string>, key: string): string | undefined => (Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined);

/**
 * How each field of ONE record is used. `readByRule` names the provider fields a FIELD RULE reads (provider-profile/field-rules.ts), each with the CCB field it feeds: a field a rule reads is used even though the rename
 * mapping does not list it. With no rules it is empty and nothing changes.
 */
export function classifyProviderFields(
  raw: Record<string, unknown>,
  mapping: Record<string, string>,
  rules: FieldUseRules,
  readByRule: Record<string, string> = {},
): Array<Omit<FieldUseRow, 'records'>> {
  const mapped = Object.keys(mapping).length > 0;
  return Object.keys(raw).map((field) => {
    // the entity's own code (`unitCode` ...) is read from the record's own attribute whatever its spelling and whatever the mapping says (applySourceEntityCode), so it is never reported as unread
    const entityCode = rules.entityCode && isEntityCodeName(field, rules.entityCode) ? rules.entityCode.field : undefined;
    const ccb = own(mapping, field) ?? own(readByRule, field) ?? entityCode ?? (mapped ? undefined : field);
    if (ccb === undefined) return { field, kind: 'unmapped' as const, ccbField: null, reason: 'Not in this source\'s field mapping, so it is not read.' };
    if (rules.allowed.has(ccb)) return { field, kind: 'applied' as const, ccbField: ccb, reason: 'Written by the sync.' };
    if (rules.reference.includes(ccb)) return { field, kind: 'reference' as const, ccbField: ccb, reason: 'Kept for reference only; a sync never applies it.' };
    if (rules.ownable.includes(ccb)) return { field, kind: 'ignored' as const, ccbField: ccb, reason: `This source does not own "${ccb}" (see Field ownership), so it is not written.` };
    return mapped
      ? { field, kind: 'ignored' as const, ccbField: ccb, reason: `"${ccb}" is not a CCB field this source can fill, so it is not written.` }
      : { field, kind: 'unmapped' as const, ccbField: null, reason: 'Not a CCB field name and not mapped to one, so it is not read.' };
  });
}

/** Counts the use of each provider field over many records of one entity type; `rows()` lists what is NOT simply applied, most-seen first. */
export class FieldUseTally {
  private readonly seen = new Map<string, FieldUseRow>();

  add(uses: Array<Omit<FieldUseRow, 'records'>>): void {
    for (const use of uses) {
      const key = JSON.stringify([use.field, use.kind, use.ccbField]);
      const row = this.seen.get(key);
      if (row) row.records++;
      else this.seen.set(key, { ...use, records: 1 });
    }
  }

  /** The fields a person should know about: everything except what is applied. */
  rows(): FieldUseRow[] {
    return [...this.seen.values()].filter((row) => row.kind !== 'applied').sort((a, b) => b.records - a.records || a.field.localeCompare(b.field));
  }
}
