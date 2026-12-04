/**
 * Meter asset mapping — the vocabulary shared by the matching rules, the services, the entities and the DTOs. See docs/METER_ASSET_MAPPING.md.
 *
 * Two independent providers: the MASTER-DATA provider (Company A: communities, properties, units) and the METER provider (Company B: master meters, sub meters). Company B does not know
 * Company A's identifiers, so an "installation / asset mapping" file says, in the words of the ENTITY CODES the providers send (`masterMeterCode`, `propertyCode`, `subMeterCode`, `unitCode` — stored in
 * master_meters.master_meter_code, properties.property_code, sub_meters.sub_meter_code and units.unit_code), which meter belongs where; CCB resolves each code to its own record (meter-asset-resolver.service.ts —
 * among the records the provider of that kind currently sends) and only then decides what to write. A code is never a CCB id, a unit number, a serial number, a business code or a provider record id.
 */

/** The logical fields of one mapping row. The provider's real column names are configured per import (the field mapping) — nothing here is an assumption about an export format. */
export const MAPPING_FIELDS = ['masterMeterReference', 'propertyReference', 'subMeterReference', 'unitReference', 'mappingReference'] as const;
export type MappingField = (typeof MAPPING_FIELDS)[number];

/**
 * The four fields that point at a record — and that EVERY row of an import must carry: one row is one complete mapping (master meter, its property, a sub meter, its unit). `mappingReference` is the
 * provider's own id of the mapping row — traceability and the idempotency key, never matched against a CCB record, and not a column of the asset register template.
 */
export const REFERENCE_FIELDS = ['masterMeterReference', 'propertyReference', 'subMeterReference', 'unitReference'] as const;
export type ReferenceField = (typeof REFERENCE_FIELDS)[number];

/**
 * The columns of the asset register file in the words of its downloadable template (Meter Management → Import Asset Register, in this order). The row-level messages name a reference by its column, so a
 * person reading "Sub Meter Code is missing" knows which cell to fill. The web screen keeps the same four names (lib/constants/meter-asset-mapping.constants.ts, REQUIRED_COLUMNS).
 */
export const ASSET_REGISTER_COLUMN: Readonly<Record<ReferenceField, string>> = {
  masterMeterReference: 'Master Meter Code',
  propertyReference: 'Property Code',
  subMeterReference: 'Sub Meter Code',
  unitReference: 'Unit Code',
};

/** What the matching engine decided about one mapping row. One vocabulary, produced in one place (meter-asset-mapping.rules.ts). */
export const MAPPING_OUTCOME = {
  /** Every reference resolves to exactly one record, the hierarchy is consistent and nothing conflicts: the mapping can be made. */
  MATCHED: 'matched',
  /** One or more references name no record of the provider's source. */
  UNMATCHED: 'unmatched',
  /** A reference names more than one record: CCB never picks. */
  AMBIGUOUS: 'ambiguous',
  /** The records exist but do not fit together (another property, another master meter, an inactive meter) or the row is malformed. */
  INVALID: 'invalid',
  /** The mapping repeats or contradicts another row of the file, or contradicts a mapping CCB already holds. */
  DUPLICATE: 'duplicate',
  /** CCB already holds exactly this mapping: nothing is written, the file only confirms it. */
  ALREADY_MAPPED: 'already_mapped',
  /** The mapping is valid but waits for an authorized person (the import was run to review first, or a person resolved a reference by hand). */
  REVIEW_REQUIRED: 'review_required',
} as const;
export type MappingOutcome = (typeof MAPPING_OUTCOME)[keyof typeof MAPPING_OUTCOME];
export const MAPPING_OUTCOME_VALUES: readonly MappingOutcome[] = Object.values(MAPPING_OUTCOME);

/** Where a mapping record stands in the review workflow. */
export const MAPPING_STATUS = {
  /** An open exception (or a valid mapping waiting for approval): somebody has to look. */
  PENDING_REVIEW: 'pending_review',
  /** The mapping holds in CCB — made by this workflow, or already there and confirmed by the file. */
  MAPPED: 'mapped',
  /** A person refused the provider's mapping, with a reason. Kept while the file's row stays the same. */
  REJECTED: 'rejected',
} as const;
export type MappingStatus = (typeof MAPPING_STATUS)[keyof typeof MAPPING_STATUS];
export const MAPPING_STATUS_VALUES: readonly MappingStatus[] = Object.values(MAPPING_STATUS);

/** How a mapping came to be. */
export const MAPPING_METHOD = {
  /** Matched automatically from a provider's file. */
  PROVIDER_IMPORT: 'provider_import',
  /** Matched automatically from records the provider's system posted. */
  API: 'api',
  /** A person resolved a reference or approved the mapping. */
  MANUAL_RESOLUTION: 'manual_resolution',
} as const;
export type MappingMethod = (typeof MAPPING_METHOD)[keyof typeof MAPPING_METHOD];

export const IMPORT_CHANNEL = { FILE: 'file', API: 'api' } as const;
export type ImportChannel = (typeof IMPORT_CHANNEL)[keyof typeof IMPORT_CHANNEL];

/** `auto`: the matched mappings are made as part of the import. `review`: they are recorded as REVIEW_REQUIRED and made only when a person approves them. */
export const APPLY_MODE = { AUTO: 'auto', REVIEW: 'review' } as const;
export type ApplyMode = (typeof APPLY_MODE)[keyof typeof APPLY_MODE];

/** The relationship a finding is about. */
export const MAPPING_RELATIONSHIP = {
  MASTER_PROPERTY: 'master_property',
  SUB_UNIT: 'sub_unit',
  SUB_MASTER: 'sub_master',
  ROW: 'row',
} as const;
export type MappingRelationship = (typeof MAPPING_RELATIONSHIP)[keyof typeof MAPPING_RELATIONSHIP];

/** The reasons a row is not (or not yet) a mapping. Stable codes: the screens translate them, the tests pin them. */
export const FINDING_CODE = {
  INCOMPLETE_ROW: 'incomplete_row',
  INVALID_IDENTIFIER: 'invalid_identifier',
  MASTER_METER_NOT_FOUND: 'master_meter_not_found',
  PROPERTY_NOT_FOUND: 'property_not_found',
  SUB_METER_NOT_FOUND: 'sub_meter_not_found',
  UNIT_NOT_FOUND: 'unit_not_found',
  MASTER_METER_AMBIGUOUS: 'master_meter_ambiguous',
  PROPERTY_AMBIGUOUS: 'property_ambiguous',
  SUB_METER_AMBIGUOUS: 'sub_meter_ambiguous',
  UNIT_AMBIGUOUS: 'unit_ambiguous',
  SUB_MASTER_MISMATCH: 'sub_master_mismatch',
  MASTER_PROPERTY_CONFLICT: 'master_property_conflict',
  /** The master meter (or the sub meter's master meter) has not been placed at a property yet, so there is no property to compare the unit with. */
  MASTER_METER_NOT_PLACED: 'master_meter_not_placed',
  /** The row would place a master meter at a property that already has another master meter (a property has one). */
  PROPERTY_HAS_OTHER_MASTER_METER: 'property_has_other_master_meter',
  UNIT_PROPERTY_MISMATCH: 'unit_property_mismatch',
  UNIT_MASTER_PROPERTY_MISMATCH: 'unit_master_property_mismatch',
  UNIT_SUB_PROPERTY_MISMATCH: 'unit_sub_property_mismatch',
  SUB_METER_INACTIVE: 'sub_meter_inactive',
  MASTER_METER_INACTIVE: 'master_meter_inactive',
  SUB_METER_MAPPED_ELSEWHERE: 'sub_meter_mapped_elsewhere',
  UNIT_HAS_OTHER_METER: 'unit_has_other_meter',
  REPEATED_ROW: 'repeated_row',
  CONFLICTING_ROWS: 'conflicting_rows',
  AWAITING_APPROVAL: 'awaiting_approval',
  APPLY_REFUSED: 'apply_refused',
} as const;
export type FindingCode = (typeof FINDING_CODE)[keyof typeof FINDING_CODE];

/** Limits of one import: a larger file is refused, never silently cut. */
export const MAX_IMPORT_ROWS = 5_000;
export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
export const MAX_IDENTIFIER_LENGTH = 150;
export const MAX_DECISION_REASON_LENGTH = 500;
export const MIN_DECISION_REASON_LENGTH = 3;
/** The most rows a preview (dry run) sends back: the problems first, then the rest. The summary counts always cover every row. */
export const MAX_PREVIEW_ROWS = 1_000;
/** How many references go into one `IN (...)` lookup. */
export const LOOKUP_CHUNK_SIZE = 500;

/** The `action` verbs written under AUDIT_MODULE.METER_ASSET_MAPPING. `entityId` = the mapping record, or the import for IMPORT. Names, ids and reasons only. */
export const MAPPING_AUDIT_ACTION = {
  IMPORT: 'IMPORT',
  AUTO_MAP: 'AUTO_MAP',
  CONFIRM: 'CONFIRM',
  RESOLVE: 'RESOLVE',
  APPROVE: 'APPROVE',
  REJECT: 'REJECT',
  RETRY: 'RETRY',
} as const;
