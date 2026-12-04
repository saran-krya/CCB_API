/**
 * What a source's mapping says about units: the mode (strict / passthrough), the unit it assumes when a row sends none, and the factor of every unit to kWh. Changing any of it changes the
 * meaning of every reading that arrives afterwards (a factor of 1000 instead of 1 is a thousand-fold jump), so a change is recorded and raised as an alert for a person to look at.
 */
export interface UnitSettings {
  mode: string | null;
  defaultUnit: string | null;
  /** Unit label (lower case) -> factor to kWh. */
  conversions: Record<string, number>;
}

export function unitSettingsOf(mapping: Record<string, unknown> | null | undefined): UnitSettings {
  const units = (mapping?.units ?? {}) as { mode?: unknown; defaultUnit?: unknown; conversions?: unknown };
  const conversions: Record<string, number> = {};
  if (units.conversions && typeof units.conversions === 'object') {
    for (const [label, factor] of Object.entries(units.conversions as Record<string, unknown>)) {
      const n = Number(factor);
      if (Number.isFinite(n)) conversions[label.trim().toLowerCase()] = n;
    }
  }
  return {
    mode: typeof units.mode === 'string' ? units.mode : null,
    defaultUnit: typeof units.defaultUnit === 'string' && units.defaultUnit.trim() ? units.defaultUnit.trim().toLowerCase() : null,
    conversions,
  };
}

const canonical = (s: UnitSettings): string => JSON.stringify({ mode: s.mode, defaultUnit: s.defaultUnit, conversions: Object.fromEntries(Object.entries(s.conversions).sort(([a], [b]) => a.localeCompare(b))) });

export function unitSettingsEqual(a: UnitSettings, b: UnitSettings): boolean {
  return canonical(a) === canonical(b);
}

/** The change in a sentence: "mode strict → passthrough; mwh 1000 → 1; added wh = 0.001; removed gwh". Names and numbers only. */
export function describeUnitChange(before: UnitSettings, after: UnitSettings): string {
  const parts: string[] = [];
  if (before.mode !== after.mode) parts.push(`mode ${before.mode ?? 'unset'} → ${after.mode ?? 'unset'}`);
  if (before.defaultUnit !== after.defaultUnit) parts.push(`default unit ${before.defaultUnit ?? 'none'} → ${after.defaultUnit ?? 'none'}`);
  const labels = [...new Set([...Object.keys(before.conversions), ...Object.keys(after.conversions)])].sort();
  for (const label of labels) {
    const was = before.conversions[label];
    const is = after.conversions[label];
    if (was === undefined) parts.push(`added ${label} = ${is}`);
    else if (is === undefined) parts.push(`removed ${label}`);
    else if (was !== is) parts.push(`${label} ${was} → ${is}`);
  }
  return parts.join('; ');
}
