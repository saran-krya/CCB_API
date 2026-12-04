import { BadRequestException } from '@nestjs/common';
import { MasterMeter } from './entities/master-meter.entity';
import { Property } from '../property/entities/property.entity';
import { Unit } from '../unit/entities/unit.entity';

/**
 * Pure rules of the meter <-> unit mapping (no database), shared by the services and the reading ingestion.
 */

/** One period a meter measured a unit. `effectiveFrom` is inclusive, `effectiveTo` is EXCLUSIVE (the day it stopped); null = still open. */
export interface AssignmentWindow {
  unitId: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  /** Why the period ended (`replaced`, `unmapped`, `remapped`); absent / null while it is open or when the caller does not need it. */
  endReason?: string | null;
}

/**
 * The day the meter's last assignment ended BECAUSE IT WAS REPLACED, when `date` is on or after that day and no assignment covers `date` — i.e. a reading dated `date` can only come
 * from the old device, still reporting after it was taken off. Null otherwise (the meter was never replaced, or `date` is before the replacement, or another window covers it).
 */
export function replacedOnOrBefore(windows: readonly AssignmentWindow[], date: string): string | null {
  if (windows.length === 0 || windows.some((w) => windowCovers(w, date))) return null;
  const ended = windows
    .filter((w) => w.endReason === 'replaced' && w.effectiveTo !== null && w.effectiveTo <= date)
    .map((w) => w.effectiveTo as string)
    .sort();
  return ended.length > 0 ? ended[ended.length - 1] : null;
}

/** True when a reading dated `date` (YYYY-MM-DD) falls inside the window. */
export function windowCovers(window: AssignmentWindow, date: string): boolean {
  return window.effectiveFrom <= date && (window.effectiveTo === null || date < window.effectiveTo);
}

/**
 * The unit a meter measured on `date`, from its assignment history.
 *
 * `currentUnitId` is the meter's current pointer (`sub_meters.unit_id`). It is the answer ONLY for a meter that has no history at all
 * (a stock meter, which has no unit either way, or a mapping made before the history existed). A meter WITH history that was not
 * assigned on `date` was not measuring any unit that day: the answer is null, not the pointer.
 */
export function unitOnDate(windows: readonly AssignmentWindow[], date: string, currentUnitId: number | null): number | null {
  if (windows.length === 0) return currentUnitId;
  return windows.find((w) => windowCovers(w, date))?.unitId ?? null;
}

/**
 * A sub meter belongs to ONE property, and so do the master meter above it and the unit it measures. A relation that was not loaded
 * (a caller that only holds ids) is skipped rather than guessed.
 */
export function assertSameProperty(property: Property | null | undefined, masterMeter: MasterMeter | null, unit: Unit | null): void {
  if (!property) return;
  if (masterMeter?.property && masterMeter.property.id !== property.id) {
    throw new BadRequestException(
      `Master meter ${masterMeter.masterMeterCode ?? `#${masterMeter.id}`} belongs to property "${masterMeter.property.name}", not "${property.name}" — a sub meter must be registered on the same property as its master meter`,
    );
  }
  if (unit?.property && unit.property.id !== property.id) {
    throw new BadRequestException(
      `Unit ${unit.unitNumber} belongs to property "${unit.property.name}", not "${property.name}" — a sub meter can only be mapped to a unit of its own property`,
    );
  }
}
