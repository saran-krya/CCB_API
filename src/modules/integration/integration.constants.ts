import { MappedEntityType } from './entities/entity-source-mapping.entity';

/**
 * The only fields an external source may ever claim ownership of (see IntegrationSourceService's
 * `ownershipRules` validation) — plain master-data identity fields, read directly off each entity
 * (`src/modules/{community,property,unit}/entities/*.entity.ts`). Deliberately excludes,
 * on every entity: `status`/`statusSource` (governed by the dedicated status/source mechanism, not generic
 * field sync — see docs/SOURCE_REGISTRY_FOUNDATION.md §4), `businessCode` (a billing-system identifier), and
 * on Unit specifically: `monthlyRent` (billing), `occupancyStatus`/`handoverDate` (operational), `subMeter`
 * (meter configuration), `ownerId`/`tenantId` (customer/billing-account identifiers). This is the real,
 * enforced safeguard behind "CCB-owned operational fields, cooling service information, meter configuration
 * and billing data must not be overwritten by external master-data synchronization" — not just a UI
 * suggestion: `IntegrationSourceService.create()`/`update()` reject any `ownershipRules` entry outside this
 * list, so this can never be mis-saved even though nothing consumes `ownershipRules` yet (Phase 2).
 */
export const OWNABLE_FIELDS_BY_ENTITY: Record<MappedEntityType, readonly string[]> = {
  [MappedEntityType.COMMUNITY]: ['name', 'code', 'description', 'location', 'address', 'city', 'state', 'zipCode', 'country', 'contactPerson', 'contactEmail', 'contactPhone'],
  [MappedEntityType.PROPERTY]: ['name', 'code', 'propertyType', 'numberOfFloors', 'description', 'location', 'address', 'city', 'state', 'zipCode', 'country', 'contactPerson', 'contactEmail', 'contactPhone'],
  [MappedEntityType.UNIT]: ['unitNumber', 'floorNumber', 'unitType', 'unitSize', 'bedrooms', 'bathrooms', 'balcony', 'parkingSpaces', 'amenities', 'description'],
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
  [MappedEntityType.COMMUNITY]: ['name', 'code'],
  [MappedEntityType.PROPERTY]: ['name', 'code'],
  [MappedEntityType.UNIT]: ['unitNumber', 'floorNumber', 'unitType'],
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

/** Phase 2: entityType -> the parent entity type a hierarchy record must reference before it can be created
 *  (Community has none — it is the root). Mirrors the real Community -> Property -> Unit chain. */
export const PARENT_ENTITY_TYPE: Partial<Record<MappedEntityType, MappedEntityType>> = {
  [MappedEntityType.PROPERTY]: MappedEntityType.COMMUNITY,
  [MappedEntityType.UNIT]: MappedEntityType.PROPERTY,
};
