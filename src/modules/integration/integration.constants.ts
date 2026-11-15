import { MappedEntityType } from './entities/entity-source-mapping.entity';

/**
 * The only fields an external source may ever claim ownership of (see IntegrationSourceService's
 * `ownershipRules` validation) — plain master-data identity fields, read directly off each entity
 * (`src/modules/{community,development,phase,property,unit}/entities/*.entity.ts`). Deliberately excludes,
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
  [MappedEntityType.DEVELOPMENT]: ['name', 'code', 'description', 'location', 'contactPerson', 'contactEmail', 'contactPhone'],
  [MappedEntityType.PHASE]: ['name', 'code', 'description'],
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
  [MappedEntityType.DEVELOPMENT]: ['name', 'code'],
  [MappedEntityType.PHASE]: ['name', 'code'],
  [MappedEntityType.PROPERTY]: ['name', 'code'],
  [MappedEntityType.UNIT]: ['unitNumber', 'floorNumber', 'unitType'],
};

/** Phase 2: entityType -> the parent entity type a hierarchy record must reference before it can be created
 *  (Community has none — it is the root). Mirrors the real Community -> Development -> Phase -> Property ->
 *  Unit chain. Property is a special case handled directly in `SyncOrchestratorService.resolveParentFields`
 *  (CCB's own data model lets a Property's parent be a Phase OR a Community directly); this map still lists
 *  Property -> Phase as its PRIMARY expected shape for anything that only needs "does this entity type have
 *  a parent at all" (e.g. `MockAdapter`'s dataset generator). */
export const PARENT_ENTITY_TYPE: Partial<Record<MappedEntityType, MappedEntityType>> = {
  [MappedEntityType.DEVELOPMENT]: MappedEntityType.COMMUNITY,
  [MappedEntityType.PHASE]: MappedEntityType.DEVELOPMENT,
  [MappedEntityType.PROPERTY]: MappedEntityType.PHASE,
  [MappedEntityType.UNIT]: MappedEntityType.PROPERTY,
};
