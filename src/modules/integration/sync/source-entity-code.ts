import { MappedEntityType } from '../entities/entity-source-mapping.entity';

/**
 * THE entity-specific code a source gives its record, found in ONE place for a synchronization, a webhook delivery, a file import and a preview alike (SyncOrchestratorService.processRecord and planRecord), so what a
 * preview promises is exactly what a run writes.
 *
 * A provider identifies each record by its numeric id (`records[].id`, kept as the record's EXTERNAL id) AND by a code of its own kind, under `fields`:
 *
 *   Community     fields.communityCode      -> `communityCode`    (communities.code)
 *   Property      fields.propertyCode       -> `propertyCode`     (properties.property_code)
 *   Unit          fields.unitCode           -> `unitCode`         (units.unit_code)
 *   Master meter  fields.masterMeterCode    -> `masterMeterCode`  (master_meters.master_meter_code)
 *   Sub meter     fields.subMeterCode       -> `subMeterCode`     (sub_meters.sub_meter_code)
 *
 * The CCB field has the provider's own name, and it is the ONLY code the record has: there is no generic business code to fall back on. The code is stored EXACTLY as sent (no trimming, no re-casing) and updated
 * whenever the provider changes it. It is never derived from the provider's id, a unit number or a serial number.
 *
 * Found, in this order:
 *   1. the field mapping or a field rule already produced it: the CCB field is set and is left alone;
 *   2. the record's own attribute under any spelling of its name — `unitCode`, `unit_code`, `UnitCode`, `unit-code` ... — even when a mapping keeps only the fields it names.
 *
 * Pure: no database, no network. Whether the field is then WRITTEN is the ownership rules' decision like any other field (an ordinary ownable field).
 */
export interface EntityCodeSlot {
  /** The attribute the provider sends under `fields`. */
  readonly attribute: string;
  /** The CCB field the code is written to. */
  readonly field: string;
  /** What a message calls it. */
  readonly label: string;
}

export const ENTITY_CODE_SLOT: Readonly<Record<MappedEntityType, EntityCodeSlot>> = {
  [MappedEntityType.COMMUNITY]: { attribute: 'communityCode', field: 'communityCode', label: 'Community code' },
  [MappedEntityType.PROPERTY]: { attribute: 'propertyCode', field: 'propertyCode', label: 'Property code' },
  [MappedEntityType.UNIT]: { attribute: 'unitCode', field: 'unitCode', label: 'Unit code' },
  [MappedEntityType.MASTER_METER]: { attribute: 'masterMeterCode', field: 'masterMeterCode', label: 'Master meter code' },
  [MappedEntityType.SUB_METER]: { attribute: 'subMeterCode', field: 'subMeterCode', label: 'Sub meter code' },
};

/** The width of every entity-specific code column (communities.code, properties.property_code, units.unit_code, master_meters.master_meter_code, sub_meters.sub_meter_code). */
export const ENTITY_CODE_MAX_LENGTH = 50;

const isBlank = (value: unknown): boolean => value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

/** `unitCode`, `unit_code`, `UnitCode`, `UNIT-CODE`, `unit code`: the same name written differently. */
const sameName = (name: string, attribute: string): boolean => name.toLowerCase().replace(/[\s_-]+/g, '') === attribute.toLowerCase();

/** Whether a provider field is the entity's own code attribute (`unitCode` in any spelling): the sync reads it whatever the mapping says, so a preview never reports it as unread. */
export const isEntityCodeName = (name: string, slot: Pick<EntityCodeSlot, 'attribute'>): boolean => sameName(name, slot.attribute);

/**
 * `mapped` with the entity's code field set from the record's own attribute when the mapping gave none. The SAME object when nothing was added; the record's own fields are never touched. A blank attribute is no code.
 */
export function applySourceEntityCode(entityType: MappedEntityType, mapped: Record<string, unknown>, record: { fields: Record<string, unknown> }): Record<string, unknown> {
  const slot = ENTITY_CODE_SLOT[entityType];
  if (!slot || !isBlank(mapped[slot.field])) return mapped;
  const raw = record.fields ?? {};
  const own = Object.keys(raw).find((name) => sameName(name, slot.attribute) && !isBlank(raw[name]));
  return own === undefined ? mapped : { ...mapped, [slot.field]: raw[own] };
}
