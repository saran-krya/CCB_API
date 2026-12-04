/**
 * External meter master import and automatic mapping — the vocabulary.
 *
 * Three separate concepts are kept apart throughout this module:
 *   1. EXTERNAL IDENTIFICATION — the identifier a provider uses for a device (`meter_external_ids`, scoped to a reading source);
 *   2. CCB METER MATCHING — which CCB meter (`sub_meters`) a provider record is about;
 *   3. PHYSICAL INSTALLATION — which unit a meter is in (`meter_assignments`, Engine 2). This module only READS it: it never creates, changes or ends an assignment.
 */

/** What became of a provider record. */
export const RECORD_STATUS = {
  /** The provider's identifier is mapped to a CCB meter (`meter_external_ids`). */
  MAPPED: 'mapped',
  /** The exception queue: an administrator has to decide. */
  PENDING: 'pending_review',
  /** Not usable (an invalid row) or refused by an administrator. */
  REJECTED: 'rejected',
} as const;
export type RecordStatus = (typeof RECORD_STATUS)[keyof typeof RECORD_STATUS];

/** Why a record is in the exception queue. */
export const EXCEPTION_TYPE = {
  /** Nothing in CCB matches the evidence the record carries. */
  NO_MATCH: 'no_match',
  /** More than one CCB meter matches (a serial number on several meters, an additional identifier shared …). */
  MULTIPLE_MATCHES: 'multiple_matches',
  /** The property / unit reference is missing, cannot be resolved to exactly one CCB unit, or contradicts itself. */
  UNIT_INFORMATION: 'unit_information',
  /** The identifier is already linked to another CCB meter, or the CCB meter is already linked from this source under another identifier. */
  DUPLICATE_EXTERNAL_ID: 'duplicate_external_id',
  /** CCB's active assignment of the meter / unit contradicts what the provider reports (a replacement not yet recorded in CCB, a meter in another unit). */
  CONFLICTING_ASSIGNMENT: 'conflicting_assignment',
  /** The provider says where the meter is installed, but CCB does not show the meter installed there (not assigned to any unit). */
  UNVERIFIED_INSTALLATION: 'unverified_installation',
  /** The matched CCB meter is not active (inactive / decommissioned). */
  METER_NOT_ELIGIBLE: 'meter_not_eligible',
} as const;
export type ExceptionType = (typeof EXCEPTION_TYPE)[keyof typeof EXCEPTION_TYPE];

/** Exception types shown on the "Unmapped meters" and "Mapping conflicts" screens. */
export const UNMAPPED_EXCEPTIONS: readonly ExceptionType[] = [EXCEPTION_TYPE.NO_MATCH, EXCEPTION_TYPE.UNIT_INFORMATION, EXCEPTION_TYPE.UNVERIFIED_INSTALLATION, EXCEPTION_TYPE.METER_NOT_ELIGIBLE];
export const CONFLICT_EXCEPTIONS: readonly ExceptionType[] = [EXCEPTION_TYPE.MULTIPLE_MATCHES, EXCEPTION_TYPE.DUPLICATE_EXTERNAL_ID, EXCEPTION_TYPE.CONFLICTING_ASSIGNMENT];

/** How a mapped record got its mapping. */
export const RESOLUTION = {
  /** The engine created the mapping from verified evidence. */
  AUTO: 'auto',
  /** A verified mapping for the identifier already existed (made earlier, by the engine or by hand) and agrees with the record. */
  EXISTING: 'existing',
  /** An administrator decided, with a reason. */
  MANUAL: 'manual',
} as const;
export type Resolution = (typeof RESOLUTION)[keyof typeof RESOLUTION];

/** The evidence a match rests on, in the order they are tried. */
export const EVIDENCE = {
  EXISTING_MAPPING: 'existing_mapping',
  SERIAL_NUMBER: 'serial_number',
  PROPERTY_UNIT: 'property_unit',
  ADDITIONAL_IDENTIFIER: 'additional_identifier',
  MANUAL: 'manual',
} as const;
export type Evidence = (typeof EVIDENCE)[keyof typeof EVIDENCE];

/** The lifecycle of a row of `meter_external_ids`. A mapping is never deleted or overwritten: it is closed (`valid_to`) or revoked, and the row stays. */
export const MAPPING_STATUS = { VERIFIED: 'verified', REVOKED: 'revoked' } as const;
export const MAPPING_METHOD = {
  /** Added by hand on the source's "Meter identifiers" tab (before the import existed). */
  MANUAL_ALIAS: 'manual_alias',
  AUTO: 'auto',
  MANUAL_RESOLUTION: 'manual_resolution',
  /** The new device of a meter REPLACEMENT, mapped from the replacement date (see ReplacementMappingService / syncAliasesOnReplacement). */
  REPLACEMENT: 'replacement',
} as const;

export const IMPORT_STATUS = { PROCESSING: 'processing', COMPLETED: 'completed', FAILED: 'failed' } as const;
export type ImportStatus = (typeof IMPORT_STATUS)[keyof typeof IMPORT_STATUS];
export const IMPORT_CHANNEL = { FILE: 'file', API: 'api' } as const;
export type ImportChannel = (typeof IMPORT_CHANNEL)[keyof typeof IMPORT_CHANNEL];

/** Largest import accepted in one request (rows). A bigger master list is sent in parts: re-importing is idempotent. */
export const MAX_IMPORT_ROWS = 20_000;
/** Largest uploaded master file. */
export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
/** How many rejected rows an import keeps as records (the count is always exact). */
export const MAX_SAMPLE_CANDIDATES = 8;
