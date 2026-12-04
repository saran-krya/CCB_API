import { LOV_CATEGORY } from '../lov/lov.constants';

/**
 * Where a meter record came from. One inventory holds both (the `master_meters` and `sub_meters` tables); the origin only says who
 * CREATED the record, never who owns its operational data:
 *   - `CCB`      registered in CCB (the Register meter form, or a bulk file import). Every meter that existed before the hybrid inventory is CCB-origin.
 *   - `EXTERNAL` created by an external integration source's meter master-data sync (`origin_source_id` names the source).
 * Installation, assignment, replacement, readings and billing are the same for both: a meter is installed only through MeterAssignmentService.
 */
export enum MeterOrigin {
  CCB = 'CCB',
  EXTERNAL = 'EXTERNAL',
}

/** Which of the two inventory tables a meter record lives in. */
export enum MeterKind {
  MASTER = 'master',
  SUB = 'sub',
}

/**
 * Meter master-data fields whose values come from a managed list (the LOV module, Settings > Lists), never from a list typed into the code.
 * The meter stores the list value's CODE. `field` is the entity / DTO property name — the same name a source's field mapping targets.
 */
export const METER_LOV_FIELDS = [
  { field: 'meterType', category: LOV_CATEGORY.METER_TYPE, label: 'Meter type' },
  { field: 'meterSize', category: LOV_CATEGORY.METER_SIZE, label: 'Meter size' },
  { field: 'communicationType', category: LOV_CATEGORY.METER_COMMUNICATION_TYPE, label: 'Communication type' },
  { field: 'unitOfMeasure', category: LOV_CATEGORY.METER_UNIT_OF_MEASURE, label: 'Unit of measure' },
] as const;

export type MeterLovField = (typeof METER_LOV_FIELDS)[number]['field'];

/** The free-form technical details a meter may carry (JSON object), capped so one record cannot bloat the table. */
export const TECHNICAL_DETAILS_MAX_BYTES = 8 * 1024;

/**
 * The meter master-data fields an external source may OWN (create and update). Everything else on a meter is CCB's: its status, origin, property /
 * master meter / unit, installation date, assignments, readings and billing. A meter's own code (`masterMeterCode` / `subMeterCode`) is the only code it has: the source's when the source sends one (CCB generates its own
 * only otherwise). The integration module's OWNABLE_FIELDS_BY_ENTITY is built from these lists.
 */
export const MASTER_METER_SYNC_FIELDS = ['masterMeterCode', 'serialNumber', 'dtuId', 'mBusAddress', 'meterMake', 'meterModel', 'meterType', 'meterSize', 'communicationType', 'unitOfMeasure', 'technicalDetails'] as const;
export const SUB_METER_SYNC_FIELDS = ['subMeterCode', 'serialNumber', 'mBusAddress', 'meterMake', 'meterModel', 'meterType', 'meterSize', 'communicationType', 'unitOfMeasure', 'technicalDetails'] as const;

/** The prefix of the code CCB generates for a meter that has none (registered here, or synced from a source that sent none): `MMT-000123` / `SMT-000123`. Written to the meter's OWN code field, never to a generic one. */
export const METER_CODE_PREFIX = { [MeterKind.MASTER]: 'MMT', [MeterKind.SUB]: 'SMT' } as const;

/**
 * What a source may REPORT about a meter, kept beside the mapping for an administrator to read and never applied: where a meter stands (its property, its unit) is changed only by the
 * Meter Asset Mapping and installation workflows (MeterAssignmentService, MeterPlacementService). A meter provider's own property / unit references are deliberately NOT here: a meter sync
 * knows nothing about CCB's estate. Names are what a source's field mapping targets.
 */
export const METER_SYNC_CONTEXT_FIELDS = ['floor', 'installationDate', 'initialReading', 'location'] as const;

/** What each source-ownable field is called in a message or a table. */
export const METER_FIELD_LABEL: Readonly<Record<string, string>> = {
  masterMeterCode: 'Master meter code',
  subMeterCode: 'Sub meter code',
  serialNumber: 'Serial number',
  dtuId: 'DTU id',
  mBusAddress: 'M-Bus address',
  meterMake: 'Make',
  meterModel: 'Model',
  meterType: 'Meter type',
  meterSize: 'Meter size',
  communicationType: 'Communication type',
  unitOfMeasure: 'Unit of measure',
  technicalDetails: 'Technical details',
};

/**
 * The fields of a master / sub meter that ONE integration source owns: what a source may own for the kind of meter, narrowed by the source's ownership rules. A source with no rule for the entity
 * type owns every field it may ("not set"); a rule that names none owns nothing ("none selected"); a rule that names some owns exactly those. Nothing is added to a choice: the meter's code is an ordinary field of the list.
 * This is the same rule the sync engine applies when it decides what to write (SyncOrchestratorService.allowedFieldsFor), so what a screen shows as "managed by the source" is exactly what a sync can overwrite.
 * A name a saved rule may still carry from before (`businessCode`) is not an ownable field, so it never selects anything.
 */
export function ownedMeterFields(kind: MeterKind, ownershipRules: unknown): string[] {
  const ownable: readonly string[] = kind === MeterKind.MASTER ? MASTER_METER_SYNC_FIELDS : SUB_METER_SYNC_FIELDS;
  const entity = kind === MeterKind.MASTER ? 'master_meters' : 'sub_meters';
  const rules = typeof ownershipRules === 'object' && ownershipRules !== null && !Array.isArray(ownershipRules) ? (ownershipRules as Record<string, unknown>) : null;
  const explicit = rules !== null && Object.prototype.hasOwnProperty.call(rules, entity);
  const chosen = explicit ? (Array.isArray(rules[entity]) ? (rules[entity] as unknown[]) : []) : ownable;
  return ownable.filter((field) => chosen.includes(field));
}
