import { MeterStatus } from './entities/meter-status.enum';

/**
 * Where a SUB meter stands, and whether it may be deactivated directly — the sub-meter counterpart of master-meter-lifecycle.rules.ts, with the same approach.
 *
 * The database knows only `active` / `inactive` for a sub meter; where it stands on a unit comes from the Meter Assignment workflow (`sub_meters.unit_id`, the current
 * pointer, and the OPEN row of `meter_assignments` — written together by MeterAssignmentService: assign / commission / unassign / replace). So the stage is DERIVED on every
 * read from `status` and that state; nothing is stored, nothing can drift, and nothing here deletes or rewrites a meter, an assignment or a reading.
 *
 *   IN STOCK      active, on no unit — nothing depends on it. It may be deactivated directly, with a recorded reason.
 *   ASSIGNED      active, on a unit, baseline reading not recorded yet — an active Unit-Meter assignment exists.
 *   COMMISSIONED  active, on a unit, commissioned — it measures the unit, so readings and billing depend on it.
 *   INACTIVE      deactivated. The record, its assignments (with their final readings), its readings and its audit trail all stay.
 *
 * An ASSIGNED or COMMISSIONED meter is never deactivated by a status change: that would cut off the unit's readings and billing without closing the assignment and recording
 * the final reading. The way out is the existing workflow — take it off the unit (Meter Unassignment: ends the assignment with its final reading and returns the meter to stock,
 * where it may then be deactivated) or replace it (Meter Replacement: ends its assignment with the old meter's final reading, starts the new meter's with its initial reading and
 * retires the old meter itself).
 */
export const SUB_METER_STAGE = {
  IN_STOCK: 'in_stock',
  ASSIGNED: 'assigned',
  COMMISSIONED: 'commissioned',
  INACTIVE: 'inactive',
} as const;
export type SubMeterStage = (typeof SUB_METER_STAGE)[keyof typeof SUB_METER_STAGE];

/** What the stage is read from: is the meter on a unit (a unit pointer or an open assignment), has that assignment been commissioned, and which unit. */
export interface SubMeterInstallation {
  installed: boolean;
  commissioned: boolean;
  unitNumber: string | null;
}

export interface SubMeterLifecycle {
  stage: SubMeterStage;
  /** May the Deactivate action be used on this meter now? */
  canDeactivate: boolean;
  /** Why not, in a sentence an operator can act on; null when it can, or when the meter is already inactive. */
  deactivationBlockedReason: string | null;
}

export function subMeterDeactivationBlockedMessage(installation: Pick<SubMeterInstallation, 'commissioned' | 'unitNumber'>): string {
  const unit = installation.unitNumber ? `unit ${installation.unitNumber}` : 'a unit';
  const standing = installation.commissioned ? `installed and commissioned on ${unit}` : `assigned to ${unit}`;
  return (
    `This sub meter is ${standing}, so it cannot be deactivated directly: that would interrupt its readings and billing. ` +
    'Take it off the unit (Meter Unassignment), or replace it (Meter Replacement), in Meter Operations first.'
  );
}

export function subMeterLifecycle(status: MeterStatus, installation: SubMeterInstallation): SubMeterLifecycle {
  if (status !== MeterStatus.ACTIVE) {
    return { stage: SUB_METER_STAGE.INACTIVE, canDeactivate: false, deactivationBlockedReason: null };
  }
  if (installation.installed) {
    return {
      stage: installation.commissioned ? SUB_METER_STAGE.COMMISSIONED : SUB_METER_STAGE.ASSIGNED,
      canDeactivate: false,
      deactivationBlockedReason: subMeterDeactivationBlockedMessage(installation),
    };
  }
  return { stage: SUB_METER_STAGE.IN_STOCK, canDeactivate: true, deactivationBlockedReason: null };
}
