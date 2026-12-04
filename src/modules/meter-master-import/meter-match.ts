import { MatchCandidate } from './entities/meter-master-record.entity';
import { EVIDENCE, EXCEPTION_TYPE, Evidence, ExceptionType, MAX_SAMPLE_CANDIDATES } from './meter-master.constants';
import { MasterMatchingConfig, NormalizedMasterRecord } from './meter-master-mapping';

/**
 * The matching engine's DECISION, as a pure function of what the provider's record says and what CCB already knows. It reads CCB's meters, assignments and mappings
 * (loaded by `MeterMatchingService`) and decides; it writes nothing. Three rules shape it:
 *
 *  - EVIDENCE in a fixed order: (1) an existing verified mapping of this identifier, (2) the exact serial number, (3) the verified property / unit, (4) an additional
 *    identifier — only if the mapping configured one. NEVER fuzzy: a serial number matches only itself (ignoring letter case and surrounding spaces), a unit
 *    reference matches only the unit it names.
 *  - A MATCH IS NOT AN INSTALLATION: whatever the evidence, the engine only ever MAPS the provider's identifier to a CCB meter. It never creates, changes or ends a
 *    Unit-Meter assignment (Engine 2 owns that, including replacements); where CCB's assignment history disagrees with the provider, the record goes to the exception
 *    queue instead.
 *  - AUTO-MAP only when every check passes: exactly one candidate, the meter is active, the property / unit reference resolves to exactly one CCB unit, CCB's OWN
 *    open assignment puts that meter in that unit, and the identifier is not already linked to another meter (nor the meter to another identifier of this source).
 */

/** A CCB meter as the matcher needs it. */
export interface CcbMeter {
  id: number;
  subMeterCode: string | null;
  serialNumber: string | null;
  status: string;
  /** The meter's open assignment (Engine 2), if it is installed. */
  assignment: { unitId: number; unitNumber: string | null; propertyId: number | null; propertyName: string | null; effectiveFrom: string } | null;
  /** The identifiers of THIS source that are currently mapped to this meter (verified, still open). */
  mappedExternalIds: string[];
  /** The DATABASE's equivalence token of the meter's serial number (meter-serial.util serialTokenSql): equal tokens = the database treats the serial numbers as the same. Absent: the code compares itself. */
  serialToken?: string | null;
}

/** What the record's property / unit reference came to. */
export type UnitResolution =
  | { state: 'absent' }
  | { state: 'unresolved'; detail: string }
  | { state: 'ambiguous'; detail: string }
  | { state: 'resolved'; unitId: number; label: string; activeMeter: CcbMeter | null };

export interface MatchInput {
  record: Pick<NormalizedMasterRecord, 'externalMeterId' | 'serialNumber' | 'additionalIdentifier'>;
  matching: MasterMatchingConfig;
  /** The meter this identifier is currently mapped to for this source, if any. */
  existingMapping: CcbMeter | null;
  /** Every CCB meter whose serial number the DATABASE treats as the record's (the same comparison that backs the unique index: case, whitespace, accents ...). */
  serialMatches: CcbMeter[];
  /** The database's equivalence token of the record's serial number, to compare with a meter's serialToken. */
  recordSerialToken?: string | null;
  /** Every CCB meter whose configured field equals the record's additional identifier. */
  additionalMatches: CcbMeter[];
  unit: UnitResolution;
}

export type MatchDecision =
  | { outcome: 'unchanged'; meter: CcbMeter; evidence: typeof EVIDENCE.EXISTING_MAPPING }
  | { outcome: 'auto_map'; meter: CcbMeter; evidence: Evidence; validFrom: string }
  | { outcome: 'exception'; type: ExceptionType; detail: string; candidates: MatchCandidate[] };

export const normalizeSerial = (serial: string): string => serial.trim().toUpperCase();

const label = (m: CcbMeter): string => m.subMeterCode ?? `meter #${m.id}`;

export function toCandidate(m: CcbMeter, note?: string): MatchCandidate {
  return { subMeterId: m.id, subMeterCode: m.subMeterCode, serialNumber: m.serialNumber, status: m.status, unit: m.assignment?.unitNumber ?? null, property: m.assignment?.propertyName ?? null, ...(note ? { note } : {}) };
}

export function decideMatch(input: MatchInput): MatchDecision {
  const { record, matching, existingMapping, serialMatches, additionalMatches, unit, recordSerialToken } = input;
  const serial = record.serialNumber ? normalizeSerial(record.serialNumber) : null;
  // Same serial number = what the database says (tokens); only a caller that has none falls back to the code's own trim + upper-case.
  const differentSerial = (m: CcbMeter): boolean => {
    if (!serial || !m.serialNumber) return false;
    return recordSerialToken && m.serialToken ? m.serialToken !== recordSerialToken : normalizeSerial(m.serialNumber) !== serial;
  };
  const exception = (type: ExceptionType, detail: string, meters: Array<[CcbMeter, string?]> = []): MatchDecision => ({
    outcome: 'exception',
    type,
    detail: detail.slice(0, 500),
    candidates: meters.slice(0, MAX_SAMPLE_CANDIDATES).map(([m, note]) => toCandidate(m, note)),
  });

  // ── 1. the identifier is already mapped ────────────────────────────────────────────────────────────────────────────────────
  if (existingMapping) {
    const m = existingMapping;
    if (differentSerial(m)) {
      return exception(
        EXCEPTION_TYPE.DUPLICATE_EXTERNAL_ID,
        `This identifier is already mapped to ${label(m)} (serial ${m.serialNumber}), but the provider now reports serial ${record.serialNumber}. If the device was replaced, record the replacement in Unit-Meter Assignment, then resolve this.`,
        [[m, 'currently mapped'], ...serialMatches.filter((x) => x.id !== m.id).map((x): [CcbMeter, string] => [x, 'has the reported serial number'])],
      );
    }
    if (unit.state === 'resolved' && m.assignment && m.assignment.unitId !== unit.unitId) {
      return exception(
        EXCEPTION_TYPE.CONFLICTING_ASSIGNMENT,
        `This identifier is mapped to ${label(m)}, which CCB has in unit ${m.assignment.unitNumber ?? '?'} (${m.assignment.propertyName ?? '?'}); the provider places it in unit ${unit.label}.`,
        [[m, 'currently mapped']],
      );
    }
    return { outcome: 'unchanged', meter: m, evidence: EVIDENCE.EXISTING_MAPPING };
  }

  // ── 2. the candidate, by evidence in order ─────────────────────────────────────────────────────────────────────────────────
  let meter: CcbMeter | null = null;
  let evidence: Evidence | null = null;

  if (serial) {
    if (serialMatches.length > 1) {
      return exception(EXCEPTION_TYPE.MULTIPLE_MATCHES, `${serialMatches.length} CCB meters have serial number ${record.serialNumber}: ${serialMatches.map(label).join(', ')}. Choose the right one.`, serialMatches.map((m): [CcbMeter] => [m]));
    }
    if (serialMatches.length === 1) {
      meter = serialMatches[0];
      evidence = EVIDENCE.SERIAL_NUMBER;
    }
  }

  if (!meter && matching.unitOnly && unit.state === 'resolved' && unit.activeMeter) {
    const m = unit.activeMeter;
    if (differentSerial(m)) {
      return exception(
        EXCEPTION_TYPE.CONFLICTING_ASSIGNMENT,
        `Unit ${unit.label} has ${label(m)} (serial ${m.serialNumber}) in CCB, but the provider reports serial ${record.serialNumber}, which is not in CCB's inventory. If the meter was replaced, record the replacement in Unit-Meter Assignment first.`,
        [[m, "the unit's current meter"]],
      );
    }
    meter = m;
    evidence = EVIDENCE.PROPERTY_UNIT;
  }

  if (!meter && matching.additionalIdentifier && record.additionalIdentifier) {
    if (additionalMatches.length > 1) {
      return exception(EXCEPTION_TYPE.MULTIPLE_MATCHES, `${additionalMatches.length} CCB meters have ${matching.additionalIdentifier} "${record.additionalIdentifier}": ${additionalMatches.map(label).join(', ')}.`, additionalMatches.map((m): [CcbMeter] => [m]));
    }
    if (additionalMatches.length === 1) {
      meter = additionalMatches[0];
      evidence = EVIDENCE.ADDITIONAL_IDENTIFIER;
    }
  }

  if (!meter || !evidence) {
    const unitNote = unit.state === 'unresolved' || unit.state === 'ambiguous' ? ` The property / unit reference could not be used either: ${unit.detail}` : '';
    if (serial) return exception(EXCEPTION_TYPE.NO_MATCH, `No CCB meter has serial number ${record.serialNumber}.${unitNote}`);
    if (matching.additionalIdentifier && record.additionalIdentifier) return exception(EXCEPTION_TYPE.NO_MATCH, `No CCB meter has ${matching.additionalIdentifier} "${record.additionalIdentifier}".${unitNote}`);
    if (unit.state === 'resolved') {
      return unit.activeMeter
        ? exception(EXCEPTION_TYPE.UNIT_INFORMATION, `The record has no serial number, and matching on the property / unit alone is switched off in this mapping (unit ${unit.label} has ${label(unit.activeMeter)}).`, [[unit.activeMeter, "the unit's current meter"]])
        : exception(EXCEPTION_TYPE.UNVERIFIED_INSTALLATION, `The provider places this meter in unit ${unit.label}, but CCB shows no active meter there. Install the meter in CCB (Unit-Meter Assignment) first, then re-run matching.`);
    }
    if (unit.state === 'unresolved' || unit.state === 'ambiguous') return exception(EXCEPTION_TYPE.UNIT_INFORMATION, unit.detail);
    return exception(EXCEPTION_TYPE.UNIT_INFORMATION, 'The record has no serial number, no property / unit reference and no additional identifier to match on.');
  }

  // ── 3. is the candidate fit to be mapped? ──────────────────────────────────────────────────────────────────────────────────
  if (meter.status !== 'active') return exception(EXCEPTION_TYPE.METER_NOT_ELIGIBLE, `${label(meter)} is ${meter.status} in CCB, so it cannot take a mapping.`, [[meter]]);

  const otherIdentifiers = meter.mappedExternalIds.filter((id) => id !== record.externalMeterId);
  if (otherIdentifiers.length > 0) {
    return exception(EXCEPTION_TYPE.DUPLICATE_EXTERNAL_ID, `${label(meter)} is already mapped from this source as ${otherIdentifiers.join(', ')}; this record would be a second identifier for the same meter.`, [[meter, `mapped as ${otherIdentifiers[0]}`]]);
  }

  // ── 4. the property / unit association, verified against CCB's own assignment ─────────────────────────────────────────────
  if (unit.state === 'absent') {
    return exception(EXCEPTION_TYPE.UNIT_INFORMATION, `The record has no property / unit reference, so where ${label(meter)} is installed cannot be verified. Confirm the mapping by hand.`, [[meter, `matched on ${evidence.replace('_', ' ')}`]]);
  }
  if (unit.state === 'unresolved' || unit.state === 'ambiguous') return exception(EXCEPTION_TYPE.UNIT_INFORMATION, unit.detail, [[meter, `matched on ${evidence.replace('_', ' ')}`]]);

  if (!meter.assignment) {
    return exception(
      EXCEPTION_TYPE.UNVERIFIED_INSTALLATION,
      `The provider places this meter in unit ${unit.label}, but CCB shows ${label(meter)} as not installed in any unit. Install it in CCB (Unit-Meter Assignment) first, then re-run matching.`,
      [[meter, `matched on ${evidence.replace('_', ' ')}`]],
    );
  }
  if (meter.assignment.unitId !== unit.unitId) {
    return exception(
      EXCEPTION_TYPE.CONFLICTING_ASSIGNMENT,
      `CCB has ${label(meter)} in unit ${meter.assignment.unitNumber ?? '?'} (${meter.assignment.propertyName ?? '?'}); the provider places it in unit ${unit.label}.`,
      [[meter, `matched on ${evidence.replace('_', ' ')}`]],
    );
  }
  if (unit.activeMeter && unit.activeMeter.id !== meter.id) {
    return exception(EXCEPTION_TYPE.CONFLICTING_ASSIGNMENT, `Unit ${unit.label} currently has ${label(unit.activeMeter)} in CCB, not ${label(meter)}.`, [[meter], [unit.activeMeter, "the unit's current meter"]]);
  }

  return { outcome: 'auto_map', meter, evidence, validFrom: meter.assignment.effectiveFrom };
}
