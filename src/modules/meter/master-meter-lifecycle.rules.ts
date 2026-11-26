import { MeterStatus } from './entities/meter-status.enum';

/**
 * Where a MASTER meter stands, and whether it may be deactivated directly.
 *
 * The database knows only `active` / `inactive` for a master meter, and it has no assignment of its own: a master meter belongs to ONE
 * property for good (`master_meters.property_id`), and the installation / commissioning / replacement workflow (`meter_assignments`,
 * MeterAssignmentService) places SUB meters on units. What a master meter does in service is carry the sub meters of its property, so
 * "installed" is read from them: a master meter is IN SERVICE while at least one of its sub meters is installed (mapped to a unit, or
 * holding an open assignment) — deactivating it then would cut off readings and billing of those units without going through the
 * workflow that closes an installation. With no installed sub meter it is IN STOCK: nothing depends on it, and it may be deactivated,
 * with a recorded reason.
 *
 * No state is stored: the stage is derived on every read from `status` and the installed sub meters, so it cannot drift from the
 * assignments that the existing services write. Nothing here deletes or rewrites a meter, an assignment or a reading.
 */
export const MASTER_METER_STAGE = {
  /** Active, and no sub meter under it is installed: it may be deactivated directly. */
  IN_STOCK: 'in_stock',
  /** Active, serving at least one installed sub meter: it is deactivated only by first taking those meters off / replacing them. */
  IN_SERVICE: 'in_service',
  /** Deactivated (record, readings, assignments and audit trail are kept). */
  INACTIVE: 'inactive',
} as const;
export type MasterMeterStage = (typeof MASTER_METER_STAGE)[keyof typeof MASTER_METER_STAGE];

/** Longest deactivation reason (kept in the audit entry, which has no column limit; this keeps the entry readable). */
export const DEACTIVATION_REASON_MAX_LENGTH = 500;

/**
 * SQL, for the alias `s` = sub_meters: the sub meter is INSTALLED — mapped to a unit (`unit_id`, the current pointer) or holding an
 * OPEN assignment. The two are written together by MeterAssignmentService; both are read so a half-written state still counts as
 * installed. Constant text: nothing a caller sends is ever put in it.
 */
export const INSTALLED_SUB_METER_SQL =
  '(s.unit_id IS NOT NULL OR EXISTS (SELECT 1 FROM meter_assignments ma WHERE ma.sub_meter_id = s.id AND ma.effective_to IS NULL AND ma.deleted_at IS NULL))';

export interface MasterMeterLifecycle {
  stage: MasterMeterStage;
  /** How many sub meters under this master meter are installed on a unit right now. */
  installedSubMeters: number;
  /** May the Deactivate action be used on this meter now? */
  canDeactivate: boolean;
  /** Why not, in a sentence an operator can act on; null when it can, or when the meter is already inactive. */
  deactivationBlockedReason: string | null;
}

export function deactivationBlockedMessage(installedSubMeters: number): string {
  const meters = installedSubMeters === 1 ? '1 sub meter is' : `${installedSubMeters} sub meters are`;
  return (
    `${meters} installed under this master meter, so it cannot be deactivated directly: that would interrupt their readings and billing. ` +
    'Take those meters off their units, or replace them, in Meter Operations first.'
  );
}

export function masterMeterLifecycle(status: MeterStatus, installedSubMeters: number): MasterMeterLifecycle {
  const installed = Math.max(0, Math.trunc(Number(installedSubMeters) || 0));
  if (status !== MeterStatus.ACTIVE) {
    return { stage: MASTER_METER_STAGE.INACTIVE, installedSubMeters: installed, canDeactivate: false, deactivationBlockedReason: null };
  }
  if (installed > 0) {
    return {
      stage: MASTER_METER_STAGE.IN_SERVICE,
      installedSubMeters: installed,
      canDeactivate: false,
      deactivationBlockedReason: deactivationBlockedMessage(installed),
    };
  }
  return { stage: MASTER_METER_STAGE.IN_STOCK, installedSubMeters: 0, canDeactivate: true, deactivationBlockedReason: null };
}

/** The reason as it is stored: trimmed, inner whitespace kept; null when there is none (a missing, blank or non-text value). */
export function normaliseDeactivationReason(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const reason = value.trim();
  return reason.length > 0 ? reason : null;
}
