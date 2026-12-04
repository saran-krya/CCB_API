import { createHash } from 'crypto';
import {
  ASSET_REGISTER_COLUMN,
  FINDING_CODE,
  FindingCode,
  MAPPING_OUTCOME,
  MAPPING_RELATIONSHIP,
  MappingOutcome,
  MappingRelationship,
  MAX_IDENTIFIER_LENGTH,
  REFERENCE_FIELDS,
  ReferenceField,
} from './meter-asset-mapping.constants';

/**
 * The matching engine of the meter asset mapping — PURE: no database, no file format, no framework. A parser (CSV / Excel / posted records) turns a provider's file into `MappingRow`s;
 * the resolver looks the references up and hands the engine the FACTS about what it found; this file decides. The same engine therefore serves a file today and an API tomorrow.
 *
 * Rules (docs/METER_ASSET_MAPPING.md):
 *   - a reference is matched only through the entity's own code (Master Meter / Property / Sub Meter / Unit Code — never a serial number, unit number, floor, address, make/model, CCB id, business code or the
 *     provider's own record id), and never guessed;
 *   - one row is one COMPLETE mapping — a master meter, its property, a sub meter and its unit: a row with a value missing is rejected (`rowProblems`), never completed from the rest of the file;
 *   - a row is a mapping only when EVERY reference it gives resolves to exactly one record, the records fit together (same property all the way down) and nothing contradicts them;
 *   - a mapping WRITES two things, both CCB's own decisions that no provider sync ever makes: the sub meter → unit assignment, and the placement of a master meter at a property — only for a master
 *     meter that has not been placed yet (a meter provider knows nothing about CCB's estate, so a synced master meter starts unplaced). A master meter that stands at a property is confirmed or contradicted
 *     by the row, never moved. Sub meter → master meter is the meter provider's own relationship, which the row only has to agree with. A contradiction is an exception, never an overwrite.
 */

/** One row of a provider's mapping file, after the field mapping: the provider's references as text, blank = not given. */
export interface MappingRow {
  /** Where it came from, for traceability ("row 12"). */
  rowRef: string;
  masterMeterReference: string | null;
  propertyReference: string | null;
  subMeterReference: string | null;
  unitReference: string | null;
  mappingReference: string | null;
}

// ── references ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Trimmed text; a blank value (or a non-text value) is `null`. */
export function normalizeReference(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const text = (typeof raw === 'string' ? raw : typeof raw === 'number' || typeof raw === 'boolean' ? String(raw) : '').trim();
  return text === '' ? null : text;
}

/** The form two references are compared in: the database compares case-insensitively, so the engine does too. Never used to MATCH a record — only to group and key rows. */
export function foldReference(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** Why a reference cannot be an identifier, or null. */
export function referenceProblem(value: string | null): string | null {
  if (value === null) return null;
  if (value.length > MAX_IDENTIFIER_LENGTH) return `is longer than ${MAX_IDENTIFIER_LENGTH} characters`;
  if (CONTROL_CHARACTERS.test(value)) return 'contains a control character';
  return null;
}

/** What a value is called in a message: its column of the asset register template (the provider's mapping id, which is no column of it, by its own name). */
const FIELD_LABEL: Readonly<Record<ReferenceField | 'mappingReference', string>> = { ...ASSET_REGISTER_COLUMN, mappingReference: 'Mapping reference' };

/** "A", "A and B", "A, B and C". */
const listOf = (names: readonly string[]): string => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const part = (value: string | null): string => (value === null ? '' : foldReference(value));

/**
 * The identity of a mapping row at its provider: the provider's own mapping id when it sends one, else the four references together. The same row in a later file has the same key — that is what
 * makes importing a file twice a no-op — and a provider that changes a row's content under the same mapping id changes the row, not its identity.
 */
export function recordKeyOf(row: MappingRow): string {
  if (row.mappingReference !== null) return sha256(JSON.stringify(['m', part(row.mappingReference)]));
  return sha256(JSON.stringify(['c', part(row.masterMeterReference), part(row.propertyReference), part(row.subMeterReference), part(row.unitReference)]));
}

/** What the row SAYS: changes when any of its five values changes (case aside). */
export function contentHashOf(row: MappingRow): string {
  return sha256(
    JSON.stringify([part(row.masterMeterReference), part(row.propertyReference), part(row.subMeterReference), part(row.unitReference), part(row.mappingReference)]),
  );
}

// ── what the row defines ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface RowShape {
  /** master meter + property: CCB confirms the master meter is installed at that property. */
  masterProperty: boolean;
  /** sub meter + unit: the one mapping this workflow writes. */
  subUnit: boolean;
  /** sub meter + master meter: the provider's relationship, which the row must agree with. */
  subMaster: boolean;
}

export function shapeOf(row: MappingRow): RowShape {
  return {
    masterProperty: row.masterMeterReference !== null && row.propertyReference !== null,
    subUnit: row.subMeterReference !== null && row.unitReference !== null,
    subMaster: row.subMeterReference !== null && row.masterMeterReference !== null,
  };
}

export interface Finding {
  relationship: MappingRelationship;
  code: FindingCode;
  message: string;
}

const finding = (relationship: MappingRelationship, code: FindingCode, message: string): Finding => ({ relationship, code, message });

/**
 * A row that cannot be a mapping whatever CCB holds: a malformed value, or a missing one. One row is one COMPLETE mapping — a master meter, its property, a sub meter and its unit — so all four values are
 * mandatory; one finding names every column that is empty (the rows of a file are never completed from each other: a master meter and its property repeat on every row of its sub meters, on purpose).
 */
export function rowProblems(row: MappingRow): Finding[] {
  const problems: Finding[] = [];
  for (const field of [...REFERENCE_FIELDS, 'mappingReference'] as const) {
    const why = referenceProblem(row[field]);
    if (why) problems.push(finding(MAPPING_RELATIONSHIP.ROW, FINDING_CODE.INVALID_IDENTIFIER, `${FIELD_LABEL[field]} ${why}.`));
  }
  const missing = REFERENCE_FIELDS.filter((field) => row[field] === null).map((field) => ASSET_REGISTER_COLUMN[field]);
  if (missing.length > 0) {
    const all = REFERENCE_FIELDS.map((field) => ASSET_REGISTER_COLUMN[field]).join(', ');
    problems.push(finding(MAPPING_RELATIONSHIP.ROW, FINDING_CODE.INCOMPLETE_ROW, `${listOf(missing)} ${missing.length === 1 ? 'is' : 'are'} missing. Every row needs all four: ${all}.`));
  }
  return problems;
}

// ── the facts the resolver hands the engine ─────────────────────────────────────────────────────────────────────────────────────────

/** What looking a reference up found. `absent`: the row gives no such reference. */
export type Lookup<T> =
  | { state: 'absent' }
  | { state: 'unmatched' }
  | { state: 'ambiguous'; ids: number[] }
  | { state: 'found'; entity: T; via: 'code' | 'manual' };

export interface MasterMeterFacts {
  id: number;
  label: string;
  /** The property the master meter stands at; null while it has not been placed. */
  propertyId: number | null;
  propertyName: string | null;
  active: boolean;
}
export interface PropertyFacts {
  id: number;
  label: string;
  /** The master meter that stands at the property now, if any (a property has one). */
  masterMeter: { id: number; label: string } | null;
}
export interface SubMeterFacts {
  id: number;
  label: string;
  masterMeterId: number;
  masterMeterLabel: string;
  /** False when the sub meter's own master meter is inactive: no new assignment can start under it. */
  masterMeterActive: boolean;
  /** The property the sub meter is in (its master meter's); null while the master meter has not been placed. */
  propertyId: number | null;
  active: boolean;
  /** The assignment that is open right now (the unit it measures), if any. */
  openAssignment: { id: number; unitId: number; unitLabel: string } | null;
}
export interface UnitFacts {
  id: number;
  label: string;
  propertyId: number;
  propertyName: string;
  /** The assignment that is open on the unit right now (the meter that measures it), if any. */
  openAssignment: { id: number; subMeterId: number; subMeterLabel: string } | null;
}

export interface RowFacts {
  masterMeter: Lookup<MasterMeterFacts>;
  property: Lookup<PropertyFacts>;
  subMeter: Lookup<SubMeterFacts>;
  unit: Lookup<UnitFacts>;
}

export const absent = (): { state: 'absent' } => ({ state: 'absent' });

/** A placement a mapping of the same run is about to make: the master meter will stand at this property. */
export interface PlannedPlacement {
  propertyId: number;
  propertyName: string;
}

/**
 * The facts of a row as they WILL be once the placements planned by the other rows of the same file are made: a master meter that is to be placed stands at its property, and so do its sub meters. It lets a
 * file list a master meter's property in one row and its sub meters' units in others, in any order — a row that was blocked only because its master meter was unplaced is judged again with this overlay. Pure.
 */
export function withPlacements(facts: RowFacts, placed: ReadonlyMap<number, PlannedPlacement>): RowFacts {
  const next: RowFacts = { ...facts };
  const master = facts.masterMeter;
  if (master.state === 'found' && master.entity.propertyId === null) {
    const planned = placed.get(master.entity.id);
    if (planned) next.masterMeter = { ...master, entity: { ...master.entity, propertyId: planned.propertyId, propertyName: planned.propertyName } };
  }
  const sub = facts.subMeter;
  if (sub.state === 'found' && sub.entity.propertyId === null) {
    const planned = placed.get(sub.entity.masterMeterId);
    if (planned) next.subMeter = { ...sub, entity: { ...sub.entity, propertyId: planned.propertyId } };
  }
  return next;
}

export interface Evaluation {
  outcome: MappingOutcome;
  findings: Finding[];
  /** The CCB records the references resolved to — filled as far as resolution got, even when the row is an exception. */
  resolved: { masterMeterId: number | null; propertyId: number | null; subMeterId: number | null; unitId: number | null };
  /** What is written when the mapping is made: the master meter's placement, the sub meter's assignment, both, or nothing. */
  place: { masterMeterId: number; propertyId: number } | null;
  assign: { subMeterId: number; unitId: number } | null;
  /** The relationships the row defines that CCB holds right now. */
  verified: { masterProperty: boolean; subUnit: boolean; subMaster: boolean };
  /** The open assignment that already maps the sub meter to the unit (ALREADY_MAPPED). */
  assignmentId: number | null;
}

const foundEntity = <T>(lookup: Lookup<T>): T | null => (lookup.state === 'found' ? lookup.entity : null);

function resolvedOf(facts: RowFacts): Evaluation['resolved'] {
  return {
    masterMeterId: foundEntity(facts.masterMeter)?.id ?? null,
    propertyId: foundEntity(facts.property)?.id ?? null,
    subMeterId: foundEntity(facts.subMeter)?.id ?? null,
    unitId: foundEntity(facts.unit)?.id ?? null,
  };
}

const NOT_VERIFIED = { masterProperty: false, subUnit: false, subMaster: false } as const;

interface ReferenceSpec {
  lookup: Lookup<unknown>;
  reference: string | null;
  /** The column the reference came from, as the template names it. */
  column: string;
  relationship: MappingRelationship;
  notFound: FindingCode;
  ambiguous: FindingCode;
  /** What the code names ("master meter", "property" …). */
  noun: string;
  source: string;
}

/** The checks, in order: references that do not resolve first (they make every later check meaningless), then the hierarchy, then conflicts with what CCB holds or with the rest of the file. */
export function evaluateRow(row: MappingRow, facts: RowFacts, fileConflicts: readonly string[] = []): Evaluation {
  const resolved = resolvedOf(facts);
  const base = { resolved, place: null, assign: null, verified: { ...NOT_VERIFIED }, assignmentId: null };
  const shape = shapeOf(row);

  const malformed = rowProblems(row);
  if (malformed.length > 0) return { outcome: MAPPING_OUTCOME.INVALID, findings: malformed, ...base };

  // 1. references: exactly one record each
  const masterRelationship = shape.masterProperty ? MAPPING_RELATIONSHIP.MASTER_PROPERTY : MAPPING_RELATIONSHIP.SUB_MASTER;
  const specs: ReferenceSpec[] = [
    { lookup: facts.masterMeter, reference: row.masterMeterReference, column: ASSET_REGISTER_COLUMN.masterMeterReference, relationship: masterRelationship, notFound: FINDING_CODE.MASTER_METER_NOT_FOUND, ambiguous: FINDING_CODE.MASTER_METER_AMBIGUOUS, noun: 'master meter', source: 'the meter provider' },
    { lookup: facts.property, reference: row.propertyReference, column: ASSET_REGISTER_COLUMN.propertyReference, relationship: MAPPING_RELATIONSHIP.MASTER_PROPERTY, notFound: FINDING_CODE.PROPERTY_NOT_FOUND, ambiguous: FINDING_CODE.PROPERTY_AMBIGUOUS, noun: 'property', source: 'the master-data provider' },
    { lookup: facts.subMeter, reference: row.subMeterReference, column: ASSET_REGISTER_COLUMN.subMeterReference, relationship: shape.subUnit ? MAPPING_RELATIONSHIP.SUB_UNIT : MAPPING_RELATIONSHIP.SUB_MASTER, notFound: FINDING_CODE.SUB_METER_NOT_FOUND, ambiguous: FINDING_CODE.SUB_METER_AMBIGUOUS, noun: 'sub meter', source: 'the meter provider' },
    { lookup: facts.unit, reference: row.unitReference, column: ASSET_REGISTER_COLUMN.unitReference, relationship: MAPPING_RELATIONSHIP.SUB_UNIT, notFound: FINDING_CODE.UNIT_NOT_FOUND, ambiguous: FINDING_CODE.UNIT_AMBIGUOUS, noun: 'unit', source: 'the master-data provider' },
  ];
  const ambiguous = specs
    .filter((spec) => spec.lookup.state === 'ambiguous')
    .map((spec) => finding(spec.relationship, spec.ambiguous, `${spec.column} "${spec.reference}" matches more than one ${spec.noun} of ${spec.source} (${(spec.lookup as { ids: number[] }).ids.length} records): CCB does not choose.`));
  if (ambiguous.length > 0) return { outcome: MAPPING_OUTCOME.AMBIGUOUS, findings: ambiguous, ...base };
  const unmatched = specs
    .filter((spec) => spec.lookup.state === 'unmatched')
    .map((spec) => finding(spec.relationship, spec.notFound, `${spec.column} "${spec.reference}" matches no ${spec.noun} synchronized from ${spec.source}.`));
  if (unmatched.length > 0) return { outcome: MAPPING_OUTCOME.UNMATCHED, findings: unmatched, ...base };

  const master = foundEntity(facts.masterMeter);
  const property = foundEntity(facts.property);
  const sub = foundEntity(facts.subMeter);
  const unit = foundEntity(facts.unit);

  // 2. hierarchy: the records must belong together
  const invalid: Finding[] = [];
  // this row puts a master meter that has not been placed yet at the property it names
  const placing = shape.masterProperty && master && property && master.propertyId === null ? { masterMeterId: master.id, propertyId: property.id } : null;
  let notPlaced = false;
  const reportNotPlaced = (relationship: MappingRelationship, message: string): void => {
    if (notPlaced) return;
    notPlaced = true;
    invalid.push(finding(relationship, FINDING_CODE.MASTER_METER_NOT_PLACED, message));
  };
  if (shape.subMaster && sub && master && sub.masterMeterId !== master.id) {
    invalid.push(
      finding(MAPPING_RELATIONSHIP.SUB_MASTER, FINDING_CODE.SUB_MASTER_MISMATCH, `Sub meter ${sub.label} belongs to master meter ${sub.masterMeterLabel} in CCB (the meter provider's own relationship), not ${master.label}.`),
    );
  }
  if (shape.masterProperty && master && property && master.propertyId !== null && master.propertyId !== property.id) {
    invalid.push(
      finding(
        MAPPING_RELATIONSHIP.MASTER_PROPERTY,
        FINDING_CODE.MASTER_PROPERTY_CONFLICT,
        `Master meter ${master.label} is installed at property ${master.propertyName ?? ''} in CCB, not ${property.label}. An import never moves a master meter.`,
      ),
    );
  }
  if (unit && property && unit.propertyId !== property.id) {
    invalid.push(finding(MAPPING_RELATIONSHIP.SUB_UNIT, FINDING_CODE.UNIT_PROPERTY_MISMATCH, `Unit ${unit.label} belongs to property ${unit.propertyName}, not ${property.label}.`));
  }
  if (unit && master && !property) {
    if (master.propertyId === null) {
      reportNotPlaced(MAPPING_RELATIONSHIP.SUB_UNIT, `Master meter ${master.label} has not been placed at a property yet, so unit ${unit.label} cannot be checked against it. Give the master meter's property in the file, or map the master meter to its property first.`);
    } else if (unit.propertyId !== master.propertyId) {
      invalid.push(
        finding(MAPPING_RELATIONSHIP.SUB_UNIT, FINDING_CODE.UNIT_MASTER_PROPERTY_MISMATCH, `Unit ${unit.label} belongs to property ${unit.propertyName}, but master meter ${master.label} is installed at ${master.propertyName ?? ''}.`),
      );
    }
  }
  if (shape.subUnit && sub && unit) {
    // the property the sub meter is in: its master meter's — or, while that master meter is unplaced, the one THIS row places it at
    const subProperty = sub.propertyId ?? (placing && sub.masterMeterId === placing.masterMeterId ? placing.propertyId : null);
    if (subProperty === null) {
      reportNotPlaced(
        MAPPING_RELATIONSHIP.SUB_UNIT,
        `Sub meter ${sub.label} cannot be mapped to unit ${unit.label}: its master meter ${sub.masterMeterLabel} has not been placed at a property yet. Give the master meter and its property in the same row, or map the master meter to its property first.`,
      );
    } else if (unit.propertyId !== subProperty) {
      invalid.push(
        finding(MAPPING_RELATIONSHIP.SUB_UNIT, FINDING_CODE.UNIT_SUB_PROPERTY_MISMATCH, `Sub meter ${sub.label} belongs to another property than unit ${unit.label} (${unit.propertyName}); a meter can only measure a unit of its own property.`),
      );
    }
  }
  if (shape.subUnit && sub && !sub.active) {
    invalid.push(finding(MAPPING_RELATIONSHIP.SUB_UNIT, FINDING_CODE.SUB_METER_INACTIVE, `Sub meter ${sub.label} is inactive and cannot be mapped to a unit.`));
  }
  // the sub meter's own master meter must be active for a new assignment — the rule MeterAssignmentService enforces, which re-checks it at write time under a lock
  if (shape.subUnit && sub && !sub.masterMeterActive) {
    invalid.push(
      finding(MAPPING_RELATIONSHIP.SUB_UNIT, FINDING_CODE.MASTER_METER_INACTIVE, `Master meter ${sub.masterMeterLabel} is inactive; its sub meters cannot be mapped to a unit.`),
    );
  }
  if (invalid.length > 0) return { outcome: MAPPING_OUTCOME.INVALID, findings: invalid, ...base };

  // 3. conflicts: with the rest of the file, and with what CCB already holds
  const conflicts: Finding[] = fileConflicts.map((message) => finding(MAPPING_RELATIONSHIP.ROW, FINDING_CODE.CONFLICTING_ROWS, message));
  let holds = false;
  let assignmentId: number | null = null;
  if (placing && property && property.masterMeter && property.masterMeter.id !== placing.masterMeterId) {
    conflicts.push(
      finding(
        MAPPING_RELATIONSHIP.MASTER_PROPERTY,
        FINDING_CODE.PROPERTY_HAS_OTHER_MASTER_METER,
        `Property ${property.label} already has master meter ${property.masterMeter.label}; a property has one master meter. An import never moves a master meter: if ${master?.label ?? 'this meter'} replaces it, record that in Meter Lifecycle.`,
      ),
    );
  }
  if (shape.subUnit && sub && unit) {
    if (sub.openAssignment && sub.openAssignment.unitId !== unit.id) {
      conflicts.push(
        finding(
          MAPPING_RELATIONSHIP.SUB_UNIT,
          FINDING_CODE.SUB_METER_MAPPED_ELSEWHERE,
          `Sub meter ${sub.label} is already mapped to unit ${sub.openAssignment.unitLabel}. A mapping is never moved by an import: take the meter off that unit, or record a replacement, in Meter Lifecycle.`,
        ),
      );
    }
    if (unit.openAssignment && unit.openAssignment.subMeterId !== sub.id) {
      conflicts.push(
        finding(
          MAPPING_RELATIONSHIP.SUB_UNIT,
          FINDING_CODE.UNIT_HAS_OTHER_METER,
          `Unit ${unit.label} is already measured by sub meter ${unit.openAssignment.subMeterLabel}. If ${sub.label} replaces it, record the replacement in Meter Lifecycle.`,
        ),
      );
    }
    if (sub.openAssignment?.unitId === unit.id) {
      holds = true;
      assignmentId = sub.openAssignment.id;
    }
  }
  if (conflicts.length > 0) return { outcome: MAPPING_OUTCOME.DUPLICATE, findings: conflicts, ...base };

  // 4. consistent: what is left to write?
  const place = placing;
  const assign = shape.subUnit && sub && unit && !holds ? { subMeterId: sub.id, unitId: unit.id } : null;
  return {
    outcome: assign || place ? MAPPING_OUTCOME.MATCHED : MAPPING_OUTCOME.ALREADY_MAPPED,
    findings: [],
    resolved,
    place,
    assign,
    // what CCB holds RIGHT NOW: a relationship this row is about to write is verified by the write, not by the evaluation
    verified: { masterProperty: shape.masterProperty && !place, subUnit: holds, subMaster: shape.subMaster },
    assignmentId,
  };
}

// ── the rest of the file ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** One mapping of the file: the first row that carries it, and the later rows that repeat it. */
export interface FileEntry {
  key: string;
  hash: string;
  row: MappingRow;
  /** Later rows with the same key and the same content: they ARE this mapping again, and are reported as repeats, not as records of their own. */
  repeats: MappingRow[];
  /** What contradicts this entry elsewhere in the file (a later row with the same mapping id but other content, a meter or unit named with two partners). */
  conflicts: string[];
}

const labelOfRow = (row: MappingRow): string => row.rowRef;

/**
 * Groups the rows by identity and drops exact repeats (counted, never silent). Two rows with the same provider mapping id and other content contradict each other: the entry says so.
 */
export function groupRows(rows: readonly MappingRow[]): FileEntry[] {
  const entries = new Map<string, FileEntry>();
  for (const row of rows) {
    const key = recordKeyOf(row);
    const hash = contentHashOf(row);
    const existing = entries.get(key);
    if (!existing) {
      entries.set(key, { key, hash, row, repeats: [], conflicts: [] });
    } else if (existing.hash === hash) {
      existing.repeats.push(row);
    } else {
      existing.conflicts.push(`The mapping reference "${row.mappingReference ?? ''}" is given again with other content in ${labelOfRow(row)} (first in ${labelOfRow(existing.row)}).`);
    }
  }
  return [...entries.values()];
}

/** What a reference of an entry IS, for comparing it with the others: one string per record. */
export type IdentityOf = (entry: FileEntry, field: ReferenceField) => string | null;

/** Without resolution the only identity a reference has is its text (compared the way the database compares it). */
export const textIdentity: IdentityOf = (entry, field) => {
  const text = entry.row[field];
  return text === null ? null : `t:${field}:${foldReference(text)}`;
};

/**
 * Finds the contradictions between the mappings of a file: one sub meter given two units (or one unit two sub meters), one master meter given two properties (or one property two master meters), one
 * sub meter given two master meters. Every entry of a contradiction gets the finding — none of them is made automatically.
 *
 * "The same" means the same RECORD: a provider that names a property by its code in one row and by its second identifier in another has named ONE property, so identityOf is given the resolved record
 * wherever the reference resolved (the service passes it) and falls back to the text where it did not.
 */
export function flagConflicts(entries: readonly FileEntry[], identityOf: IdentityOf = textIdentity): void {
  const partners = (fromField: ReferenceField, toField: ReferenceField) => {
    const map = new Map<string, { label: string; targets: Map<string, FileEntry[]> }>();
    for (const entry of entries) {
      const from = identityOf(entry, fromField);
      const to = identityOf(entry, toField);
      if (from === null || to === null) continue;
      const bucket = map.get(from) ?? { label: entry.row[fromField] as string, targets: new Map<string, FileEntry[]>() };
      const group = bucket.targets.get(to) ?? [];
      group.push(entry);
      bucket.targets.set(to, group);
      map.set(from, bucket);
    }
    return map;
  };
  const flag = (map: ReturnType<typeof partners>, describe: (from: string, rows: string[]) => string) => {
    for (const { label, targets } of map.values()) {
      if (targets.size < 2) continue;
      const message = describe(label, [...targets.values()].map((group) => group[0].row.rowRef));
      for (const entry of [...targets.values()].flat()) entry.conflicts.push(message);
    }
  };
  flag(partners('subMeterReference', 'unitReference'), (from, rows) => `A sub meter ("${from}") is given more than one unit in this file (${rows.join(', ')}).`);
  flag(partners('unitReference', 'subMeterReference'), (from, rows) => `A unit ("${from}") is given more than one sub meter in this file (${rows.join(', ')}).`);
  flag(partners('masterMeterReference', 'propertyReference'), (from, rows) => `A master meter ("${from}") is given more than one property in this file (${rows.join(', ')}).`);
  flag(partners('propertyReference', 'masterMeterReference'), (from, rows) => `A property ("${from}") is given more than one master meter in this file (${rows.join(', ')}).`);
  flag(partners('subMeterReference', 'masterMeterReference'), (from, rows) => `A sub meter ("${from}") is given more than one master meter in this file (${rows.join(', ')}).`);
  for (const entry of entries) entry.conflicts = [...new Set(entry.conflicts)];
}

/** Both steps with the references compared as text — what a caller that has resolved nothing gets. */
export function analyzeFile(rows: readonly MappingRow[], identityOf: IdentityOf = textIdentity): FileEntry[] {
  const list = groupRows(rows);
  flagConflicts(list, identityOf);
  return list;
}

/** The finding that a row repeats another one — shown in the preview; a repeat is not a record. */
export function repeatMessage(entry: FileEntry): string {
  return `Same mapping as ${entry.row.rowRef}.`;
}
