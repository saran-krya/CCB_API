import { EVIDENCE, EXCEPTION_TYPE } from './meter-master.constants';
import { CcbMeter, decideMatch, MatchInput, UnitResolution } from './meter-match';

const meter = (id: number, over: Partial<CcbMeter> = {}): CcbMeter => ({
  id,
  subMeterCode: `SMT-${id}`,
  serialNumber: `SN-${id}`,
  status: 'active',
  assignment: { unitId: 10 + id, unitNumber: `${100 + id}`, propertyId: 1, propertyName: 'Azure Tower', effectiveFrom: '2025-01-01' },
  mappedExternalIds: [],
  ...over,
});
const unitOf = (m: CcbMeter | null, unitId = 11, label = '101 (Azure Tower)'): UnitResolution => ({ state: 'resolved', unitId, label, activeMeter: m });
const input = (over: Partial<MatchInput> = {}): MatchInput => ({
  record: { externalMeterId: 'EXT-1', serialNumber: 'SN-1', additionalIdentifier: null },
  matching: { propertyKey: 'property_code', unitKey: 'unit_number', unitOnly: true },
  existingMapping: null,
  serialMatches: [],
  additionalMatches: [],
  unit: { state: 'absent' },
  ...over,
});
const m1 = meter(1);

describe('the matching decision — evidence in a fixed order, never fuzzy, never an installation', () => {
  describe('automatic mapping needs EVERYTHING to be verified', () => {
    it('one meter by exact serial number, active, whose open CCB assignment is in the unit the provider names → auto-map, starting when CCB says it was installed', () => {
      const d = decideMatch(input({ serialMatches: [m1], unit: unitOf(m1) }));
      expect(d).toMatchObject({ outcome: 'auto_map', evidence: EVIDENCE.SERIAL_NUMBER, validFrom: '2025-01-01' });
      expect((d as { meter: CcbMeter }).meter.id).toBe(1);
    });

    it('with no serial number, the verified property / unit alone maps to the unit\'s one active meter', () => {
      const d = decideMatch(input({ record: { externalMeterId: 'EXT-1', serialNumber: null, additionalIdentifier: null }, unit: unitOf(m1) }));
      expect(d).toMatchObject({ outcome: 'auto_map', evidence: EVIDENCE.PROPERTY_UNIT });
    });

    it('an additional identifier is used only when the mapping configured one, exactly, and still needs the verified unit', () => {
      const record = { externalMeterId: 'EXT-1', serialNumber: null, additionalIdentifier: 'SMT-1' };
      const off = decideMatch(input({ record, additionalMatches: [m1], unit: { state: 'absent' } }));
      expect(off).toMatchObject({ outcome: 'exception', type: EXCEPTION_TYPE.UNIT_INFORMATION });
      const on = decideMatch(input({ record, matching: { propertyKey: 'property_code', unitKey: 'unit_number', unitOnly: false, additionalIdentifier: 'sub_meter_code' }, additionalMatches: [m1], unit: unitOf(m1) }));
      expect(on).toMatchObject({ outcome: 'auto_map', evidence: EVIDENCE.ADDITIONAL_IDENTIFIER });
      // evidence is tried in order: with unit-only matching on, the verified unit decides before an additional identifier is looked at
      const ordered = decideMatch(input({ record, matching: { propertyKey: 'property_code', unitKey: 'unit_number', unitOnly: true, additionalIdentifier: 'sub_meter_code' }, additionalMatches: [m1], unit: unitOf(m1) }));
      expect(ordered).toMatchObject({ outcome: 'auto_map', evidence: EVIDENCE.PROPERTY_UNIT });
    });

    it('a serial number matches itself only: ignoring letter case and spaces is exact, a similar serial is no match (not fuzzy)', () => {
      const d = decideMatch(input({ record: { externalMeterId: 'EXT-1', serialNumber: ' sn-1 ', additionalIdentifier: null }, existingMapping: m1 }));
      expect(d.outcome).toBe('unchanged'); // same serial once normalised
      const similar = decideMatch(input({ record: { externalMeterId: 'EXT-1', serialNumber: 'SN-10', additionalIdentifier: null }, existingMapping: m1 }));
      expect(similar).toMatchObject({ outcome: 'exception', type: EXCEPTION_TYPE.DUPLICATE_EXTERNAL_ID });
    });
  });

  describe('an identifier that is already mapped', () => {
    it('is unchanged when the record is consistent with the mapped meter — no new mapping, whatever else is true', () => {
      expect(decideMatch(input({ existingMapping: m1, serialMatches: [m1], unit: unitOf(m1) }))).toMatchObject({ outcome: 'unchanged', evidence: EVIDENCE.EXISTING_MAPPING });
      expect(decideMatch(input({ existingMapping: meter(1, { status: 'inactive' }) }))).toMatchObject({ outcome: 'unchanged' }); // mapped while it was active: history stands
    });

    it('is a duplicate-identifier exception when the provider now reports a different serial number than the mapped meter has', () => {
      const d = decideMatch(input({ record: { externalMeterId: 'EXT-1', serialNumber: 'SN-NEW', additionalIdentifier: null }, existingMapping: m1, serialMatches: [meter(2, { serialNumber: 'SN-NEW' })] }));
      expect(d).toMatchObject({ outcome: 'exception', type: EXCEPTION_TYPE.DUPLICATE_EXTERNAL_ID });
      expect((d as { candidates: Array<{ subMeterId: number }> }).candidates.map((c) => c.subMeterId)).toEqual([1, 2]);
    });

    it('is a conflicting-assignment exception when CCB has the mapped meter in another unit than the provider names', () => {
      expect(decideMatch(input({ existingMapping: m1, unit: unitOf(null, 99, '999 (Other)') }))).toMatchObject({ outcome: 'exception', type: EXCEPTION_TYPE.CONFLICTING_ASSIGNMENT });
    });
  });

  describe('exceptions — nothing is guessed', () => {
    it('no CCB meter has the serial number (or the additional identifier) → no match', () => {
      expect(decideMatch(input())).toMatchObject({ outcome: 'exception', type: EXCEPTION_TYPE.NO_MATCH });
      const withUnit = decideMatch(input({ unit: { state: 'unresolved', detail: 'No CCB property has property code "ZZ".' } }));
      expect(withUnit).toMatchObject({ type: EXCEPTION_TYPE.NO_MATCH });
      expect((withUnit as { detail: string }).detail).toMatch(/property code "ZZ"/);
    });

    it('several CCB meters share the serial number → multiple matches, with the candidates', () => {
      const d = decideMatch(input({ serialMatches: [meter(1), meter(2, { serialNumber: 'SN-1' })], unit: unitOf(m1) }));
      expect(d).toMatchObject({ outcome: 'exception', type: EXCEPTION_TYPE.MULTIPLE_MATCHES });
      expect((d as { candidates: unknown[] }).candidates).toHaveLength(2);
    });

    it('missing, unresolvable or ambiguous property / unit information → unit information (a serial match alone is never enough to map)', () => {
      for (const unit of [{ state: 'absent' }, { state: 'unresolved', detail: 'Property "AZR" has no unit "7".' }, { state: 'ambiguous', detail: '2 CCB units have unit code "U".' }] as UnitResolution[]) {
        expect(decideMatch(input({ serialMatches: [m1], unit }))).toMatchObject({ outcome: 'exception', type: EXCEPTION_TYPE.UNIT_INFORMATION });
      }
      expect(decideMatch(input({ record: { externalMeterId: 'EXT-1', serialNumber: null, additionalIdentifier: null }, unit: { state: 'absent' } }))).toMatchObject({ type: EXCEPTION_TYPE.UNIT_INFORMATION });
    });

    it('CCB shows the meter in another unit, or the unit has another meter → existing conflicting assignment', () => {
      expect(decideMatch(input({ serialMatches: [m1], unit: unitOf(meter(5), 99, '999 (Other)') }))).toMatchObject({ type: EXCEPTION_TYPE.CONFLICTING_ASSIGNMENT });
      // the provider reports a serial CCB does not have, in a unit that has a different meter: a replacement not recorded in CCB yet
      const d = decideMatch(input({ record: { externalMeterId: 'EXT-9', serialNumber: 'SN-NEW', additionalIdentifier: null }, unit: unitOf(m1) }));
      expect(d).toMatchObject({ type: EXCEPTION_TYPE.CONFLICTING_ASSIGNMENT });
      expect((d as { detail: string }).detail).toMatch(/replacement in Unit-Meter Assignment/);
    });

    it('the meter is not installed in any unit in CCB (or the unit has no meter) → unverified installation: the engine never installs it', () => {
      const stock = meter(1, { assignment: null });
      expect(decideMatch(input({ serialMatches: [stock], unit: unitOf(null) }))).toMatchObject({ type: EXCEPTION_TYPE.UNVERIFIED_INSTALLATION });
      expect(decideMatch(input({ record: { externalMeterId: 'EXT-1', serialNumber: null, additionalIdentifier: null }, unit: unitOf(null) }))).toMatchObject({ type: EXCEPTION_TYPE.UNVERIFIED_INSTALLATION });
    });

    it('an inactive meter is not eligible', () => {
      expect(decideMatch(input({ serialMatches: [meter(1, { status: 'inactive' })], unit: unitOf(m1) }))).toMatchObject({ type: EXCEPTION_TYPE.METER_NOT_ELIGIBLE });
    });

    it('a meter that already carries another identifier of this source cannot take a second one without a decision → duplicate identifier', () => {
      const d = decideMatch(input({ serialMatches: [meter(1, { mappedExternalIds: ['EXT-OLD'] })], unit: unitOf(m1) }));
      expect(d).toMatchObject({ type: EXCEPTION_TYPE.DUPLICATE_EXTERNAL_ID });
      expect((d as { detail: string }).detail).toMatch(/EXT-OLD/);
    });

    it('unit-only matching can be switched off: a record without a serial number then needs a decision', () => {
      const d = decideMatch(input({ record: { externalMeterId: 'EXT-1', serialNumber: null, additionalIdentifier: null }, matching: { propertyKey: 'property_code', unitKey: 'unit_number', unitOnly: false }, unit: unitOf(m1) }));
      expect(d).toMatchObject({ type: EXCEPTION_TYPE.UNIT_INFORMATION });
    });
  });

  describe("'the same serial number' is the DATABASE's call (its equivalence tokens), not the code's trim + upper-case", () => {
    const mapped = (serialNumber: string, serialToken: string | null) => meter(1, { serialNumber, serialToken });
    const record = (serialNumber: string) => ({ externalMeterId: 'EXT-1', serialNumber, additionalIdentifier: null });

    it("a mapped meter whose serial the database treats as the provider's (Æ-1 and AE-1) is unchanged, not a 'different serial'", () => {
      const d = decideMatch(input({ record: record('AE-1'), existingMapping: mapped('Æ-1', 'T1'), recordSerialToken: 'T1' }));
      expect(d).toMatchObject({ outcome: 'unchanged' });
    });

    it('a serial the database keeps apart is still a different serial, whatever the code would say', () => {
      const d = decideMatch(input({ record: record('SN-1'), existingMapping: mapped('sn-1', 'T2'), recordSerialToken: 'T1' }));
      expect(d).toMatchObject({ outcome: 'exception', type: EXCEPTION_TYPE.DUPLICATE_EXTERNAL_ID });
    });

    it("without tokens (a caller that has none) it compares the code's own way, as before", () => {
      expect(decideMatch(input({ record: record(' sn-1 '), existingMapping: mapped('SN-1', null) }))).toMatchObject({ outcome: 'unchanged' });
      expect(decideMatch(input({ record: record('SN-2'), existingMapping: mapped('SN-1', null) }))).toMatchObject({ type: EXCEPTION_TYPE.DUPLICATE_EXTERNAL_ID });
    });
  });
});
