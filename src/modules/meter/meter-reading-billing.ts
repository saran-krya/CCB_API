import { EntityManager } from 'typeorm';
import { Bill, BillStatus } from '../billing-management/entities/bill.entity';
import type { BillingOfReading } from './meter-reading-review.rules';

/**
 * Which readings are already part of a GENERATED bill.
 *
 * A bill stores no list of reading ids — it stores its unit, its billing period and the consumption calculated from the unit's readings inside that period
 * (BillingManagementService: `unit_id = :unit AND reading_date BETWEEN period start AND period end`). So the link is the same one billing itself reads by:
 * a reading belongs to a bill when a bill that is not cancelled covers the reading's UNIT and its DATE. A cancelled bill no longer holds its readings.
 */
export interface ReadingBillingKey {
  id: number;
  /** The unit the reading is linked to (null for a reading no unit owns: nothing can have billed it). */
  unitId: number | null;
  /** YYYY-MM-DD */
  readingDate: string;
}

export interface BillCoverage {
  billId: number;
  billReference: string | null;
  billStatus: string;
  unitId: number;
  periodStart: string;
  periodEnd: string;
}

/** Pure: for each reading, the bill (if any) whose period and unit cover it. When a reading is covered by more than one bill, the earliest-period one is reported. */
export function matchBilledReadings(readings: ReadingBillingKey[], bills: BillCoverage[]): Map<number, BillingOfReading> {
  const result = new Map<number, BillingOfReading>();
  const byUnit = new Map<number, BillCoverage[]>();
  for (const bill of bills) byUnit.set(bill.unitId, [...(byUnit.get(bill.unitId) ?? []), bill]);

  for (const reading of readings) {
    if (reading.unitId === null) continue;
    const covering = (byUnit.get(reading.unitId) ?? [])
      .filter((bill) => bill.periodStart <= reading.readingDate && reading.readingDate <= bill.periodEnd)
      .sort((a, b) => a.periodStart.localeCompare(b.periodStart) || a.billId - b.billId)[0];
    if (covering) {
      result.set(reading.id, {
        billId: covering.billId,
        billReference: covering.billReference,
        billStatus: covering.billStatus,
        periodStart: covering.periodStart,
        periodEnd: covering.periodEnd,
      });
    }
  }
  return result;
}

/** One read: the non-cancelled bills of these readings' units whose period touches the readings' date range. Read-only; takes no lock (the readings carry the lock). */
export async function loadBillsCovering(manager: EntityManager, readings: ReadingBillingKey[]): Promise<BillCoverage[]> {
  const keyed = readings.filter((r): r is ReadingBillingKey & { unitId: number } => r.unitId !== null);
  if (keyed.length === 0) return [];
  const unitIds = [...new Set(keyed.map((r) => r.unitId))];
  const dates = keyed.map((r) => r.readingDate).sort();
  const rows = await manager
    .createQueryBuilder(Bill, 'b')
    .select('b.id', 'billId')
    .addSelect('b.business_code', 'billReference')
    .addSelect('b.status', 'billStatus')
    .addSelect('b.unit_id', 'unitId')
    .addSelect("DATE_FORMAT(b.billing_period_start, '%Y-%m-%d')", 'periodStart')
    .addSelect("DATE_FORMAT(b.billing_period_end, '%Y-%m-%d')", 'periodEnd')
    .where('b.unit_id IN (:...unitIds)', { unitIds })
    .andWhere('b.status <> :cancelled', { cancelled: BillStatus.CANCELLED })
    .andWhere('b.deleted_at IS NULL')
    .andWhere('b.billing_period_start <= :lastDate', { lastDate: dates[dates.length - 1] })
    .andWhere('b.billing_period_end >= :firstDate', { firstDate: dates[0] })
    .getRawMany<{ billId: number | string; billReference: string | null; billStatus: string; unitId: number | string; periodStart: string; periodEnd: string }>();
  return rows.map((r) => ({
    billId: Number(r.billId),
    billReference: r.billReference ?? null,
    billStatus: r.billStatus,
    unitId: Number(r.unitId),
    periodStart: r.periodStart,
    periodEnd: r.periodEnd,
  }));
}

/** The generated bill each reading is part of (a reading in no bill is absent from the map). */
export async function findBilledReadings(manager: EntityManager, readings: ReadingBillingKey[]): Promise<Map<number, BillingOfReading>> {
  return matchBilledReadings(readings, await loadBillsCovering(manager, readings));
}
