/**
 * How the Meter Inventory and the Meter Operations lists narrow sub meters by where each one stands on its unit.
 *
 * The three states are the ones the sub meter's own `commissioningStatus` field already reports (`unmapped` = in stock, `not_commissioned` = mapped but no baseline
 * reading recorded yet, `commissioned`), plus `mapped` (the last two together). They are expressed as SQL against the sub meter list's own alias (`s`), so a filter and the
 * status shown on the row can never disagree: both come from `sub_meters.unit_id` (the current pointer) and the OPEN assignment of `meter_assignments`.
 */
export const SUB_METER_MAPPING_FILTERS = ['mapped', 'unmapped', 'not_commissioned', 'commissioned'] as const;
export type SubMeterMappingFilter = (typeof SUB_METER_MAPPING_FILTERS)[number];

/** SQL, for the alias `s` = sub_meters: the meter has an OPEN assignment that has been commissioned. Constant text — nothing a caller sends is ever put in it. */
export const COMMISSIONED_OPEN_ASSIGNMENT_SQL =
  'EXISTS (SELECT 1 FROM meter_assignments ma WHERE ma.sub_meter_id = s.id AND ma.effective_to IS NULL AND ma.deleted_at IS NULL AND ma.commissioned_on IS NOT NULL)';

/** The WHERE condition (alias `s`) for one filter value. */
export function subMeterMappingCondition(mapping: SubMeterMappingFilter): string {
  switch (mapping) {
    case 'unmapped':
      return 's.unit_id IS NULL';
    case 'mapped':
      return 's.unit_id IS NOT NULL';
    case 'commissioned':
      return `s.unit_id IS NOT NULL AND ${COMMISSIONED_OPEN_ASSIGNMENT_SQL}`;
    case 'not_commissioned':
      return `s.unit_id IS NOT NULL AND NOT ${COMMISSIONED_OPEN_ASSIGNMENT_SQL}`;
  }
}

/** The condition (alias `u` = units) for "this unit has / has no sub meter" — used by the map-to-a-unit picker, which must offer every FREE unit of a property. */
export function unitHasSubMeterCondition(hasSubMeter: boolean): string {
  const exists = 'EXISTS (SELECT 1 FROM sub_meters sm WHERE sm.unit_id = u.id AND sm.deleted_at IS NULL)';
  return hasSubMeter ? exists : `NOT ${exists}`;
}

/** What the Meter Inventory's summary cards show. Counts only: nothing here is a business rule. */
export interface MeterInventorySummary {
  master: { total: number; active: number; inactive: number };
  /** Who created the records: CCB (registered here) or EXTERNAL (synced from an integration source). */
  origin: { master: { ccb: number; external: number }; sub: { ccb: number; external: number } };
  sub: {
    total: number;
    active: number;
    inactive: number;
    /** On a unit (mapped). */
    mapped: number;
    /** In stock: no unit. */
    unmapped: number;
    /** Mapped with a recorded baseline reading. */
    commissioned: number;
    /** Mapped, baseline reading not recorded yet. */
    notCommissioned: number;
    /** In stock and active: ready to be installed. */
    awaitingInstallation: number;
  };
}

type RawCounts = Record<string, string | number | null | undefined>;

const count = (raw: RawCounts | undefined, key: string): number => Number(raw?.[key] ?? 0) || 0;

/** The summary from the two aggregate rows the queries return (every figure may come back as a string, or null on an empty table). */
export function buildInventorySummary(master: RawCounts | undefined, sub: RawCounts | undefined): MeterInventorySummary {
  const mapped = count(sub, 'mapped');
  const commissioned = count(sub, 'commissioned');
  const origin = (raw: RawCounts | undefined) => {
    const external = count(raw, 'external');
    return { ccb: Math.max(0, count(raw, 'total') - external), external };
  };
  return {
    origin: { master: origin(master), sub: origin(sub) },
    master: { total: count(master, 'total'), active: count(master, 'active'), inactive: count(master, 'inactive') },
    sub: {
      total: count(sub, 'total'),
      active: count(sub, 'active'),
      inactive: count(sub, 'inactive'),
      mapped,
      unmapped: count(sub, 'unmapped'),
      commissioned,
      notCommissioned: Math.max(0, mapped - commissioned),
      awaitingInstallation: count(sub, 'awaitingInstallation'),
    },
  };
}
