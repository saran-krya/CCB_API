import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BillingCycleService } from '../billing-cycle/billing-cycle.service';
import { checkMeterChangeBilling, PeriodReadingFact, UnitAssignmentFact } from '../billing-management/meter-replacement-consumption.util';
import { BillRun } from '../bill-run/entities/bill-run.entity';
import { CustomerService } from '../customer/customer.service';
import { MeterAssignment } from '../meter/entities/meter-assignment.entity';
import { SubMeter } from '../meter/entities/sub-meter.entity';
import { Property } from '../property/entities/property.entity';
import { MeterReading } from '../sftp/entities/meter-reading.entity';
import { TariffService } from '../tariff/tariff.service';
import { Unit } from '../unit/entities/unit.entity';
import { BillingReadinessReason, BillingReadinessService, BillingReadinessStatus } from './billing-readiness.service';
import { MeterChangeReadinessService, MeterChangeVerdict } from './meter-change-readiness.service';
import { OpeningReadingService } from './opening-reading.service';

/**
 * Addendum item 13 of the confirmed readiness rules: a unit whose meter was replaced in the cycle (or whose readings come from two meters with no replacement
 * recorded) must be measurable by the very rules bill generation applies, or its property is NOT READY and bill-run submission is blocked.
 * Every dependency is stubbed; no database is touched. The real SQL of the loader's queries is exercised against MySQL by the throw-away-database check.
 */

const PERIOD = { start: '2026-10-01', end: '2026-10-31' };

// ── query-builder stubs that answer the way MySQL would for the unit ids the query was given ───────────────────────────────────────────────
type Call = { method: string; args: unknown[] };

function qb(answer: (unitIds: number[], grouped: boolean) => unknown[], log: Call[]) {
  const state = { unitIds: [] as number[], grouped: false };
  const q: Record<string, jest.Mock> = {};
  for (const m of ['leftJoin', 'select', 'addSelect', 'where', 'andWhere', 'orderBy', 'addOrderBy', 'groupBy', 'addGroupBy']) {
    q[m] = jest.fn((...args: unknown[]) => {
      log.push({ method: m, args });
      const params = args[1] as { unitIds?: number[] } | undefined;
      if (params?.unitIds) state.unitIds = params.unitIds;
      if (m === 'groupBy') state.grouped = true;
      return q;
    });
  }
  q.getRawMany = jest.fn(async () => answer(state.unitIds, state.grouped));
  return q;
}

let seq = 0;
const asg = (unitId: number, subMeterId: number, from: string, to: string | null, initial: number | null, final: number | null): UnitAssignmentFact => ({
  id: ++seq,
  unitId,
  subMeterId,
  subMeterCode: `SM-${subMeterId}`,
  effectiveFrom: from,
  effectiveTo: to,
  initialReading: initial,
  finalReading: final,
});
const rdg = (unitId: number, subMeterId: number | null, date: string, value: number | null, rejected = false) => ({
  fact: { id: ++seq, subMeterId, subMeterCode: subMeterId === null ? null : `SM-${subMeterId}`, readingDate: date, readingValue: value, rejected } as PeriodReadingFact,
  unitId,
});

const assignmentRow = (a: UnitAssignmentFact) => ({
  id: a.id,
  unitId: a.unitId,
  subMeterId: a.subMeterId,
  subMeterCode: a.subMeterCode,
  effectiveFrom: a.effectiveFrom,
  effectiveTo: a.effectiveTo,
  initialReading: a.initialReading === null ? null : a.initialReading.toFixed(4),
  finalReading: a.finalReading === null ? null : a.finalReading.toFixed(4),
});
const readingRow = (r: { fact: PeriodReadingFact; unitId: number }) => ({
  id: r.fact.id,
  unitId: r.unitId,
  subMeterId: r.fact.subMeterId,
  subMeterCode: r.fact.subMeterCode,
  readingDate: r.fact.readingDate,
  readingValue: r.fact.readingValue === null ? null : r.fact.readingValue.toFixed(4),
  approvalStatus: r.fact.rejected ? 'rejected' : 'approved',
});
function groupRows(rows: { fact: PeriodReadingFact; unitId: number }[]) {
  const map = new Map<string, { unitId: number; subMeterId: number; subMeterCode: string | null; readings: number; firstDate: string; lastDate: string }>();
  for (const { fact, unitId } of rows) {
    if (fact.subMeterId === null) continue;
    const key = `${unitId}:${fact.subMeterId}`;
    const g = map.get(key);
    if (!g) map.set(key, { unitId, subMeterId: fact.subMeterId, subMeterCode: fact.subMeterCode ?? null, readings: 1, firstDate: fact.readingDate, lastDate: fact.readingDate });
    else {
      g.readings += 1;
      if (fact.readingDate < g.firstDate) g.firstDate = fact.readingDate;
      if (fact.readingDate > g.lastDate) g.lastDate = fact.readingDate;
    }
  }
  return [...map.values()];
}

describe('MeterChangeReadinessService — readiness asks billing\'s own rules', () => {
  // seven units covering every kind of unit
  const assignments: UnitAssignmentFact[] = [
    // 1: replaced mid-period, complete
    asg(1, 11, '2026-01-01', '2026-10-16', null, 1150),
    asg(1, 12, '2026-10-16', null, 5, null),
    // 2: replaced mid-period, the old meter's final reading was never recorded
    asg(2, 21, '2026-01-01', '2026-10-16', null, null),
    asg(2, 22, '2026-10-16', null, 5, null),
    // 3: one meter
    asg(3, 31, '2026-01-01', null, null, null),
    // 4: one assignment, readings of a second meter in the period
    asg(4, 41, '2026-01-01', null, null, null),
    // 5: replaced the day BEFORE the period, an old-meter reading stranded inside it
    asg(5, 51, '2026-01-01', '2026-09-30', null, 900),
    asg(5, 52, '2026-09-30', null, 4, null),
    // 6: two meters with unmeasured days between them
    asg(6, 61, '2026-01-01', '2026-10-10', null, 500),
    asg(6, 62, '2026-10-14', null, 3, null),
  ];
  const readings = [
    rdg(1, 11, '2026-10-01', 1000), rdg(1, 11, '2026-10-15', 1140), rdg(1, 12, '2026-10-16', 12), rdg(1, 12, '2026-10-31', 85),
    rdg(2, 21, '2026-10-01', 1000), rdg(2, 21, '2026-10-15', 1140), rdg(2, 22, '2026-10-16', 12), rdg(2, 22, '2026-10-31', 85),
    rdg(3, 31, '2026-10-02', 5), rdg(3, 31, '2026-10-30', 9), rdg(3, null, '2026-10-10', 7),
    rdg(4, 41, '2026-10-02', 5), rdg(4, 99, '2026-10-30', 9),
    rdg(5, 52, '2026-10-01', 9), rdg(5, 52, '2026-10-31', 59), rdg(5, 51, '2026-10-12', 99999),
    rdg(6, 61, '2026-10-01', 400), rdg(6, 62, '2026-10-20', 20),
    rdg(7, null, '2026-10-03', 5), // a unit with no assignment history and no meter link
  ];
  const UNITS = [1, 2, 3, 4, 5, 6, 7];

  let service: MeterChangeReadinessService;
  let assignmentLog: Call[];
  let readingLog: Call[];
  let readingQueries: { grouped: boolean; unitIds: number[] }[];

  beforeEach(async () => {
    assignmentLog = [];
    readingLog = [];
    readingQueries = [];
    // manager.query: the verified meter events of the chain (none in these scenarios), read through the repository's manager
    const assignmentsRepo = { createQueryBuilder: jest.fn(() => qb((ids) => assignments.filter((a) => ids.includes(a.unitId)).map(assignmentRow), assignmentLog)), manager: { query: jest.fn().mockResolvedValue([]) } };
    const readingsRepo = {
      createQueryBuilder: jest.fn(() =>
        qb((ids, grouped) => {
          readingQueries.push({ grouped, unitIds: ids });
          const mine = readings.filter((r) => ids.includes(r.unitId));
          return grouped ? groupRows(mine) : mine.map(readingRow);
        }, readingLog),
      ),
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        MeterChangeReadinessService,
        { provide: getRepositoryToken(MeterAssignment), useValue: assignmentsRepo },
        { provide: getRepositoryToken(MeterReading), useValue: readingsRepo },
      ],
    }).compile();
    service = moduleRef.get(MeterChangeReadinessService);
  });

  it('answers exactly what billing\'s rules answer, unit by unit (parity), and leaves unaffected units out', async () => {
    const verdicts = await service.evaluate(UNITS, PERIOD);

    for (const unitId of UNITS) {
      const expected = checkMeterChangeBilling(
        assignments.filter((a) => a.unitId === unitId),
        readings.filter((r) => r.unitId === unitId).map((r) => r.fact),
        PERIOD,
      );
      if (expected.kind === 'not_applicable') expect(verdicts.has(unitId)).toBe(false);
      else expect(verdicts.get(unitId)).toEqual(expected);
    }
    expect([...verdicts.keys()].sort()).toEqual([1, 2, 4, 5, 6]);
    expect(verdicts.get(1)).toEqual({ kind: 'ok', consumption: 230 });
    expect(verdicts.get(2)).toMatchObject({ kind: 'blocked', code: 'MISSING_FINAL_READING', subMeterId: 21 });
    expect(verdicts.get(4)).toMatchObject({ kind: 'blocked', code: 'MIXED_METER_READINGS' });
    expect(verdicts.get(5)).toMatchObject({ kind: 'blocked', code: 'MIXED_METER_READINGS' });
    expect(verdicts.get(6)).toMatchObject({ kind: 'blocked', code: 'UNMETERED_GAP' });
  });

  it('loads readings in full ONLY for units with a replacement in the period; every other unit costs one grouped count', async () => {
    await service.evaluate(UNITS, PERIOD);
    const full = readingQueries.filter((q) => !q.grouped);
    const grouped = readingQueries.filter((q) => q.grouped);
    expect(full).toHaveLength(1);
    expect(full[0].unitIds.sort()).toEqual([1, 2]); // the two units whose plan is a chain
    expect(grouped).toHaveLength(1);
    expect(grouped[0].unitIds.sort()).toEqual([3, 4, 5, 7]); // single-meter plans (a blocked plan needs no readings at all)
  });

  it('is read-only: only SELECT-style calls, on this period and these units', async () => {
    await service.evaluate(UNITS, PERIOD);
    const calls = [...assignmentLog, ...readingLog].map((c) => c.method);
    expect(calls.every((m) => ['leftJoin', 'select', 'addSelect', 'where', 'andWhere', 'orderBy', 'addOrderBy', 'groupBy', 'addGroupBy'].includes(m))).toBe(true);
    const between = readingLog.filter((c) => c.method === 'andWhere' && String(c.args[0]).includes('BETWEEN'));
    expect(between.length).toBeGreaterThan(0);
    for (const c of between) expect(c.args[1]).toEqual({ periodStart: '2026-10-01', periodEnd: '2026-10-31' });
  });

  it('asks nothing when there are no units', async () => {
    expect((await service.evaluate([], PERIOD)).size).toBe(0);
    expect(assignmentLog).toHaveLength(0);
    expect(readingLog).toHaveLength(0);
  });
});

// ── the property status ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

function qbCounts(rows: unknown[]) {
  return {
    select: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    groupBy: jest.fn().mockReturnThis(),
    getRawMany: jest.fn().mockResolvedValue(rows),
  };
}
const unitsQb = (units: Unit[]) => ({ where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(), getMany: jest.fn().mockResolvedValue(units) });
const unitOf = (id: number) => ({ id, unitNumber: `U${id}`, status: 'active' }) as unknown as Unit;

describe('BillingReadinessService.getReadiness — addendum item 13 (meter change)', () => {
  let service: BillingReadinessService;
  let evaluate: jest.Mock;
  let cycle: { periodStart: string; periodEnd: string; closed: boolean; versionId: number; masterId: number } | null;
  let mappedUnits: number[];
  let readingCounts: { unitId: number; count: string }[];
  let anomalies: { severity: string; count: string }[];

  const build = async () => {
    const units = [unitOf(1), unitOf(2), unitOf(3)];
    const propertiesRepo = { find: jest.fn().mockResolvedValue([{ id: 41, name: 'Tower', propertyCode: 'PRP-41', community: { id: 14, name: 'Community' } }]) };
    const unitsRepo = { createQueryBuilder: jest.fn().mockReturnValue(unitsQb(units)) };
    const subMetersRepo = { find: jest.fn().mockResolvedValue(mappedUnits.map((id) => ({ unit: { id }, subMeterCode: `SM-${id}` }))) };
    // the first readings query is the per-unit count, the second the anomaly count (the order evaluateProperty asks them in)
    const meterReadingsRepo = { createQueryBuilder: jest.fn().mockReturnValueOnce(qbCounts(readingCounts)).mockReturnValueOnce(qbCounts(anomalies)) };
    evaluate = jest.fn().mockResolvedValue(new Map<number, MeterChangeVerdict>());
    const moduleRef = await Test.createTestingModule({
      providers: [
        BillingReadinessService,
        { provide: getRepositoryToken(Property), useValue: propertiesRepo },
        { provide: getRepositoryToken(Unit), useValue: unitsRepo },
        { provide: getRepositoryToken(SubMeter), useValue: subMetersRepo },
        { provide: getRepositoryToken(MeterReading), useValue: meterReadingsRepo },
        { provide: getRepositoryToken(BillRun), useValue: { findOne: jest.fn() } },
        { provide: BillingCycleService, useValue: { getReadingPeriodForProperty: jest.fn().mockResolvedValue(cycle) } },
        { provide: TariffService, useValue: { resolveForUnits: jest.fn().mockResolvedValue(new Map(units.map((u) => [u.id, { id: 26 }]))) } },
        { provide: CustomerService, useValue: { findByUnitIds: jest.fn().mockResolvedValue(new Map()) } },
        { provide: MeterChangeReadinessService, useValue: { evaluate } },
        { provide: OpeningReadingService, useValue: { resolveForUnits: jest.fn().mockResolvedValue(new Map()) } },
      ],
    }).compile();
    service = moduleRef.get(BillingReadinessService);
  };

  beforeEach(() => {
    cycle = { periodStart: '2026-10-01', periodEnd: '2026-10-31', closed: true, versionId: 22, masterId: 9 };
    mappedUnits = [1, 2, 3];
    readingCounts = [{ unitId: 1, count: '4' }, { unitId: 2, count: '4' }, { unitId: 3, count: '4' }];
    anomalies = [];
  });

  const blocked = (code: 'MISSING_FINAL_READING' | 'MIXED_METER_READINGS' = 'MISSING_FINAL_READING'): MeterChangeVerdict => ({ kind: 'blocked', code, reason: 'meter SM-2 was taken off the unit.' });

  it('REGRESSION — properties with no meter-change problem keep exactly the status the confirmed rules give (READY), with a zero count', async () => {
    await build();
    const [item] = await service.getReadiness({});
    expect(item.status).toBe(BillingReadinessStatus.READY);
    expect(item.reasons).toEqual([]);
    expect(item.unitsWithMeterChangeIssues).toBe(0);
    expect(item.unitsMissingReading).toBe(0);
  });

  it('a mapped unit whose meter change billing would refuse makes the property NOT READY, with the new reason and the count', async () => {
    await build();
    evaluate.mockResolvedValue(new Map([[2, blocked()]]));
    const [item] = await service.getReadiness({});
    expect(item.status).toBe(BillingReadinessStatus.NOT_READY);
    expect(item.reasons).toEqual([BillingReadinessReason.METER_CHANGE_READINGS_INCOMPLETE]);
    expect(item.unitsWithMeterChangeIssues).toBe(1);
    expect(evaluate).toHaveBeenCalledWith([1, 2, 3], { start: '2026-10-01', end: '2026-10-31' });
  });

  it('mixed-meter readings count the same way (the same verdict, from the same rules)', async () => {
    await build();
    evaluate.mockResolvedValue(new Map([[1, blocked('MIXED_METER_READINGS')], [3, blocked('MIXED_METER_READINGS')]]));
    const [item] = await service.getReadiness({});
    expect(item.unitsWithMeterChangeIssues).toBe(2);
    expect(item.status).toBe(BillingReadinessStatus.NOT_READY);
  });

  it('a replacement billing CAN measure leaves the property READY', async () => {
    await build();
    evaluate.mockResolvedValue(new Map([[2, { kind: 'ok', consumption: 230 } as MeterChangeVerdict]]));
    const [item] = await service.getReadiness({});
    expect(item.status).toBe(BillingReadinessStatus.READY);
    expect(item.unitsWithMeterChangeIssues).toBe(0);
  });

  it('is judged only once the cycle has closed (its window is still open before that): the rules are not even asked', async () => {
    cycle = { ...cycle!, closed: false };
    await build();
    const [item] = await service.getReadiness({});
    expect(evaluate).not.toHaveBeenCalled();
    expect(item.reasons).toEqual([BillingReadinessReason.CYCLE_NOT_CLOSED]);
    expect(item.unitsWithMeterChangeIssues).toBe(0);
  });

  it('a unit that is not mapped, or has no reading at all, is never double-counted (it is already NOT READY for its own reason)', async () => {
    mappedUnits = [1, 2]; // unit 3 has no meter mapped
    readingCounts = [{ unitId: 1, count: '4' }]; // unit 2 sent nothing
    await build();
    evaluate.mockResolvedValue(new Map([[2, blocked()], [3, blocked()]]));
    const [item] = await service.getReadiness({});
    expect(evaluate).toHaveBeenCalledWith([1, 2], { start: '2026-10-01', end: '2026-10-31' }); // the unmapped unit is not asked about
    expect(item.unitsMissingMeterMapping).toBe(1);
    expect(item.unitsMissingReading).toBe(1);
    expect(item.unitsWithMeterChangeIssues).toBe(0);
    expect(item.reasons).toEqual([BillingReadinessReason.MISSING_METER_MAPPING, BillingReadinessReason.MISSING_READING]);
  });

  it('keeps the strict precedence: NOT READY from a meter change beats the ON HOLD of a low anomaly', async () => {
    anomalies = [{ severity: 'low', count: '1' }];
    await build();
    evaluate.mockResolvedValue(new Map([[2, blocked()]]));
    const [item] = await service.getReadiness({});
    expect(item.status).toBe(BillingReadinessStatus.NOT_READY);
    expect(item.reasons).toEqual([BillingReadinessReason.METER_CHANGE_READINGS_INCOMPLETE, BillingReadinessReason.MEDIUM_OR_LOW_ANOMALY]);
  });
});

// ── a past cycle (recovery / past billing overview) ──────────────────────────────────────────────────────────────────────────────────────

describe('BillingReadinessService.evaluateHistoricalCycle — addendum item 13', () => {
  const VERSION = { versionId: 16, masterId: 9, periodStart: '2026-09-25', periodEnd: '2026-09-30', effectiveFrom: '2026-09-25', deprecatedOn: '2026-09-28', ageDays: 16 };
  const units = [unitOf(2050), unitOf(2051), unitOf(2052)];
  let service: BillingReadinessService;
  let evaluate: jest.Mock;

  beforeEach(async () => {
    evaluate = jest.fn();
    const moduleRef = await Test.createTestingModule({
      providers: [
        BillingReadinessService,
        { provide: getRepositoryToken(Property), useValue: { findOne: jest.fn().mockResolvedValue({ id: 41, name: 'Tower', propertyCode: 'PRP-41', community: { id: 14 } }) } },
        { provide: getRepositoryToken(Unit), useValue: { createQueryBuilder: jest.fn().mockReturnValue(unitsQb(units)) } },
        { provide: getRepositoryToken(SubMeter), useValue: { find: jest.fn().mockResolvedValue(units.map((u) => ({ unit: u, subMeterCode: `SM-${u.id}` }))) } },
        // per-unit reading counts: 2050 has ONE reading (the old rule would refuse it), 2051 has three, 2052 has two
        { provide: getRepositoryToken(MeterReading), useValue: { createQueryBuilder: jest.fn().mockReturnValue(qbCounts([{ unitId: 2050, count: '1' }, { unitId: 2051, count: '3' }, { unitId: 2052, count: '2' }])) } },
        { provide: getRepositoryToken(BillRun), useValue: { findOne: jest.fn().mockResolvedValue(null) } },
        { provide: BillingCycleService, useValue: { getHistoricalVersionsForProperty: jest.fn().mockResolvedValue([VERSION]), getReadingPeriodForProperty: jest.fn().mockResolvedValue(null) } },
        { provide: TariffService, useValue: { resolveForUnitsAsOf: jest.fn().mockResolvedValue(new Map(units.map((u) => [u.id, { id: 26 }]))) } },
        { provide: CustomerService, useValue: { findByUnitIds: jest.fn().mockResolvedValue(new Map()), resolveCurrentCustomer: jest.fn().mockReturnValue({ currentCustomer: null }) } },
        { provide: MeterChangeReadinessService, useValue: { evaluate } },
        { provide: OpeningReadingService, useValue: { resolveForUnits: jest.fn().mockResolvedValue(new Map()) } },
      ],
    }).compile();
    service = moduleRef.get(BillingReadinessService);
  });

  it('REGRESSION — with no meter-change verdict, the original two-readings rule judges every unit as before', async () => {
    evaluate.mockResolvedValue(new Map());
    const result = await service.evaluateHistoricalCycle(41, 16);
    expect(result.units.map((u) => u.hasQualifyingReading)).toEqual([false, true, true]);
    expect(result.missingReadingMeterIds).toEqual(['SM-2050 (only 1 reading in this period — no opening reading to compute consumption)']);
    expect(result.blockingReasons.some((r) => /meter change/.test(r))).toBe(false);
  });

  it('a replaced unit billing can measure qualifies even with one reading (its other boundary is the recorded final / opening reading)', async () => {
    evaluate.mockResolvedValue(new Map([[2050, { kind: 'ok', consumption: 12 } as MeterChangeVerdict]]));
    const result = await service.evaluateHistoricalCycle(41, 16);
    expect(result.units.find((u) => u.unitId === 2050)?.hasQualifyingReading).toBe(true);
    expect(result.missingReadingMeterIds).toEqual([]);
    expect(result.eligibleForBilling).toBe(true);
  });

  it('a unit billing would refuse blocks the period with the reason, even though it has plenty of readings', async () => {
    evaluate.mockResolvedValue(new Map([[2051, { kind: 'blocked', code: 'MISSING_FINAL_READING', reason: 'meter SM-9 was taken off the unit on 2026-09-28 but its final reading was not recorded.' } as MeterChangeVerdict]]));
    const result = await service.evaluateHistoricalCycle(41, 16);
    expect(result.units.find((u) => u.unitId === 2051)?.hasQualifyingReading).toBe(false);
    expect(result.eligibleForBilling).toBe(false);
    const reason = result.blockingReasons.find((r) => /meter change/.test(r)) ?? '';
    expect(reason).toMatch(/1 unit\(s\) cannot be billed for this period because of a meter change or readings from more than one meter/);
    expect(reason).toContain('unit U2051: meter SM-9 was taken off the unit on 2026-09-28');
    // it is not also reported as "not enough readings"
    expect(result.missingReadingMeterIds.some((m) => m.startsWith('SM-2051'))).toBe(false);
  });

  it('asks about the units that have a meter mapped, for the cycle\'s own dates', async () => {
    evaluate.mockResolvedValue(new Map());
    await service.evaluateHistoricalCycle(41, 16);
    expect(evaluate).toHaveBeenCalledWith([2050, 2051, 2052], { start: '2026-09-25', end: '2026-09-30' });
  });
});
