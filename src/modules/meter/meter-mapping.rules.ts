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
      `Master meter ${masterMeter.businessCode ?? `#${masterMeter.id}`} belongs to property "${masterMeter.property.name}", not "${property.name}" — a sub meter must be registered on the same property as its master meter`,
    );
  }
  if (unit?.property && unit.property.id !== property.id) {
    throw new BadRequestException(
      `Unit ${unit.unitNumber} belongs to property "${unit.property.name}", not "${property.name}" — a sub meter can only be mapped to a unit of its own property`,
    );
  }
}
