/**
 * Unit normalization (decision D2): every reading entering the ingestion core is in kWh. A source's value is converted with a factor that is either
 * built in (kWh itself) or explicitly configured on the source; a unit nobody configured is REJECTED — a unit is never silently assumed, and a
 * missing unit is only accepted when the source declares a default.
 */

import { MAX_READING_ABS } from '../../sftp/reading-values.util';

export const CANONICAL_UNIT = 'kWh';

/** Labels (compared lower-case, without spaces / dots / dashes / middle dots) that already mean kWh. */
const KWH_ALIASES = new Set(['kwh', 'kwhr', 'kilowatthour', 'kilowatthours']);

export interface UnitPolicy {
  mode: 'strict' | 'passthrough';
  defaultUnit?: string;
  conversions: Record<string, number>;
}

export type UnitNormalization = { ok: true; value: number; unit: string; factor: number } | { ok: false; reason: string };

export const unitKey = (label: string): string => label.toLowerCase().replace(/[\s.\-·]/g, '');

export function isKwhLabel(label: string): boolean {
  return KWH_ALIASES.has(unitKey(label));
}

/** A conversion table keyed by normalized label, validated: every factor must be a finite number above zero. */
export function buildConversionTable(conversions: Record<string, number>): { table: Map<string, number>; issues: string[] } {
  const table = new Map<string, number>();
  const issues: string[] = [];
  for (const [label, factor] of Object.entries(conversions ?? {})) {
    if (!label.trim() || label.length > 20) issues.push(`"${label.slice(0, 20)}" is not a usable unit label.`);
    else if (typeof factor !== 'number' || !Number.isFinite(factor) || factor <= 0) issues.push(`The factor for "${label}" must be a number greater than zero.`);
    else if (isKwhLabel(label) && factor !== 1) issues.push(`"${label}" means kWh: its factor can only be 1.`);
    else table.set(unitKey(label), factor);
  }
  return { table, issues };
}

/** Converts one value to kWh under `policy`. `valueNumber` is already a valid number; `unitLabel` is what the source sent (null/empty when absent). */
export function normalizeToKwh(valueNumber: number, unitLabel: string | null | undefined, policy: UnitPolicy, table?: Map<string, number>): UnitNormalization {
  const label = (unitLabel ?? '').trim() || (policy.defaultUnit ?? '').trim();
  if (!label) return { ok: false, reason: 'the source sent no unit and none is configured as its default — a unit is never assumed' };
  const key = unitKey(label);
  const conversions = table ?? buildConversionTable(policy.conversions).table;
  const factor = isKwhLabel(label) ? 1 : conversions.get(key);
  if (factor === undefined) return { ok: false, reason: `no conversion factor to kWh is configured for the unit "${label.slice(0, 20)}"` };
  const converted = round4(valueNumber * factor);
  if (!Number.isFinite(converted) || Math.abs(converted) >= MAX_READING_ABS) return { ok: false, reason: `the value is out of range after converting from ${label.slice(0, 20)} to kWh` };
  return { ok: true, value: converted, unit: CANONICAL_UNIT, factor };
}

/** Rounds to the 4 decimals the reading column holds, without the 1.00049999… artefacts of binary floating point. */
export function round4(value: number): number {
  return Number((Math.round((value + Number.EPSILON * Math.sign(value)) * 1e4) / 1e4).toFixed(4));
}
