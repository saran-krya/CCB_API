import { MappedEntityType } from './entities/entity-source-mapping.entity';
import { MASTER_METER_SYNC_FIELDS, METER_SYNC_CONTEXT_FIELDS, SUB_METER_SYNC_FIELDS } from '../meter/meter-origin.constants';

/**
 * The only fields an external source may ever claim ownership of (see IntegrationSourceService's
 * `ownershipRules` validation) — plain master-data identity fields, read directly off each entity
 * (`src/modules/{community,property,unit}/entities/*.entity.ts`). Deliberately excludes,
 * on every entity: `status`/`statusSource` (governed by the dedicated status/source mechanism, not generic
 * field sync — see docs/SOURCE_REGISTRY_FOUNDATION.md §4), and
 * on Unit specifically: `monthlyRent` (billing), `occupancyStatus`/`handoverDate` (operational), `subMeter`
 * (meter configuration), `ownerId`/`tenantId` (customer/billing-account identifiers). This is the real,
 * enforced safeguard behind "CCB-owned operational fields, cooling service information, meter configuration
 * and billing data must not be overwritten by external master-data synchronization" — not just a UI
 * suggestion: `IntegrationSourceService.create()`/`update()` reject any `ownershipRules` entry outside this
 * list, so this can never be mis-saved even though nothing consumes `ownershipRules` yet (Phase 2).
 *
 * There is NO generic business code on any of the five entities. Each has only its own code — `communityCode`, `propertyCode`, `unitCode`, `masterMeterCode`, `subMeterCode` (sync/source-entity-code.ts), the code its
 * provider sends under `fields` and the Meter Asset Register is matched against. Each is an ORDINARY ownable field, listed first: ticking it (or leaving the ownership "not set", which owns every field) lets the source write
 * it; choosing a list without it means the source does not write it. Nothing is ever added to a choice behind the administrator's back.
 */
export const OWNABLE_FIELDS_BY_ENTITY: Record<MappedEntityType, readonly string[]> = {
  [MappedEntityType.COMMUNITY]: ['communityCode', 'name', 'description', 'location', 'address', 'city', 'state', 'zipCode', 'country', 'contactPerson', 'contactEmail', 'contactPhone'],
  [MappedEntityType.PROPERTY]: ['propertyCode', 'name', 'propertyType', 'numberOfFloors', 'description', 'location', 'address', 'city', 'state', 'zipCode', 'country', 'contactPerson', 'contactEmail', 'contactPhone'],
  [MappedEntityType.UNIT]: ['unitCode', 'unitNumber', 'floorNumber', 'unitType', 'unitSize', 'bedrooms', 'bathrooms', 'balcony', 'parkingSpaces', 'amenities', 'description'],
  // Meter master data (lists live in meter/meter-origin.constants.ts so the meter module and the sync engine can never disagree about what a source may own). A meter's status,
  // origin, property / master meter / unit, installation date, assignments, readings and billing are CCB's and are not here (its code is the source's when the source sends one).
  [MappedEntityType.MASTER_METER]: MASTER_METER_SYNC_FIELDS,
  [MappedEntityType.SUB_METER]: SUB_METER_SYNC_FIELDS,
};

export const SYNC_DIRECTION = {
  INBOUND: 'inbound', // external system -> CCB only
  OUTBOUND: 'outbound', // CCB -> external system only
  BIDIRECTIONAL: 'bidirectional',
} as const;

export type SyncDirection = (typeof SYNC_DIRECTION)[keyof typeof SYNC_DIRECTION];

/** Phase 2: the minimum fields `SyncOrchestratorService` requires before it will CREATE a new CCB record
 *  from an external one — every value here is also a member of `OWNABLE_FIELDS_BY_ENTITY` (a required field
 *  must be settable, or no source could ever satisfy the requirement). Does not apply to an UPDATE of an
 *  already-existing record (an update only ever touches fields actually present in the incoming payload). */
export const REQUIRED_FIELDS_BY_ENTITY: Record<MappedEntityType, readonly string[]> = {
  [MappedEntityType.COMMUNITY]: ['name', 'communityCode'],
  [MappedEntityType.PROPERTY]: ['name', 'propertyCode'],
  [MappedEntityType.UNIT]: ['unitNumber', 'floorNumber', 'unitType'],
  [MappedEntityType.MASTER_METER]: ['serialNumber'],
  [MappedEntityType.SUB_METER]: ['serialNumber'],
};

/**
 * What each side of an integration source is told when it reaches for the other's (docs/INTEGRATION_RESPONSIBILITIES.md). Every refusal names the SETTING (`authConfig`, `fieldMapping` …), never a value.
 *   - PLATFORM (PLATFORM_INTEGRATION_MANAGE): the CONNECTION — base URL and credentials (`authConfig`, one encrypted blob), the webhook secret, connection tests, connection health, the technical error text.
 *   - BUSINESS (INTEGRATION_SOURCE_*): everything else — registration, name / type, supported entities, field mapping, ownership rules, direction, schedule, enabling, sync runs, history, conflicts.
 *     Full access to the integration part (INTEGRATION_SOURCE_MANAGE) also works with the connection; the test source stays the platform's alone.
 */
export const INTEGRATION_ACCESS_MESSAGE = {
  CONNECTION_REFUSAL:
    'The connection of an integration source (base URL, credentials, webhook secret) needs full access to the integration part or the platform administrator.',
  BUSINESS_REFUSAL:
    'The business settings of an integration source (name, type, entities, field mapping, ownership rules, direction, schedule, enabling) are managed by the business administrator; the platform administrator completes the connection and may switch a source off.',
  /** The platform administrator can only switch a source OFF: a source is switched on by the business, once the connection is complete. */
  PLATFORM_CANNOT_ENABLE: 'A source is switched on by the business administrator once its connection is complete; the platform administrator can only switch it off.',
  CONNECTION_INCOMPLETE:
    'This source cannot be switched on yet: its connection (base URL and credentials) has not been entered. Enter the connection first; then it can be enabled.',
  REGISTER_THEN_ENABLE: 'Register the integration first; it can be enabled once its connection has been completed.',
  TEST_SOURCE_PLATFORM_ONLY: 'A test source cannot be registered or selected by the business administrator.',
  /** What a caller without the connection access reads in place of a sync run's technical error: a connection error names hosts, ports and accounts. */
  ERROR_DETAIL_HIDDEN: 'The last attempt failed. The technical detail is visible to whoever manages the connection.',
} as const;

/**
 * entityType -> the parent entity type a record must reference before it can be created: the SAME SOURCE'S own parent, found by the id that source gives it (parent-resolution/).
 *   Company A (master data):  Community (root) -> Property -> Unit
 *   Company B (meter data):   Master meter (root) -> Sub meter
 * A master meter has NO parent in a sync. Which property it stands at, and which unit a sub meter serves, are CCB's own decisions made by the Meter Asset Mapping workflow — never read
 * from the meter provider and never resolved across sources.
 */
export const PARENT_ENTITY_TYPE: Partial<Record<MappedEntityType, MappedEntityType>> = {
  [MappedEntityType.PROPERTY]: MappedEntityType.COMMUNITY,
  [MappedEntityType.UNIT]: MappedEntityType.PROPERTY,
  [MappedEntityType.SUB_METER]: MappedEntityType.MASTER_METER,
};

/** The CCB field a resolved parent id is written to when a record is created. */
export const PARENT_FIELD_NAME: Partial<Record<MappedEntityType, string>> = {
  [MappedEntityType.PROPERTY]: 'communityId',
  [MappedEntityType.UNIT]: 'propertyId',
  [MappedEntityType.SUB_METER]: 'masterMeterId',
};

/** The levels above an entity type within ITS OWN source's hierarchy, nearest first (a unit: property, community; a sub meter: master meter). Empty for a root. */
export function ancestorEntityTypes(entityType: MappedEntityType): MappedEntityType[] {
  const out: MappedEntityType[] = [];
  let current: MappedEntityType | undefined = PARENT_ENTITY_TYPE[entityType];
  while (current && !out.includes(current)) {
    out.push(current);
    current = PARENT_ENTITY_TYPE[current];
  }
  return out;
}

/** The order a run processes entity types in, whatever order they were asked for: a record's parent is always synced before it. Community -> Property -> Unit -> Master meter -> Sub meter. */
export const SYNC_ORDER: readonly MappedEntityType[] = [
  MappedEntityType.COMMUNITY,
  MappedEntityType.PROPERTY,
  MappedEntityType.UNIT,
  MappedEntityType.MASTER_METER,
  MappedEntityType.SUB_METER,
];

/** The meter entity types: written through the meter inventory's sync handlers, and checked against the duplicate probe before anything is created. */
export const METER_ENTITY_TYPES: readonly MappedEntityType[] = [MappedEntityType.MASTER_METER, MappedEntityType.SUB_METER];

/**
 * What a source may REPORT about a record beyond the fields it owns — per entity type, by the name its field mapping targets. It is kept with the mapping (`external_context`) for an
 * administrator to read and is never applied: where a meter is installed is changed only by the Meter Assignment workflow, never by a sync. A meter provider's own notion of a property or a unit is
 * not read at all (it is not in this list), so nothing about it can reach the inventory.
 */
export const CONTEXT_FIELDS_BY_ENTITY: Partial<Record<MappedEntityType, readonly string[]>> = {
  [MappedEntityType.MASTER_METER]: METER_SYNC_CONTEXT_FIELDS,
  [MappedEntityType.SUB_METER]: METER_SYNC_CONTEXT_FIELDS,
};
