/**
 * Meter assignment history: which sub meter measured which unit, and for which dates.
 *
 * Until now "which meter belongs to this unit" was one pointer, `sub_meters.unit_id` (UNIQUE). Changing it overwrote the
 * past, a retired meter kept blocking its unit, and nothing recorded when a meter was installed, commissioned or replaced.
 * `meter_assignments` is the history. `sub_meters.unit_id` stays as the "current" pointer, so every existing reader keeps
 * working; MeterAssignmentService is the only writer of both, in one transaction, so they cannot drift apart.
 */

/** Why an assignment ended. NULL while it is open. */
export const ASSIGNMENT_END_REASON = {
  /** The meter was taken off the unit and returned to stock. */
  UNMAPPED: 'unmapped',
  /** Another meter took over the unit (the old meter is retired). */
  REPLACED: 'replaced',
  /** The meter was moved to another unit. */
  REMAPPED: 'remapped',
} as const;
export type AssignmentEndReason = (typeof ASSIGNMENT_END_REASON)[keyof typeof ASSIGNMENT_END_REASON];

/**
 * The SQL of the generated column `open_unit_key` -- the exact text TypeORM keeps for it in `typeorm_metadata`. It is NULL once the
 * assignment is closed (or soft-deleted) and `unit_id` while it is open, so the unique index on it allows ONE open assignment per
 * unit; MySQL treats every NULL as distinct, so closed rows never collide. The migration
 * `1798800000000-CreateMeterAssignments.ts` repeats these expressions as its own constants, and a spec keeps all copies identical.
 */
export const OPEN_UNIT_KEY_EXPRESSION = 'CASE WHEN `effective_to` IS NULL AND `deleted_at` IS NULL THEN `unit_id` ELSE NULL END';
/** Same idea per meter: a meter is open on at most ONE unit. */
export const OPEN_SUB_METER_KEY_EXPRESSION = 'CASE WHEN `effective_to` IS NULL AND `deleted_at` IS NULL THEN `sub_meter_id` ELSE NULL END';

/** Largest reading a DECIMAL(14,4) column holds (ten integer digits). */
export const MAX_ASSIGNMENT_READING = 9_999_999_999.9999;

/** Longest note / reason stored on an assignment (the column is varchar(500)). */
export const ASSIGNMENT_NOTE_MAX_LENGTH = 500;
