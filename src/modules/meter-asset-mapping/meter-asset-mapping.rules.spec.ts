import { FINDING_CODE, MAPPING_OUTCOME } from './meter-asset-mapping.constants';
import {
  analyzeFile,
  contentHashOf,
  evaluateRow,
  Lookup,
  MappingRow,
  MasterMeterFacts,
  PropertyFacts,
  recordKeyOf,
  RowFacts,
  SubMeterFacts,
  UnitFacts,
  withPlacements,
} from './meter-asset-mapping.rules';

const row = (over: Partial<MappingRow> = {}): MappingRow => ({
  rowRef: 'row 2',
  masterMeterReference: 'MM-1',
  propertyReference: 'RIV-T01',
  subMeterReference: 'SM-1',
  unitReference: 'U-101',
  mappingReference: null,
  ...over,
});

const found = <T>(entity: T, via: 'code' | 'manual' = 'code'): Lookup<T> => ({ state: 'found', entity, via });
const master = (over: Partial<MasterMeterFacts> = {}): MasterMeterFacts => ({ id: 118, label: 'MM-118', propertyId: 105, propertyName: 'Riviera Tower', active: true, ...over });
const property = (over: Partial<PropertyFacts> = {}): PropertyFacts => ({ id: 105, label: 'Riviera Tower', masterMeter: null, ...over });
const sub = (over: Partial<SubMeterFacts> = {}): SubMeterFacts => ({
  id: 2700,
  label: 'SM-2700',
  masterMeterId: 118,
  masterMeterLabel: 'MM-118',
  masterMeterActive: true,
  propertyId: 105,
  active: true,
  openAssignment: null,
  ...over,
});
const unit = (over: Partial<UnitFacts> = {}): UnitFacts => ({ id: 3110, label: '101', propertyId: 105, propertyName: 'Riviera Tower', openAssignment: null, ...over });
const facts = (over: Partial<RowFacts> = {}): RowFacts => ({
  masterMeter: found(master()),
  property: found(property()),
  subMeter: found(sub()),
  unit: found(unit()),
  ...over,
});
const codes = (e: { findings: { code: string }[] }) => e.findings.map((f) => f.code);

describe('meter asset mapping rules — the matching engine', () => {
  describe('a row that maps', () => {
    it('1. a full row (master meter, property, sub meter, unit) resolves uniquely and plans the ONE write: the sub meter → unit assignment', () => {
      const e = evaluateRow(row(), facts());
      expect(e.outcome).toBe(MAPPING_OUTCOME.MATCHED);
      expect(e.findings).toEqual([]);
      expect(e.assign).toEqual({ subMeterId: 2700, unitId: 3110 });
      expect(e.place).toBeNull(); // the master meter already stands at the row's property
      expect(e.resolved).toEqual({ masterMeterId: 118, propertyId: 105, subMeterId: 2700, unitId: 3110 });
      // master → property and sub → master are confirmed by the row, never written
      expect(e.verified).toEqual({ masterProperty: true, subUnit: false, subMaster: true });
    });

    it('2. one row is one COMPLETE mapping: a row missing any of the four values is rejected before anything is looked up, whatever else it holds', () => {
      for (const missing of ['masterMeterReference', 'propertyReference', 'subMeterReference', 'unitReference'] as const) {
        const e = evaluateRow(row({ [missing]: null }), facts());
        expect(e.outcome).toBe(MAPPING_OUTCOME.INVALID);
        expect(codes(e)).toEqual([FINDING_CODE.INCOMPLETE_ROW]);
        expect(e.assign).toBeNull();
        expect(e.place).toBeNull();
      }
    });

    it('3. the rejection is one finding that names every empty column in the words of the template', () => {
      const one = evaluateRow(row({ subMeterReference: null }), facts());
      expect(one.findings).toHaveLength(1);
      expect(one.findings[0].message).toBe('Sub Meter Code is missing. Every row needs all four: Master Meter Code, Property Code, Sub Meter Code, Unit Code.');
      expect(evaluateRow(row({ propertyReference: null, unitReference: null }), facts()).findings[0].message).toContain('Property Code and Unit Code are missing.');
      expect(evaluateRow(row({ masterMeterReference: null, propertyReference: null, unitReference: null }), facts()).findings[0].message).toContain('Master Meter Code, Property Code and Unit Code are missing.');
      // only the provider's own mapping id is given: still incomplete, all four columns are named
      const onlyId = evaluateRow(row({ masterMeterReference: null, propertyReference: null, subMeterReference: null, unitReference: null, mappingReference: 'MAP-1' }), facts());
      expect(onlyId.findings[0].message).toContain('Master Meter Code, Property Code, Sub Meter Code and Unit Code are missing.');
    });

    it('4. the sub meter → master meter relationship is the PROVIDER\'s: the row must agree with it, and a row that names another master meter is rejected, never rewritten', () => {
      expect(evaluateRow(row(), facts()).verified.subMaster).toBe(true);

      const disagrees = evaluateRow(row(), facts({ subMeter: found(sub({ masterMeterId: 119, masterMeterLabel: 'MM-119' })) }));
      expect(disagrees.outcome).toBe(MAPPING_OUTCOME.INVALID);
      expect(codes(disagrees)).toEqual([FINDING_CODE.SUB_MASTER_MISMATCH]);
      expect(disagrees.findings[0].message).toContain("belongs to master meter MM-119 in CCB (the meter provider's own relationship), not MM-118");
      expect(disagrees.assign).toBeNull();
      expect(disagrees.place).toBeNull();
    });

    it('is ALREADY_MAPPED, and writes nothing, when the sub meter already measures that unit — the master meter → property link is confirmed, not written', () => {
      const e = evaluateRow(row(), facts({ subMeter: found(sub({ openAssignment: { id: 9, unitId: 3110, unitLabel: '101' } })), unit: found(unit({ openAssignment: { id: 9, subMeterId: 2700, subMeterLabel: 'SM-2700' } })) }));
      expect(e.outcome).toBe(MAPPING_OUTCOME.ALREADY_MAPPED);
      expect(e.assign).toBeNull();
      expect(e.place).toBeNull();
      expect(e.assignmentId).toBe(9);
      expect(e.verified).toEqual({ masterProperty: true, subUnit: true, subMaster: true });
    });

    it('a reference that a person resolved by hand counts like a found one', () => {
      expect(evaluateRow(row(), facts({ property: found(property(), 'manual') })).outcome).toBe(MAPPING_OUTCOME.MATCHED);
    });
  });

  describe('a reference that does not resolve', () => {
    it('5–7. names every missing record (property, unit, master meter, sub meter) — UNMATCHED, nothing planned', () => {
      const e = evaluateRow(row(), facts({ property: { state: 'unmatched' }, unit: { state: 'unmatched' }, masterMeter: { state: 'unmatched' }, subMeter: { state: 'unmatched' } }));
      expect(e.outcome).toBe(MAPPING_OUTCOME.UNMATCHED);
      expect(codes(e).sort()).toEqual([FINDING_CODE.MASTER_METER_NOT_FOUND, FINDING_CODE.PROPERTY_NOT_FOUND, FINDING_CODE.SUB_METER_NOT_FOUND, FINDING_CODE.UNIT_NOT_FOUND].sort());
      expect(e.assign).toBeNull();
      expect(e.findings.find((f) => f.code === FINDING_CODE.PROPERTY_NOT_FOUND)?.message).toBe('Property Code "RIV-T01" matches no property synchronized from the master-data provider.');
      expect(e.findings.find((f) => f.code === FINDING_CODE.SUB_METER_NOT_FOUND)?.message).toBe('Sub Meter Code "SM-1" matches no sub meter synchronized from the meter provider.');
    });

    it('5. a missing property alone', () => {
      const e = evaluateRow(row(), facts({ property: { state: 'unmatched' } }));
      expect(codes(e)).toEqual([FINDING_CODE.PROPERTY_NOT_FOUND]);
    });

    it('6. a missing unit alone — the records that did resolve are still reported', () => {
      const e = evaluateRow(row(), facts({ unit: { state: 'unmatched' } }));
      expect(codes(e)).toEqual([FINDING_CODE.UNIT_NOT_FOUND]);
      expect(e.resolved).toEqual({ masterMeterId: 118, propertyId: 105, subMeterId: 2700, unitId: null });
    });

    it('7. a missing master meter alone', () => {
      const e = evaluateRow(row(), facts({ masterMeter: { state: 'unmatched' } }));
      expect(codes(e)).toEqual([FINDING_CODE.MASTER_METER_NOT_FOUND]);
    });

    it('9. a reference that matches several records is AMBIGUOUS — CCB never chooses, and ambiguity outranks a missing record', () => {
      const e = evaluateRow(row(), facts({ unit: { state: 'ambiguous', ids: [1, 2] }, property: { state: 'unmatched' } }));
      expect(e.outcome).toBe(MAPPING_OUTCOME.AMBIGUOUS);
      expect(codes(e)).toEqual([FINDING_CODE.UNIT_AMBIGUOUS]);
      expect(e.assign).toBeNull();
    });
  });

  describe('records that do not fit together — INVALID', () => {
    it('a master meter installed at another property than the row says is never moved', () => {
      const e = evaluateRow(row(), facts({ masterMeter: found(master({ propertyId: 106, propertyName: 'Azure Plaza' })) }));
      expect(e.outcome).toBe(MAPPING_OUTCOME.INVALID);
      expect(codes(e)).toContain(FINDING_CODE.MASTER_PROPERTY_CONFLICT);
      expect(e.assign).toBeNull();
    });

    it('a unit of another property than the row\'s property', () => {
      const e = evaluateRow(row(), facts({ unit: found(unit({ propertyId: 106, propertyName: 'Azure Plaza' })) }));
      expect(e.outcome).toBe(MAPPING_OUTCOME.INVALID);
      expect(codes(e)).toContain(FINDING_CODE.UNIT_PROPERTY_MISMATCH);
    });

    it('a sub meter of another property than the unit', () => {
      const e = evaluateRow(row(), facts({ subMeter: found(sub({ propertyId: 106 })) }));
      expect(codes(e)).toEqual([FINDING_CODE.UNIT_SUB_PROPERTY_MISMATCH]);
    });

    it('an inactive sub meter, and a sub meter under an inactive master meter, cannot be mapped', () => {
      expect(codes(evaluateRow(row(), facts({ subMeter: found(sub({ active: false })) })))).toEqual([FINDING_CODE.SUB_METER_INACTIVE]);
      expect(codes(evaluateRow(row(), facts({ subMeter: found(sub({ masterMeterActive: false })) })))).toEqual([FINDING_CODE.MASTER_METER_INACTIVE]);
    });

    it('a malformed identifier is INVALID before anything is looked up, and says which column', () => {
      expect(codes(evaluateRow(row({ unitReference: 'U-\u0007' }), facts()))).toEqual([FINDING_CODE.INVALID_IDENTIFIER]);
      const long = evaluateRow(row({ unitReference: 'U'.repeat(151) }), facts());
      expect(codes(long)).toEqual([FINDING_CODE.INVALID_IDENTIFIER]);
      expect(long.findings[0].message).toBe('Unit Code is longer than 150 characters.');
    });
  });

  describe('conflicts — DUPLICATE', () => {
    it('10. a sub meter already mapped to ANOTHER unit is never moved by an import', () => {
      const e = evaluateRow(row(), facts({ subMeter: found(sub({ openAssignment: { id: 4, unitId: 3999, unitLabel: '999' } })) }));
      expect(e.outcome).toBe(MAPPING_OUTCOME.DUPLICATE);
      expect(codes(e)).toEqual([FINDING_CODE.SUB_METER_MAPPED_ELSEWHERE]);
      expect(e.assign).toBeNull();
      expect(e.findings[0].message).toContain('Meter Lifecycle');
    });

    it('10. a unit already measured by ANOTHER meter points at the replacement workflow', () => {
      const e = evaluateRow(row(), facts({ unit: found(unit({ openAssignment: { id: 5, subMeterId: 2555, subMeterLabel: 'SM-2555' } })) }));
      expect(e.outcome).toBe(MAPPING_OUTCOME.DUPLICATE);
      expect(codes(e)).toEqual([FINDING_CODE.UNIT_HAS_OTHER_METER]);
      expect(e.findings[0].message).toContain('replacement');
    });

    it('a row that contradicts another row of the file carries that as a finding', () => {
      const e = evaluateRow(row(), facts(), ['A sub meter ("SM-1") is given more than one unit in this file (row 2, row 9).']);
      expect(e.outcome).toBe(MAPPING_OUTCOME.DUPLICATE);
      expect(codes(e)).toEqual([FINDING_CODE.CONFLICTING_ROWS]);
    });
  });
});

describe('meter asset mapping rules — keys and the rest of the file', () => {
  it('a record\'s identity is its provider mapping id, else the four references together (case aside)', () => {
    expect(recordKeyOf(row({ mappingReference: 'MAP-9' }))).toBe(recordKeyOf(row({ mappingReference: 'map-9', unitReference: 'OTHER' })));
    expect(recordKeyOf(row())).toBe(recordKeyOf(row({ unitReference: 'u-101' })));
    expect(recordKeyOf(row())).not.toBe(recordKeyOf(row({ unitReference: 'U-102' })));
    // what the row SAYS changes when any value changes
    expect(contentHashOf(row({ mappingReference: 'MAP-9' }))).not.toBe(contentHashOf(row({ mappingReference: 'MAP-9', unitReference: 'U-102' })));
    expect(contentHashOf(row())).toBe(contentHashOf(row({ unitReference: ' u-101 ' })));
  });

  it('8. an identical row repeated is ONE mapping with a repeat counted, never a second record', () => {
    const entries = analyzeFile([row({ rowRef: 'row 2' }), row({ rowRef: 'row 3' }), row({ rowRef: 'row 4', subMeterReference: 'SM-2', unitReference: 'U-102' })]);
    expect(entries).toHaveLength(2);
    expect(entries[0].repeats.map((r) => r.rowRef)).toEqual(['row 3']);
    expect(entries[0].conflicts).toEqual([]);
  });

  it('8. one provider mapping id with different content is a conflict on the entry', () => {
    const entries = analyzeFile([row({ rowRef: 'row 2', mappingReference: 'MAP-1' }), row({ rowRef: 'row 3', mappingReference: 'MAP-1', unitReference: 'U-102' })]);
    expect(entries).toHaveLength(1);
    expect(entries[0].conflicts[0]).toContain('MAP-1');
  });

  it('the repeated master meter and property on every row of its sub meters are intentional: four complete rows of one master meter are four mappings, with no repeat and no conflict', () => {
    const rows = [
      row({ rowRef: 'row 2', masterMeterReference: 'MM-018', propertyReference: 'PROP-010', subMeterReference: 'SM-005', unitReference: 'UNIT-100' }),
      row({ rowRef: 'row 3', masterMeterReference: 'MM-018', propertyReference: 'PROP-010', subMeterReference: 'SM-006', unitReference: 'UNIT-101' }),
      row({ rowRef: 'row 4', masterMeterReference: 'MM-018', propertyReference: 'PROP-010', subMeterReference: 'SM-009', unitReference: 'UNIT-104' }),
      row({ rowRef: 'row 5', masterMeterReference: 'MM-018', propertyReference: 'PROP-010', subMeterReference: 'SM-003', unitReference: 'UNIT-106' }),
    ];
    const entries = analyzeFile(rows);
    expect(entries).toHaveLength(4);
    expect(entries.every((e) => e.repeats.length === 0 && e.conflicts.length === 0)).toBe(true);
    expect(rows.every((r) => evaluateRow(r, facts()).findings.every((f) => f.code !== FINDING_CODE.INCOMPLETE_ROW))).toBe(true);
    expect(new Set(rows.map(recordKeyOf)).size).toBe(4);
  });

  it('a sub meter with two units (or a unit with two sub meters) conflicts on EVERY row involved — none is made automatically', () => {
    const entries = analyzeFile([
      row({ rowRef: 'row 2', subMeterReference: 'SM-1', unitReference: 'U-1' }),
      row({ rowRef: 'row 3', subMeterReference: 'SM-1', unitReference: 'U-2' }),
      row({ rowRef: 'row 4', subMeterReference: 'SM-3', unitReference: 'U-9' }),
      row({ rowRef: 'row 5', subMeterReference: 'SM-4', unitReference: 'U-9' }),
      row({ rowRef: 'row 6', subMeterReference: 'SM-5', unitReference: 'U-5' }),
    ]);
    expect(entries.map((e) => e.conflicts.length > 0)).toEqual([true, true, true, true, false]);
    expect(entries[0].conflicts[0]).toContain('more than one unit');
    expect(entries[2].conflicts[0]).toContain('more than one sub meter');
  });

  it('a master meter with two properties, a property with two master meters, a sub meter with two master meters', () => {
    const entries = analyzeFile([
      row({ rowRef: 'row 2', masterMeterReference: 'MM-1', propertyReference: 'P-1', subMeterReference: 'SM-1', unitReference: 'U-1' }),
      row({ rowRef: 'row 3', masterMeterReference: 'MM-1', propertyReference: 'P-2', subMeterReference: 'SM-2', unitReference: 'U-2' }),
      row({ rowRef: 'row 4', masterMeterReference: 'MM-7', propertyReference: 'P-7', subMeterReference: 'SM-3', unitReference: 'U-3' }),
      row({ rowRef: 'row 5', masterMeterReference: 'MM-8', propertyReference: 'P-7', subMeterReference: 'SM-4', unitReference: 'U-4' }),
      row({ rowRef: 'row 6', masterMeterReference: 'MM-2', propertyReference: 'P-3', subMeterReference: 'SM-5', unitReference: 'U-5' }),
      row({ rowRef: 'row 7', masterMeterReference: 'MM-3', propertyReference: 'P-4', subMeterReference: 'SM-5', unitReference: 'U-5' }),
      row({ rowRef: 'row 8', masterMeterReference: 'MM-9', propertyReference: 'P-9', subMeterReference: 'SM-9', unitReference: 'U-9' }),
    ]);
    // the last row stands beside the contradictions and conflicts with nothing
    expect(entries.map((e) => e.conflicts.length > 0)).toEqual([true, true, true, true, true, true, false]);
    expect(entries[0].conflicts[0]).toContain('more than one property');
    expect(entries[2].conflicts[0]).toContain('more than one master meter');
    expect(entries[4].conflicts[0]).toContain('more than one master meter');
  });

  it('"the same" means the same RECORD: one property named by its code in one row and by its alias in another is not two properties — while two texts that resolve to different records are', () => {
    const rows = [
      row({ rowRef: 'row 2', masterMeterReference: 'MM-1', propertyReference: 'RIV-T01', subMeterReference: 'SM-1', unitReference: 'U-1' }),
      row({ rowRef: 'row 3', masterMeterReference: 'MM-1', propertyReference: '23', subMeterReference: 'SM-2', unitReference: 'U-2' }),
    ];
    // as text they are two properties: the file contradicts itself …
    expect(analyzeFile(rows).every((e) => e.conflicts.length > 0)).toBe(true);
    // … but once the references are resolved, both name property 105
    const sameRecord = (entry: { row: MappingRow }, field: string) => {
      const text = entry.row[field as keyof MappingRow];
      return text === null ? null : field === 'propertyReference' ? 'id:property:105' : `t:${field}:${text}`;
    };
    expect(analyzeFile(rows, sameRecord as never).every((e) => e.conflicts.length === 0)).toBe(true);
    // two different records under one master meter ARE a conflict, whatever the texts
    const differentRecords = (entry: { row: MappingRow }, field: string) => {
      const text = entry.row[field as keyof MappingRow];
      return text === null ? null : field === 'propertyReference' ? `id:property:${text === '23' ? 106 : 105}` : `t:${field}:${text}`;
    };
    expect(analyzeFile(rows, differentRecords as never).every((e) => e.conflicts.length > 0)).toBe(true);
  });

  it('different mapping ids that say the same thing are not a conflict: the second finds the mapping already made', () => {
    const entries = analyzeFile([row({ rowRef: 'row 2', mappingReference: 'A' }), row({ rowRef: 'row 3', mappingReference: 'B' })]);
    expect(entries).toHaveLength(2);
    expect(entries.every((e) => e.conflicts.length === 0)).toBe(true);
  });
});

describe('meter asset mapping rules — placing a master meter at its property (CCB\'s own decision, never a sync\'s)', () => {
  const unplaced = (over: Partial<MasterMeterFacts> = {}) => master({ propertyId: null, propertyName: null, ...over });
  const subOf = (over: Partial<SubMeterFacts> = {}) => sub({ propertyId: null, ...over });

  it('a master meter that stands nowhere is PLACED at the property the row names — the one new write besides the sub meter\'s assignment, made by the same row — and the placement is not "verified" until it is written', () => {
    const e = evaluateRow(row(), facts({ masterMeter: found(unplaced()), subMeter: found(subOf()) }));
    expect(e.outcome).toBe(MAPPING_OUTCOME.MATCHED);
    expect(e.place).toEqual({ masterMeterId: 118, propertyId: 105 });
    expect(e.assign).toEqual({ subMeterId: 2700, unitId: 3110 });
    expect(e.verified.masterProperty).toBe(false);
    expect(e.verified.subMaster).toBe(true);
  });

  it('every row of a master meter plans the same placement (the master meter is placed once, by whichever row is made first) — and a master meter that already stands at the property plans none', () => {
    const second = evaluateRow(row({ rowRef: 'row 3', subMeterReference: 'SM-2', unitReference: 'U-102' }), facts({ masterMeter: found(unplaced()), subMeter: found(subOf({ id: 2701, label: 'SM-2701' })), unit: found(unit({ id: 3111, label: '102' })) }));
    expect(second.place).toEqual({ masterMeterId: 118, propertyId: 105 });
    expect(second.assign).toEqual({ subMeterId: 2701, unitId: 3111 });
    expect(evaluateRow(row(), facts()).place).toBeNull();
  });

  it('a master meter that stands at ANOTHER property is never moved by a row', () => {
    const e = evaluateRow(row(), facts({ masterMeter: found(master({ propertyId: 999, propertyName: 'Other Tower' })) }));
    expect(e.outcome).toBe(MAPPING_OUTCOME.INVALID);
    expect(codes(e)).toEqual([FINDING_CODE.MASTER_PROPERTY_CONFLICT]);
    expect(e.place).toBeNull();
    expect(e.assign).toBeNull();
  });

  it('a property has ONE master meter: placing a second one there is a conflict with what CCB holds, nothing is written', () => {
    const e = evaluateRow(row(), facts({ masterMeter: found(unplaced()), property: found(property({ masterMeter: { id: 77, label: 'MM-77' } })), subMeter: found(subOf()) }));
    expect(e.outcome).toBe(MAPPING_OUTCOME.DUPLICATE);
    expect(codes(e)).toEqual([FINDING_CODE.PROPERTY_HAS_OTHER_MASTER_METER]);
    expect(e.place).toBeNull();
    expect(e.assign).toBeNull();
  });

  it('the unit must be of the property the row places the master meter at', () => {
    const e = evaluateRow(row(), facts({ masterMeter: found(unplaced()), subMeter: found(subOf()), unit: found(unit({ propertyId: 999, propertyName: 'Other Tower' })) }));
    expect(e.outcome).toBe(MAPPING_OUTCOME.INVALID);
    expect(codes(e)).toContain(FINDING_CODE.UNIT_PROPERTY_MISMATCH);
    expect(e.place).toBeNull();
  });

  it('a row that names another master meter than the sub meter\'s own is rejected, and the sub meter\'s master meter is never placed or changed by it', () => {
    const e = evaluateRow(row(), facts({ masterMeter: found(unplaced()), subMeter: found(sub({ masterMeterId: 119, masterMeterLabel: 'MM-119' })) }));
    expect(e.outcome).toBe(MAPPING_OUTCOME.INVALID);
    expect(codes(e)).toContain(FINDING_CODE.SUB_MASTER_MISMATCH);
    expect(e.place).toBeNull();
    expect(e.assign).toBeNull();
  });

  it('withPlacements shows a planned placement as done — the unplaced master meter and its sub meters stand at the planned property — and a placement of another master meter changes nothing', () => {
    const base = facts({ masterMeter: found(unplaced()), subMeter: found(subOf()) });
    const after = withPlacements(base, new Map([[118, { propertyId: 105, propertyName: 'Riviera Tower' }]]));
    expect(after.masterMeter).toMatchObject({ state: 'found', entity: { id: 118, propertyId: 105, propertyName: 'Riviera Tower' } });
    expect(after.subMeter).toMatchObject({ state: 'found', entity: { id: 2700, propertyId: 105 } });
    expect(withPlacements(base, new Map([[5, { propertyId: 105, propertyName: 'x' }]]))).toEqual(base);
  });
});
