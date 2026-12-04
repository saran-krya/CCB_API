import { FindOperator } from 'typeorm';
import { MappedEntityType } from '../integration/entities/entity-source-mapping.entity';
import { MeterStatus } from '../meter/entities/meter-status.enum';
import { FINDING_CODE, MAPPING_OUTCOME } from './meter-asset-mapping.constants';
import { evaluateRow, MappingRow, RowFacts } from './meter-asset-mapping.rules';
import { MeterAssetResolverService, ResolverContext } from './meter-asset-resolver.service';

/**
 * The four codes of an asset register row — Master Meter Code, Property Code, Sub Meter Code, Unit Code — are matched against the code column of their own table (master_meters.master_meter_code,
 * properties.property_code, sub_meters.sub_meter_code, units.unit_code), among the records ONE provider currently sends, and against nothing else: not a CCB id, a unit number, a serial number, the generic business
 * code or the id a provider gives the record. This is the resolver the preview and the import share, followed by the rules that decide what the facts mean (`evaluateRow`); nothing here touches a database.
 */

/**
 * In-memory stand-ins for the repositories the resolver reads. The matcher understands what the resolver asks with — equality, a relation's nested conditions, TypeORM's In() and IsNull() — and compares text the way
 * MySQL's default collation does, without regard to case or accents, so what is under test is the resolver's own rule (a database match is paired with a reference only when the folded texts agree), not the fake's.
 * Only `find` and `exist` exist: a lookup that tried to write would fail the test, so the preview's read-only promise is held by the fakes too.
 */
const collate = (value: unknown): unknown => (typeof value === 'string' ? value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase() : value);

const matches = (row: Record<string, any> | null | undefined, where: Record<string, any>): boolean =>
  Object.entries(where).every(([key, wanted]) => {
    const actual = row?.[key];
    if (wanted instanceof FindOperator) {
      if (wanted.type === 'in') return (wanted.value as unknown[]).some((candidate) => collate(candidate) === collate(actual));
      if (wanted.type === 'isNull') return actual === null || actual === undefined;
      throw new Error(`The fake repository does not know the find operator "${wanted.type}".`);
    }
    if (wanted !== null && typeof wanted === 'object') return matches(actual, wanted);
    return actual === wanted;
  });

const fakeRepo = (rows: Record<string, any>[]) => ({
  find: jest.fn(async (options: { where?: Record<string, any> } = {}) => rows.filter((row) => matches(row, options.where ?? {}))),
  exist: jest.fn(async (options: { where: Record<string, any> }) => rows.some((row) => matches(row, options.where))),
});

const METER_SOURCE = 1;
const MASTER_DATA_SOURCE = 2;
const OTHER_SOURCE = 3;
const CONTEXT: ResolverContext = { meterSourceId: METER_SOURCE, masterDataSourceId: MASTER_DATA_SOURCE };

const MM = MappedEntityType.MASTER_METER;
const SM = MappedEntityType.SUB_METER;
const PROPERTY = MappedEntityType.PROPERTY;
const UNIT = MappedEntityType.UNIT;

/**
 * Two towers; their units (the unit NUMBER 101 exists in both, the CODES differ); a master meter standing at tower A, one not placed yet, one no provider sends; three sub meters. Every look-alike identifier is
 * different from the code on purpose: CCB ids are 10 / 100 / 200 / 300, the provider's own record ids 7001 / 8001 / 9001 / 9101, the business codes BC-…, the serial numbers SN-….
 */
function buildWorld() {
  const towerA = { id: 10, name: 'Tower A', propertyCode: 'RIV-T01' };
  const towerB = { id: 11, name: 'Tower B', propertyCode: 'RIV-T02' };
  const unit101A = { id: 100, unitNumber: '101', unitCode: 'RIV-T01-101', property: towerA };
  const unit102A = { id: 101, unitNumber: '102', unitCode: 'RIV-T01-102', property: towerA };
  const unit101B = { id: 102, unitNumber: '101', unitCode: 'RIV-T02-101', property: towerB };
  const unitCafe = { id: 103, unitNumber: '103', unitCode: 'CAFE-103', property: towerA };
  const master1 = { id: 200, masterMeterCode: 'MM-RIV-001', serialNumber: 'SN-MM-1', businessCode: 'BC-MM-1', status: MeterStatus.ACTIVE, property: towerA };
  const master2 = { id: 201, masterMeterCode: 'MM-RIV-002', serialNumber: 'SN-MM-2', businessCode: 'BC-MM-2', status: MeterStatus.ACTIVE, property: null };
  const masterUnsent = { id: 202, masterMeterCode: 'MM-OTHER', serialNumber: 'SN-MM-3', businessCode: 'BC-MM-3', status: MeterStatus.ACTIVE, property: null };
  const sub1 = { id: 300, subMeterCode: 'SM-RIV-001', serialNumber: 'SN-SM-1', businessCode: 'BC-SM-1', status: MeterStatus.ACTIVE, masterMeter: master1, property: towerA };
  const sub2 = { id: 301, subMeterCode: 'SM-RIV-002', serialNumber: 'SN-SM-2', businessCode: 'BC-SM-2', status: MeterStatus.ACTIVE, masterMeter: master1, property: towerA };
  const sub3 = { id: 302, subMeterCode: 'SM-RIV-003', serialNumber: 'SN-SM-3', businessCode: 'BC-SM-3', status: MeterStatus.ACTIVE, masterMeter: master2, property: null };

  let linkId = 1;
  const link = (sourceId: number, entityType: MappedEntityType, entityId: number, externalId: string, sourceStatus = 'present') => ({ id: linkId++, source: { id: sourceId }, entityType, entityId, externalId, sourceStatus });
  const db = {
    properties: [towerA, towerB] as Record<string, any>[],
    units: [unit101A, unit102A, unit101B, unitCafe] as Record<string, any>[],
    masterMeters: [master1, master2, masterUnsent] as Record<string, any>[],
    subMeters: [sub1, sub2, sub3] as Record<string, any>[],
    assignments: [] as Record<string, any>[],
    links: [
      link(METER_SOURCE, MM, 200, '9001'), link(METER_SOURCE, MM, 201, '9002'),
      link(METER_SOURCE, SM, 300, '9101'), link(METER_SOURCE, SM, 301, '9102'), link(METER_SOURCE, SM, 302, '9103'),
      link(MASTER_DATA_SOURCE, PROPERTY, 10, '7001'), link(MASTER_DATA_SOURCE, PROPERTY, 11, '7002'),
      link(MASTER_DATA_SOURCE, UNIT, 100, '8001'), link(MASTER_DATA_SOURCE, UNIT, 101, '8002'), link(MASTER_DATA_SOURCE, UNIT, 102, '8003'), link(MASTER_DATA_SOURCE, UNIT, 103, '8004'),
    ] as Record<string, any>[],
  };
  const repos = { mappings: fakeRepo(db.links), masterMeters: fakeRepo(db.masterMeters), subMeters: fakeRepo(db.subMeters), units: fakeRepo(db.units), properties: fakeRepo(db.properties), assignments: fakeRepo(db.assignments) };
  const resolver = new MeterAssetResolverService(repos.mappings as never, repos.masterMeters as never, repos.subMeters as never, repos.units as never, repos.properties as never, repos.assignments as never);
  /** An assignment that is open now: the sub meter measures the unit. */
  const assign = (subMeter: Record<string, any>, unit: Record<string, any>) => {
    const open = { id: 900 + db.assignments.length, subMeter, unit, effectiveTo: null };
    db.assignments.push(open);
    return open;
  };
  return { db, repos, resolver, assign, link, towerA, towerB, master1, master2, sub1, sub2, unit101A, unit102A, unit101B };
}

const row = (master: string | null, property: string | null, sub: string | null, unit: string | null): MappingRow => ({
  rowRef: 'row 2', masterMeterReference: master, propertyReference: property, subMeterReference: sub, unitReference: unit, mappingReference: null,
});

/** The four codes of a valid row, in the register's column order: Master Meter Code, Property Code, Sub Meter Code, Unit Code. */
const GOOD = ['MM-RIV-001', 'RIV-T01', 'SM-RIV-001', 'RIV-T01-101'] as const;
const withColumn = (index: number, value: string): MappingRow => {
  const codes: string[] = [...GOOD];
  codes[index] = value;
  return row(codes[0], codes[1], codes[2], codes[3]);
};

/** What the preview does with one row: resolve its codes, then let the rules decide. */
async function judge(resolver: MeterAssetResolverService, mappingRow: MappingRow) {
  const facts = (await resolver.factsFor(CONTEXT, [{ row: mappingRow, key: 'k' }])).get('k') as RowFacts;
  return { facts, evaluation: evaluateRow(mappingRow, facts) };
}

describe('MeterAssetResolverService — an asset register row is matched by the four entity codes', () => {
  describe('6. the preview finds each record by the code column of its own table', () => {
    it('resolves Master Meter Code, Property Code, Sub Meter Code and Unit Code to the records that hold them', async () => {
      const { facts } = await judge(buildWorld().resolver, row(...GOOD));

      expect(facts.masterMeter).toMatchObject({ state: 'found', via: 'code', entity: { id: 200, label: 'MM-RIV-001', propertyId: 10, active: true } });
      expect(facts.property).toMatchObject({ state: 'found', via: 'code', entity: { id: 10, label: 'Tower A' } });
      expect(facts.subMeter).toMatchObject({ state: 'found', via: 'code', entity: { id: 300, label: 'SM-RIV-001', masterMeterId: 200, masterMeterLabel: 'MM-RIV-001' } });
      expect(facts.unit).toMatchObject({ state: 'found', via: 'code', entity: { id: 100, label: 'RIV-T01-101', propertyId: 10, propertyName: 'Tower A' } });
    });

    it('compares codes without regard to case, as the database and the file reader do', async () => {
      const { evaluation } = await judge(buildWorld().resolver, row('mm-riv-001', 'riv-t01', 'sm-riv-001', 'riv-t01-101'));

      expect(evaluation.outcome).toBe(MAPPING_OUTCOME.MATCHED);
      expect(evaluation.resolved).toEqual({ masterMeterId: 200, propertyId: 10, subMeterId: 300, unitId: 100 });
    });

    it('looks each kind of record up with ONE batched query on its code column, however many rows the file has', async () => {
      const world = buildWorld();
      const rows = Array.from({ length: 60 }, (_, i) => ({ row: row(`MM-X-${i}`, `P-X-${i}`, `SM-X-${i}`, `U-X-${i}`), key: `k${i}` }));
      rows.push({ row: row(...GOOD), key: 'real' });

      const facts = await world.resolver.factsFor(CONTEXT, rows);

      expect(facts.size).toBe(61);
      const codeLookups = (repo: { find: jest.Mock }, column: string) => repo.find.mock.calls.filter(([options]) => options?.where && column in options.where);
      expect(codeLookups(world.repos.masterMeters, 'masterMeterCode')).toHaveLength(1);
      expect(codeLookups(world.repos.subMeters, 'subMeterCode')).toHaveLength(1);
      expect(codeLookups(world.repos.properties, 'propertyCode')).toHaveLength(1);
      expect(codeLookups(world.repos.units, 'unitCode')).toHaveLength(1);
      expect(facts.get('real')?.unit).toMatchObject({ state: 'found', via: 'code' });
      expect(facts.get('k7')?.unit).toEqual({ state: 'unmatched' });
    });
  });

  describe('7. a row whose four codes exist and fit together is eligible', () => {
    it('is MATCHED: the sub meter is assigned to the unit, and nothing else is written for a master meter already at the property', async () => {
      const { evaluation } = await judge(buildWorld().resolver, row(...GOOD));

      expect(evaluation).toMatchObject({
        outcome: MAPPING_OUTCOME.MATCHED,
        findings: [],
        place: null,
        assign: { subMeterId: 300, unitId: 100 },
        resolved: { masterMeterId: 200, propertyId: 10, subMeterId: 300, unitId: 100 },
      });
    });

    it('a master meter CCB has not placed yet is placed at the row\'s property (one that has no master meter) in the same mapping, and its sub meter is assigned', async () => {
      const { evaluation } = await judge(buildWorld().resolver, row('MM-RIV-002', 'RIV-T02', 'SM-RIV-003', 'RIV-T02-101'));

      expect(evaluation).toMatchObject({ outcome: MAPPING_OUTCOME.MATCHED, findings: [], place: { masterMeterId: 201, propertyId: 11 }, assign: { subMeterId: 302, unitId: 102 } });
    });

    it('a property has one master meter: placing another one where one stands is a DUPLICATE, never a move', async () => {
      const { evaluation } = await judge(buildWorld().resolver, row('MM-RIV-002', 'RIV-T01', 'SM-RIV-003', 'RIV-T01-102'));

      expect(evaluation.outcome).toBe(MAPPING_OUTCOME.DUPLICATE);
      expect(evaluation.findings.map((f) => f.code)).toEqual([FINDING_CODE.PROPERTY_HAS_OTHER_MASTER_METER]);
      expect(evaluation.place).toBeNull();
    });

    it('a mapping CCB already holds is ALREADY_MAPPED: the file only confirms it, nothing is written', async () => {
      const world = buildWorld();
      const open = world.assign(world.sub2, world.unit102A);

      const { evaluation } = await judge(world.resolver, row('MM-RIV-001', 'RIV-T01', 'SM-RIV-002', 'RIV-T01-102'));

      expect(evaluation).toMatchObject({ outcome: MAPPING_OUTCOME.ALREADY_MAPPED, findings: [], place: null, assign: null, assignmentId: open.id });
    });

    it('a preview only reads: every lookup is a find or an exists, and the fakes have nothing to write with', async () => {
      const world = buildWorld();

      await judge(world.resolver, row(...GOOD));

      for (const repo of Object.values(world.repos)) expect(Object.keys(repo).sort()).toEqual(['exist', 'find']);
    });
  });

  describe('8. unknown, inconsistent or conflicting codes are exceptions with a clear message', () => {
    it.each<[string, number, string]>([
      ['Master Meter Code', 0, 'matches no master meter synchronized from the meter provider.'],
      ['Property Code', 1, 'matches no property synchronized from the master-data provider.'],
      ['Sub Meter Code', 2, 'matches no sub meter synchronized from the meter provider.'],
      ['Unit Code', 3, 'matches no unit synchronized from the master-data provider.'],
    ])('a %s that no record holds is UNMATCHED, naming the column and the code', async (column, index, ending) => {
      const { evaluation } = await judge(buildWorld().resolver, withColumn(index, 'NOPE'));

      expect(evaluation.outcome).toBe(MAPPING_OUTCOME.UNMATCHED);
      expect(evaluation.findings).toHaveLength(1);
      expect(evaluation.findings[0].message).toBe(`${column} "NOPE" ${ending}`);
      expect(evaluation.assign).toBeNull();
      expect(evaluation.place).toBeNull();
    });

    it('names every code that matches nothing, not only the first', async () => {
      const { evaluation } = await judge(buildWorld().resolver, row('MM-NOPE', 'RIV-T01', 'SM-NOPE', 'NOPE'));

      expect(evaluation.outcome).toBe(MAPPING_OUTCOME.UNMATCHED);
      expect(evaluation.findings.map((f) => f.code)).toEqual([FINDING_CODE.MASTER_METER_NOT_FOUND, FINDING_CODE.SUB_METER_NOT_FOUND, FINDING_CODE.UNIT_NOT_FOUND]);
    });

    // [what the text is, the column it is put in, the text]: every one of them is the identifier of a record that DOES exist, and none of them is its code
    const NOT_CODES: Array<[string, number, string, string]> = [
      ['a unit number', 3, '101', 'Unit Code'],
      ['a serial number (sub meter)', 2, 'SN-SM-1', 'Sub Meter Code'],
      ['a serial number (master meter)', 0, 'SN-MM-1', 'Master Meter Code'],
      ['a CCB id (unit)', 3, '100', 'Unit Code'],
      ['a CCB id (sub meter)', 2, '300', 'Sub Meter Code'],
      ['a CCB id (master meter)', 0, '200', 'Master Meter Code'],
      ['a CCB id (property)', 1, '10', 'Property Code'],
      ['the provider\'s own record id (unit)', 3, '8001', 'Unit Code'],
      ['the provider\'s own record id (sub meter)', 2, '9101', 'Sub Meter Code'],
      ['the provider\'s own record id (master meter)', 0, '9001', 'Master Meter Code'],
      ['the provider\'s own record id (property)', 1, '7001', 'Property Code'],
      ['a generic business code (sub meter)', 2, 'BC-SM-1', 'Sub Meter Code'],
      ['a generic business code (master meter)', 0, 'BC-MM-1', 'Master Meter Code'],
    ];
    it.each(NOT_CODES)('does not take %s for a code', async (_what, index, wrong, column) => {
      const { evaluation } = await judge(buildWorld().resolver, withColumn(index, wrong));

      expect(evaluation.outcome).toBe(MAPPING_OUTCOME.UNMATCHED);
      expect(evaluation.findings).toHaveLength(1);
      expect(evaluation.findings[0].message).toMatch(new RegExp(`^${column} "${wrong}" matches no `));
    });

    it('a record the provider does not send is no match: one no provider sends, one only ANOTHER provider sends, one the provider has stopped sending', async () => {
      const world = buildWorld();

      // MM-OTHER exists in CCB but no provider sends it
      expect((await judge(world.resolver, withColumn(0, 'MM-OTHER'))).evaluation.findings[0].message).toBe('Master Meter Code "MM-OTHER" matches no master meter synchronized from the meter provider.');

      // another provider sends it: still not the provider this register is for
      world.db.links.push(world.link(OTHER_SOURCE, MM, 202, 'x-1'));
      expect((await judge(world.resolver, withColumn(0, 'MM-OTHER'))).evaluation.outcome).toBe(MAPPING_OUTCOME.UNMATCHED);

      // the provider sent SM-RIV-002 once and has stopped
      world.db.links.find((l) => l.entityType === SM && l.entityId === 301)!.sourceStatus = 'missing';
      expect((await judge(world.resolver, withColumn(2, 'SM-RIV-002'))).evaluation.outcome).toBe(MAPPING_OUTCOME.UNMATCHED);
    });

    it('never guesses: a text the database matches through its collation (an accent) but the reference does not pair with is no match', async () => {
      const world = buildWorld();

      const accented = await judge(world.resolver, withColumn(3, 'Café-103'));
      expect(accented.evaluation.outcome).toBe(MAPPING_OUTCOME.UNMATCHED);
      expect(accented.facts.unit).toEqual({ state: 'unmatched' });

      // the same code in another case IS the same code
      const recased = await judge(world.resolver, withColumn(3, 'cafe-103'));
      expect(recased.facts.unit).toMatchObject({ state: 'found', entity: { id: 103 } });
    });

    it('a code two records hold is AMBIGUOUS, never picked', async () => {
      const world = buildWorld();
      world.db.subMeters.push({ id: 399, subMeterCode: 'SM-RIV-001', serialNumber: 'SN-SM-9', status: MeterStatus.ACTIVE, masterMeter: world.master1, property: world.towerA });
      world.db.links.push(world.link(METER_SOURCE, SM, 399, '9199'));

      const { evaluation } = await judge(world.resolver, row(...GOOD));

      expect(evaluation.outcome).toBe(MAPPING_OUTCOME.AMBIGUOUS);
      expect(evaluation.findings[0]).toMatchObject({ code: FINDING_CODE.SUB_METER_AMBIGUOUS, message: 'Sub Meter Code "SM-RIV-001" matches more than one sub meter of the meter provider (2 records): CCB does not choose.' });
      expect(evaluation.assign).toBeNull();
    });

    it('a sub meter that belongs to another master meter is INVALID, naming both', async () => {
      const { evaluation } = await judge(buildWorld().resolver, row('MM-RIV-002', 'RIV-T01', 'SM-RIV-001', 'RIV-T01-101'));

      expect(evaluation.outcome).toBe(MAPPING_OUTCOME.INVALID);
      expect(evaluation.findings).toEqual([
        expect.objectContaining({ code: FINDING_CODE.SUB_MASTER_MISMATCH, message: 'Sub meter SM-RIV-001 belongs to master meter MM-RIV-001 in CCB (the meter provider\'s own relationship), not MM-RIV-002.' }),
      ]);
      expect(evaluation.assign).toBeNull();
    });

    it('a unit of another property than the row\'s property (and than the sub meter\'s) is INVALID', async () => {
      const { evaluation } = await judge(buildWorld().resolver, row('MM-RIV-001', 'RIV-T01', 'SM-RIV-001', 'RIV-T02-101'));

      expect(evaluation.outcome).toBe(MAPPING_OUTCOME.INVALID);
      expect(evaluation.findings.map((f) => [f.code, f.message])).toEqual([
        [FINDING_CODE.UNIT_PROPERTY_MISMATCH, 'Unit RIV-T02-101 belongs to property Tower B, not Tower A.'],
        [FINDING_CODE.UNIT_SUB_PROPERTY_MISMATCH, 'Sub meter SM-RIV-001 belongs to another property than unit RIV-T02-101 (Tower B); a meter can only measure a unit of its own property.'],
      ]);
    });

    it('a master meter that stands at another property is never moved: the row is INVALID', async () => {
      const { evaluation } = await judge(buildWorld().resolver, row('MM-RIV-001', 'RIV-T02', 'SM-RIV-001', 'RIV-T02-101'));

      expect(evaluation.outcome).toBe(MAPPING_OUTCOME.INVALID);
      expect(evaluation.findings.map((f) => f.code)).toContain(FINDING_CODE.MASTER_PROPERTY_CONFLICT);
      expect(evaluation.place).toBeNull();
    });

    it('an inactive sub meter is not eligible', async () => {
      const world = buildWorld();
      world.sub1.status = MeterStatus.INACTIVE;

      const { evaluation } = await judge(world.resolver, row(...GOOD));

      expect(evaluation.outcome).toBe(MAPPING_OUTCOME.INVALID);
      expect(evaluation.findings.map((f) => f.code)).toEqual([FINDING_CODE.SUB_METER_INACTIVE]);
    });

    it('a sub meter already mapped to another unit is a DUPLICATE: nothing is overwritten', async () => {
      const world = buildWorld();
      world.assign(world.sub1, world.unit102A);

      const { evaluation } = await judge(world.resolver, row(...GOOD));

      expect(evaluation.outcome).toBe(MAPPING_OUTCOME.DUPLICATE);
      expect(evaluation.findings).toEqual([expect.objectContaining({ code: FINDING_CODE.SUB_METER_MAPPED_ELSEWHERE, message: expect.stringMatching(/^Sub meter SM-RIV-001 is already mapped to unit RIV-T01-102\./) })]);
      expect(evaluation.assign).toBeNull();
    });

    it('a unit another sub meter already measures is a DUPLICATE: nothing is overwritten', async () => {
      const world = buildWorld();
      world.assign(world.sub2, world.unit101A);

      const { evaluation } = await judge(world.resolver, row(...GOOD));

      expect(evaluation.outcome).toBe(MAPPING_OUTCOME.DUPLICATE);
      expect(evaluation.findings).toEqual([expect.objectContaining({ code: FINDING_CODE.UNIT_HAS_OTHER_METER, message: expect.stringMatching(/^Unit RIV-T01-101 is already measured by sub meter SM-RIV-002\./) })]);
      expect(evaluation.assign).toBeNull();
    });
  });
});
