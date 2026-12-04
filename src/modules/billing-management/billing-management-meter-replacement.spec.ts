import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { OpeningReadingService } from '../billing-readiness/opening-reading.service';
import { OpeningVerdict } from '../billing-readiness/opening-reading.rules';
import { BillingManagementService } from './billing-management.service';
import { Bill } from './entities/bill.entity';
import { BillLineItem } from './entities/bill-line-item.entity';
import { BillRun, BillRunStatus } from '../bill-run/entities/bill-run.entity';
import { Unit, UnitStatus } from '../unit/entities/unit.entity';
import { MeterReading } from '../sftp/entities/meter-reading.entity';
import { MeterAssignment } from '../meter/entities/meter-assignment.entity';
import { TariffTier } from '../tariff/entities/tariff-tier.entity';
import { TariffRateType } from '../tariff/entities/tariff-version.entity';
import { TariffService } from '../tariff/tariff.service';
import { CustomerService } from '../customer/customer.service';
import { AuditService } from '../../audit/audit.service';

/**
 * Bill generation across a meter replacement, end to end through BillingManagementService.generateBillsForBillRun (the ONLY entry point that
 * creates Bills — the same one for every unit, whatever its customer's billing type).
 *
 * The service code is real; only the repositories are stubbed, with query-builder stubs that behave like the database for the unit asked
 * about and record every call made, so the tests can prove (a) what a replaced unit is billed, (b) that a unit with one meter takes the
 * ORIGINAL query and gets the ORIGINAL answer, and (c) that billing never writes to the readings table.
 * The real SQL of the two new queries is exercised against MySQL by the throw-away-database check done alongside these tests.
 */

type QbCall = { method: string; args: unknown[] };
type Rows = { many?: unknown[]; raw?: unknown[] };

/**
 * A query-builder stub: remembers the unit it was asked about (`unitId` parameter) and answers with that unit's rows; logs every call into each
 * of `logs` (one shared log of everything, one log per query). `rowsFor` is told whether the query was GROUPED (the mixed-meter guard groups
 * the unit's readings by meter) so it can answer the way MySQL would.
 */
function recordingQb(rowsFor: (unitId: number, grouped: boolean) => Rows, logs: QbCall[][]) {
  const state: { unitId?: number; grouped: boolean } = { grouped: false };
  const qb: Record<string, jest.Mock> = {};
  const record = (call: QbCall) => logs.forEach((l) => l.push(call));
  const chained = (method: string) =>
    jest.fn((...args: unknown[]) => {
      record({ method, args });
      const params = args[1] as Record<string, unknown> | undefined;
      if ((method === 'where' || method === 'andWhere') && params && typeof params.unitId === 'number') state.unitId = params.unitId;
      if (method === 'groupBy') state.grouped = true;
      return qb;
    });
  for (const m of ['leftJoin', 'leftJoinAndSelect', 'select', 'addSelect', 'where', 'andWhere', 'orderBy', 'addOrderBy', 'groupBy', 'addGroupBy', 'update', 'delete', 'insert', 'softDelete', 'restore']) {
    qb[m] = chained(m);
  }
  qb.getMany = jest.fn(async () => {
    record({ method: 'getMany', args: [] });
    return rowsFor(state.unitId as number, state.grouped).many ?? [];
  });
  qb.getRawMany = jest.fn(async () => {
    record({ method: 'getRawMany', args: [] });
    return rowsFor(state.unitId as number, state.grouped).raw ?? [];
  });
  return qb;
}

/** What `GROUP BY sub_meter_id` over a unit's readings gives (rows with no meter link are left out, as the query's `sub_meter_id IS NOT NULL` does). */
function groupsOf(readings: { subMeterId: number | null; readingDate: string }[]) {
  const groups = new Map<number, { subMeterId: number; subMeterCode: string; readings: number; firstDate: string; lastDate: string }>();
  for (const r of readings) {
    if (r.subMeterId === null) continue;
    const g = groups.get(r.subMeterId);
    if (!g) groups.set(r.subMeterId, { subMeterId: r.subMeterId, subMeterCode: `SM-${r.subMeterId}`, readings: 1, firstDate: r.readingDate, lastDate: r.readingDate });
    else {
      g.readings += 1;
      if (r.readingDate < g.firstDate) g.firstDate = r.readingDate;
      if (r.readingDate > g.lastDate) g.lastDate = r.readingDate;
    }
  }
  return [...groups.values()];
}

const unitsQbStub = (units: Unit[]) => ({
  where: jest.fn().mockReturnThis(),
  andWhere: jest.fn().mockReturnThis(),
  getMany: jest.fn().mockResolvedValue(units),
});

const FLAT_TARIFF = { id: 26, rateType: TariffRateType.FLAT, flatRate: '0.50', billingServiceFee: '0', vat: '0', vatApplicableFees: [] } as any;

const unit = (id: number) => ({ id, status: UnitStatus.ACTIVE }) as unknown as Unit;

const BILL_RUN = {
  id: 801,
  propertyId: 41,
  cycleMasterId: 9,
  cycleVersionId: 22,
  cyclePeriodStart: '2026-10-01',
  cyclePeriodEnd: '2026-10-31',
  billIssueDate: '2026-11-03',
  billDueDate: '2026-11-24',
  status: BillRunStatus.APPROVED,
  tariffResolutionDate: null,
} as unknown as BillRun;

// ── row builders: what the database hands back to the two new queries ──────────────────────────────────────────────────────────────────────
let rowId = 0;
const asg = (subMeterId: number, from: string, to: string | null, initial: number | null, final: number | null) => ({
  id: ++rowId,
  subMeterId,
  subMeterCode: `SM-${subMeterId}`,
  effectiveFrom: from,
  effectiveTo: to,
  initialReading: initial === null ? null : initial.toFixed(4),
  finalReading: final === null ? null : final.toFixed(4),
});
const rdg = (subMeterId: number | null, date: string, value: number | null, approvalStatus = 'approved') => ({
  id: ++rowId,
  subMeterId,
  readingDate: date,
  readingValue: value === null ? null : value.toFixed(4),
  approvalStatus,
});
/** What the ORIGINAL single-meter query sees: every reading of the unit in the period, newest first, whichever meter sent it. */
const legacyRows = (raw: ReturnType<typeof rdg>[]) =>
  [...raw].sort((a, b) => (a.readingDate < b.readingDate ? 1 : a.readingDate > b.readingDate ? -1 : 0)).map((r) => ({ readingValue: r.readingValue }));

interface Scenario {
  assignments: ReturnType<typeof asg>[];
  readings: ReturnType<typeof rdg>[];
  /** What the shared opening rules answer for the unit's single reading (opening-reading.rules.ts); absent = the unit is not judged by them. */
  verdict?: OpeningVerdict;
}

describe('BillingManagementService — bills across a mid-cycle meter replacement', () => {
  let service: BillingManagementService;
  let scenarios: Map<number, Scenario>;
  let readingsLog: QbCall[];
  /** One entry per readings query that ran (each a list of the calls it made): lets a test tell the original query from the guard's. */
  let readingsQueries: QbCall[][];
  /** the unit ids the shared opening rules were asked about (a unit with a meter change, or two or more readings, must never be among them) */
  let openingAsked: number[];
  let assignmentsLog: QbCall[];
  let readingsRepo: Record<string, jest.Mock>;
  let savedBills: any[];
  let savedLineItems: any[];
  let savedEntities: unknown[];
  let customerService: { findByUnitId: jest.Mock; resolveCurrentCustomer: jest.Mock };
  let tariffService: { resolveForUnits: jest.Mock; resolveForUnitsAsOf: jest.Mock };
  let billRunsRepo: { findOne: jest.Mock };
  let unitsRepo: { createQueryBuilder: jest.Mock };
  let logSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;

  async function build(units: number[], billRun: BillRun = BILL_RUN) {
    readingsLog = [];
    readingsQueries = [];
    assignmentsLog = [];
    savedBills = [];
    savedLineItems = [];
    savedEntities = [];
    openingAsked = [];
    readingsRepo = {
      createQueryBuilder: jest.fn(() =>
        (() => {
          const own: QbCall[] = [];
          readingsQueries.push(own);
          return recordingQb(
            (id, grouped) => {
              const rows = scenarios.get(id)?.readings ?? [];
              return { many: legacyRows(rows), raw: grouped ? groupsOf(rows) : rows };
            },
            [readingsLog, own],
          );
        })(),
      ),
      save: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      insert: jest.fn(),
      softDelete: jest.fn(),
      remove: jest.fn(),
      upsert: jest.fn(),
      query: jest.fn(),
    };
    const assignmentsRepo = {
      createQueryBuilder: jest.fn(() => recordingQb((id) => ({ raw: scenarios.get(id)?.assignments ?? [] }), [assignmentsLog])),
    };
    billRunsRepo = { findOne: jest.fn().mockResolvedValue(billRun) };
    unitsRepo = { createQueryBuilder: jest.fn().mockReturnValue(unitsQbStub(units.map(unit))) };
    tariffService = {
      resolveForUnits: jest.fn().mockResolvedValue(new Map(units.map((id) => [id, FLAT_TARIFF]))),
      resolveForUnitsAsOf: jest.fn().mockResolvedValue(new Map(units.map((id) => [id, FLAT_TARIFF]))),
    };
    customerService = {
      findByUnitId: jest.fn().mockResolvedValue([{ id: 68 }]),
      resolveCurrentCustomer: jest.fn().mockImplementation((customers: { id: number }[]) => ({ currentCustomer: customers[0] })),
    };
    let nextBillId = 9000;
    const manager = {
      createQueryBuilder: jest.fn().mockReturnValue({ setLock: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(), getOne: jest.fn().mockResolvedValue(null) }),
      create: jest.fn().mockImplementation((_entity, data) => ({ ...data })),
      save: jest.fn().mockImplementation((entity, data) => {
        savedEntities.push(entity);
        if (entity === Bill) {
          const saved = { id: ++nextBillId, ...data };
          savedBills.push(saved);
          return Promise.resolve(saved);
        }
        if (entity === BillLineItem) savedLineItems.push(...(Array.isArray(data) ? data : [data]));
        return Promise.resolve(data);
      }),
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        BillingManagementService,
        { provide: getRepositoryToken(Bill), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: getRepositoryToken(BillLineItem), useValue: { find: jest.fn() } },
        { provide: getRepositoryToken(BillRun), useValue: billRunsRepo },
        { provide: getRepositoryToken(Unit), useValue: unitsRepo },
        { provide: getRepositoryToken(MeterReading), useValue: readingsRepo },
        { provide: getRepositoryToken(MeterAssignment), useValue: assignmentsRepo },
        {
          provide: OpeningReadingService,
          useValue: {
            resolveForUnits: jest.fn(async (ids: number[]) => {
              openingAsked.push(...ids);
              return new Map(ids.filter((id) => scenarios.get(id)?.verdict).map((id) => [id, scenarios.get(id)!.verdict!]));
            }),
          },
        },
        { provide: getRepositoryToken(TariffTier), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: TariffService, useValue: tariffService },
        { provide: CustomerService, useValue: customerService },
        { provide: AuditService, useValue: { record: jest.fn().mockResolvedValue(undefined) } },
        // query: the verified meter events (none here) are read through the data source
        { provide: DataSource, useValue: { transaction: jest.fn().mockImplementation((cb: (m: unknown) => Promise<unknown>) => cb(manager)), query: jest.fn().mockResolvedValue([]) } },
      ],
    }).compile();
    service = moduleRef.get(BillingManagementService);
  }

  const billOf = (unitId: number) => savedBills.find((b) => b.unitId === unitId);
  const failureOf = (result: { failed: { unitId: number; reason: string }[] }, unitId: number) => result.failed.find((f) => f.unitId === unitId);

  beforeEach(() => {
    scenarios = new Map();
    logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  // ── the replaced unit ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Meter 11 until 16 Oct (final reading 1150), meter 12 from 16 Oct (opening reading 5). */
  const replacedMidPeriod = (): Scenario => ({
    assignments: [asg(11, '2026-01-01', '2026-10-16', null, 1150), asg(12, '2026-10-16', null, 5, null)],
    readings: [
      rdg(11, '2026-10-01', 1000),
      rdg(11, '2026-10-08', 1060),
      rdg(11, '2026-10-15', 1140),
      rdg(12, '2026-10-16', 12),
      rdg(12, '2026-10-20', 40),
      rdg(12, '2026-10-31', 85),
    ],
  });

  it('bills a unit whose meter was replaced mid-period: (old final - period opening) + (period closing - new opening reading)', async () => {
    scenarios.set(1001, replacedMidPeriod());
    await build([1001]);
    const result = await service.generateBillsForBillRun(801, 5);

    expect(result.failed).toEqual([]);
    expect(result.generated).toHaveLength(1);
    // (1150 - 1000) + (85 - 5) = 230 kWh at 0.50
    expect(billOf(1001)).toMatchObject({ consumptionKwh: '230.0000', subtotal: '115.00', totalDue: '115.00', unitId: 1001, status: 'issued' });
  });

  it('BEFORE/AFTER on the very same readings: no replacement on record -> blocked (never the -915 subtraction); with the replacement recorded it is billed', async () => {
    const scenario = replacedMidPeriod();

    // before: no assignment history for the unit. The original path would have computed newest (85) minus oldest (1000) = -915 and blocked it as
    // "negative" (or, with a higher new register, billed a silently wrong figure); the mixed-meter guard now refuses first and names both meters.
    scenarios.set(1001, { assignments: [], readings: scenario.readings });
    await build([1001]);
    const before = await service.generateBillsForBillRun(801);
    expect(before.generated).toHaveLength(0);
    expect(failureOf(before, 1001)?.reason).toMatch(/readings from more than one meter/);
    expect(failureOf(before, 1001)?.reason).toContain('SM-11');
    expect(failureOf(before, 1001)?.reason).toContain('SM-12');
    expect(readingsQueries.some((q) => q.some((c) => c.method === 'getMany'))).toBe(false); // the subtraction was never attempted

    // after: the same readings with the replacement on record
    scenarios.set(1001, scenario);
    await build([1001]);
    const after = await service.generateBillsForBillRun(801);
    expect(after.failed).toEqual([]);
    expect(billOf(1001).consumptionKwh).toBe('230.0000');
  });

  it('a replacement on the FIRST day bills the new meter from its recorded opening reading', async () => {
    scenarios.set(1005, {
      assignments: [asg(31, '2026-01-01', '2026-10-01', null, 900), asg(32, '2026-10-01', null, 4, null)],
      readings: [rdg(32, '2026-10-01', 9), rdg(32, '2026-10-31', 54)],
    });
    await build([1005]);
    const result = await service.generateBillsForBillRun(801);
    expect(result.failed).toEqual([]);
    expect(billOf(1005).consumptionKwh).toBe('50.0000'); // 54 - 4
  });

  it('a replacement on the LAST day bills the old meter up to its final reading plus the new meter\'s one day', async () => {
    scenarios.set(1006, {
      assignments: [asg(41, '2026-01-01', '2026-10-31', null, 1150), asg(42, '2026-10-31', null, 5, null)],
      readings: [rdg(41, '2026-10-01', 1000), rdg(41, '2026-10-30', 1140), rdg(42, '2026-10-31', 8)],
    });
    await build([1006]);
    const result = await service.generateBillsForBillRun(801);
    expect(result.failed).toEqual([]);
    expect(billOf(1006).consumptionKwh).toBe('153.0000'); // (1150 - 1000) + (8 - 5)
  });

  it('same-day replacement of a meter that was itself fitted that day measures nothing for the in-between meter', async () => {
    scenarios.set(1007, {
      assignments: [asg(51, '2026-01-01', '2026-10-12', null, 1100), asg(52, '2026-10-12', '2026-10-12', null, null), asg(53, '2026-10-12', null, 9, null)],
      readings: [rdg(51, '2026-10-01', 1000), rdg(51, '2026-10-11', 1090), rdg(53, '2026-10-13', 12), rdg(53, '2026-10-31', 59)],
    });
    await build([1007]);
    const result = await service.generateBillsForBillRun(801);
    expect(result.failed).toEqual([]);
    expect(billOf(1007).consumptionKwh).toBe('150.0000'); // (1100 - 1000) + (59 - 9)
  });

  it('late-arriving readings: the rows may come back in any order and for any arrival sequence — same bill', async () => {
    const scenario = replacedMidPeriod();
    scenarios.set(1001, { assignments: scenario.assignments, readings: [...scenario.readings].reverse() });
    await build([1001]);
    await service.generateBillsForBillRun(801);
    const reversed = billOf(1001).consumptionKwh;

    scenarios.set(1001, { assignments: scenario.assignments, readings: [scenario.readings[3], scenario.readings[0], scenario.readings[5], scenario.readings[1], scenario.readings[4], scenario.readings[2]] });
    await build([1001]);
    await service.generateBillsForBillRun(801);

    expect(reversed).toBe('230.0000');
    expect(billOf(1001).consumptionKwh).toBe('230.0000');
  });

  it('stray readings (old meter dated after it was taken off; a meter outside the chain) never reach the bill, and are logged', async () => {
    const scenario = replacedMidPeriod();
    scenarios.set(1001, { assignments: scenario.assignments, readings: [...scenario.readings, rdg(11, '2026-10-25', 99999), rdg(null, '2026-10-05', 1)] });
    await build([1001]);
    const result = await service.generateBillsForBillRun(801);
    expect(result.failed).toEqual([]);
    expect(billOf(1001).consumptionKwh).toBe('230.0000');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/Unit 1001: 2 reading\(s\) .* were left out/));
  });

  it('duplicate readings: an identical duplicate is harmless; a conflicting one blocks the unit with the reason', async () => {
    const scenario = replacedMidPeriod();
    scenarios.set(1001, { assignments: scenario.assignments, readings: [...scenario.readings, rdg(12, '2026-10-31', 85)] });
    scenarios.set(1002, { assignments: scenario.assignments, readings: [...scenario.readings, rdg(12, '2026-10-31', 90)] });
    await build([1001, 1002]);
    const result = await service.generateBillsForBillRun(801);

    expect(billOf(1001).consumptionKwh).toBe('230.0000');
    expect(billOf(1002)).toBeUndefined();
    expect(failureOf(result, 1002)?.reason).toMatch(/conflicting readings for 2026-10-31/);
  });

  it('a rejected reading is not used as a boundary; the previous valid reading is', async () => {
    const scenario = replacedMidPeriod();
    scenario.readings[5] = rdg(12, '2026-10-31', 85, 'rejected');
    scenarios.set(1001, scenario);
    await build([1001]);
    await service.generateBillsForBillRun(801);
    expect(billOf(1001).consumptionKwh).toBe('185.0000'); // 150 + (40 - 5)
  });

  // ── a boundary reading that is missing or wrong blocks THAT unit only, with the reason ────────────────────────────────────────────────────
  it('blocks a replaced unit whose final reading was never recorded — with an actionable reason — while every other unit is still billed', async () => {
    scenarios.set(1001, replacedMidPeriod());
    scenarios.set(1003, { assignments: [asg(11, '2026-01-01', '2026-10-16', null, null), asg(12, '2026-10-16', null, 5, null)], readings: replacedMidPeriod().readings });
    scenarios.set(1002, { assignments: [asg(21, '2026-01-01', null, null, null)], readings: [rdg(21, '2026-10-02', 500), rdg(21, '2026-10-30', 560)] });
    await build([1001, 1003, 1002]);
    const result = await service.generateBillsForBillRun(801);

    expect(result.generated).toHaveLength(2);
    expect(billOf(1003)).toBeUndefined(); // no bill, no line items, nothing saved for it
    const reason = failureOf(result, 1003)?.reason ?? '';
    expect(reason).toContain('unit 1003');
    expect(reason).toContain('2026-10-01 to 2026-10-31');
    expect(reason).toMatch(/final reading was not recorded/);
    expect(reason).toMatch(/blocked, not billed/);
    expect(reason).toMatch(/Once it is corrected, use "Generate missing bills" on the bill run/);
    expect(billOf(1001).consumptionKwh).toBe('230.0000');
    expect(billOf(1002).consumptionKwh).toBe('60.0000');
  });

  it('blocks a unit with unmeasured days between two meters, and one whose replacement reading contradicts the meter\'s own readings', async () => {
    scenarios.set(1008, {
      assignments: [asg(61, '2026-01-01', '2026-10-10', null, 500), asg(62, '2026-10-14', null, 3, null)],
      readings: [rdg(61, '2026-10-01', 400), rdg(62, '2026-10-20', 20), rdg(62, '2026-10-31', 40)],
    });
    scenarios.set(1009, {
      assignments: [asg(71, '2026-01-01', '2026-10-16', null, 1100), asg(72, '2026-10-16', null, 5, null)],
      // meter 71 already read 1140, more than the final reading recorded for it (1100): the counter would have gone backwards
      readings: [rdg(71, '2026-10-01', 1000), rdg(71, '2026-10-15', 1140), rdg(72, '2026-10-16', 12), rdg(72, '2026-10-31', 85)],
    });
    await build([1008, 1009]);
    const result = await service.generateBillsForBillRun(801);

    expect(result.generated).toHaveLength(0);
    expect(failureOf(result, 1008)?.reason).toMatch(/never measured/);
    expect(failureOf(result, 1009)?.reason).toMatch(/contradict/);
  });

  // ── regression: a unit with ONE meter is untouched ────────────────────────────────────────────────────────────────────────────────────────
  it('REGRESSION — a unit with one meter takes the ORIGINAL query and gets the ORIGINAL answer (newest minus oldest)', async () => {
    scenarios.set(1002, { assignments: [asg(21, '2026-01-01', null, null, null)], readings: [rdg(21, '2026-10-02', 500), rdg(21, '2026-10-15', 530), rdg(21, '2026-10-30', 560)] });
    await build([1002]);
    const result = await service.generateBillsForBillRun(801);

    expect(result.failed).toEqual([]);
    expect(billOf(1002).consumptionKwh).toBe('60.0000'); // 560 - 500, exactly as before
    // two readings queries ran: the mixed-meter guard (grouped, select-only) and then the ORIGINAL one, untouched
    expect(readingsQueries).toHaveLength(2);
    const original = readingsQueries.find((q) => q.some((c) => c.method === 'getMany')) ?? [];
    // this unit, BETWEEN the period, APPROVED readings with a value only (a pending or rejected reading never enters a bill), newest first, entities — with the meter joined so its verified events are found
    expect(original.map((c) => c.method)).toEqual(['leftJoinAndSelect', 'where', 'andWhere', 'andWhere', 'andWhere', 'orderBy', 'getMany']);
    expect(original.filter((c) => c.method === 'andWhere').map((c) => c.args[0])).toEqual(['r.reading_date BETWEEN :periodStart AND :periodEnd', 'r.approval_status = :approved', 'r.reading_value IS NOT NULL']);
    expect(original.find((c) => c.args[0] === 'r.approval_status = :approved')?.args[1]).toEqual({ approved: 'approved' });
    expect(original.find((c) => c.method === 'orderBy')?.args).toEqual(['r.reading_date', 'DESC']);
    expect(original.find((c) => c.method === 'andWhere')?.args).toEqual(['r.reading_date BETWEEN :periodStart AND :periodEnd', { periodStart: '2026-10-01', periodEnd: '2026-10-31' }]);
    const guard = readingsQueries.find((q) => q.some((c) => c.method === 'groupBy')) ?? [];
    expect(guard.some((c) => ['update', 'delete', 'insert', 'softDelete', 'restore'].includes(c.method))).toBe(false);
    expect(guard.find((c) => c.method === 'where')?.args).toEqual(['r.unit_id = :unitId', { unitId: 1002 }]); // the same rows the original query reads
  });

  it('GUARD — a unit with one assignment whose period readings come from TWO meters is blocked (not billed across two registers); one meter plus a meter-less row is fine', async () => {
    // one assignment, a second meter's readings in the period
    scenarios.set(4001, { assignments: [asg(101, '2026-01-01', null, null, null)], readings: [rdg(101, '2026-10-02', 500), rdg(101, '2026-10-15', 530), rdg(102, '2026-10-20', 7), rdg(102, '2026-10-30', 27)] });
    // replaced the day before the period, an old-meter reading stranded inside it
    scenarios.set(4002, { assignments: [asg(111, '2026-01-01', '2026-09-30', null, 900), asg(112, '2026-09-30', null, 4, null)], readings: [rdg(112, '2026-10-01', 9), rdg(112, '2026-10-31', 59), rdg(111, '2026-10-12', 99999)] });
    // no assignment history at all (legacy rows), two meters
    scenarios.set(4003, { assignments: [], readings: [rdg(121, '2026-10-03', 10), rdg(122, '2026-10-29', 25)] });
    // one meter, plus a reading with no meter link: not a second meter
    scenarios.set(4004, { assignments: [asg(131, '2026-01-01', null, null, null)], readings: [rdg(131, '2026-10-02', 500), rdg(null, '2026-10-10', 510), rdg(131, '2026-10-30', 560)] });
    await build([4001, 4002, 4003, 4004]);
    const result = await service.generateBillsForBillRun(801);

    expect(result.generated).toHaveLength(1);
    expect(billOf(4004).consumptionKwh).toBe('60.0000'); // unchanged: 560 - 500
    for (const id of [4001, 4002, 4003]) {
      expect(billOf(id)).toBeUndefined();
      const reason = failureOf(result, id)?.reason ?? '';
      expect(reason).toContain(`unit ${id}`);
      expect(reason).toMatch(/readings from more than one meter/);
      expect(reason).toMatch(/blocked, not billed/);
      expect(reason).toMatch(/Record the meter replacement, or correct which meter these readings belong to/);
      expect(reason).toMatch(/Generate missing bills/);
    }
    expect(failureOf(result, 4001)?.reason).toMatch(/SM-101 \(2 readings, 2026-10-02 to 2026-10-15\) and meter SM-102 \(2 readings, 2026-10-20 to 2026-10-30\)/);
    // the original calculation never ran for a blocked unit: only unit 4004 reached it
    expect(readingsQueries.filter((q) => q.some((c) => c.method === 'getMany'))).toHaveLength(1);
  });

  it('REGRESSION — units with no assignment history, one meter, or a replacement entirely outside the period give the same kWh as the original formula', async () => {
    const cases: [number, Scenario, string][] = [
      [2001, { assignments: [], readings: [rdg(81, '2026-10-03', 10), rdg(81, '2026-10-29', 25)] }, '15.0000'],
      [2002, { assignments: [asg(82, '2026-01-01', null, null, null)], readings: [rdg(82, '2026-10-01', 7), rdg(82, '2026-10-31', 107)] }, '100.0000'],
      // replaced the day BEFORE the period: the period holds only the new meter
      [2003, { assignments: [asg(83, '2026-01-01', '2026-09-30', null, 900), asg(84, '2026-09-30', null, 4, null)], readings: [rdg(84, '2026-10-01', 9), rdg(84, '2026-10-31', 59)] }, '50.0000'],
      // replaced the day AFTER the period: the period holds only the old meter
      [2004, { assignments: [asg(85, '2026-01-01', '2026-11-01', null, 900), asg(86, '2026-11-01', null, 4, null)], readings: [rdg(85, '2026-10-01', 800), rdg(85, '2026-10-31', 880)] }, '80.0000'],
      // first meter fitted mid-period after an old gap: not a replacement
      [2005, { assignments: [asg(87, '2026-01-01', '2026-08-10', null, 300), asg(88, '2026-10-12', null, 3, null)], readings: [rdg(88, '2026-10-12', 5), rdg(88, '2026-10-31', 45)] }, '40.0000'],
      // a meter taken off mid-period with nothing taking over: one assignment in the period
      [2006, { assignments: [asg(89, '2026-01-01', '2026-10-20', null, 999)], readings: [rdg(89, '2026-10-01', 100), rdg(89, '2026-10-19', 130)] }, '30.0000'],
    ];
    cases.forEach(([id, scenario]) => scenarios.set(id, scenario));
    await build(cases.map(([id]) => id));
    const result = await service.generateBillsForBillRun(801);

    expect(result.failed).toEqual([]);
    for (const [id, , expected] of cases) expect(billOf(id).consumptionKwh).toBe(expected);
    // every one of them went down the original reading query (one each) and none down the replacement one (a raw, ungrouped readings query)
    expect(readingsQueries.filter((q) => q.some((c) => c.method === 'getMany'))).toHaveLength(cases.length);
    expect(readingsQueries.some((q) => q.some((c) => c.method === 'getRawMany') && !q.some((c) => c.method === 'groupBy'))).toBe(false);
  });

  it('REGRESSION — the original guards still answer for a one-meter unit: negative is blocked, a single reading is "no qualifying reading"', async () => {
    scenarios.set(2101, { assignments: [asg(91, '2026-01-01', null, null, null)], readings: [rdg(91, '2026-10-02', 500), rdg(91, '2026-10-30', 400)] });
    scenarios.set(2102, { assignments: [asg(92, '2026-01-01', null, null, null)], readings: [rdg(92, '2026-10-02', 500)] });
    scenarios.set(2103, { assignments: [asg(93, '2026-01-01', null, null, null)], readings: [] });
    await build([2101, 2102, 2103]);
    const result = await service.generateBillsForBillRun(801);

    expect(failureOf(result, 2101)?.reason).toBe('Negative consumption (-100 kWh) for unit 2101 — blocked, not billed as zero');
    expect(failureOf(result, 2102)?.reason).toBe('No qualifying meter reading found for unit 2102 in this billing period');
    expect(failureOf(result, 2103)?.reason).toBe('No qualifying meter reading found for unit 2103 in this billing period');
  });

  // ── a single reading in the period: billed from the opening the shared rules find, or refused for manual review; a replaced meter is measured by its own rules, unchanged ──
  const ONE_METER = (subMeter: number, over: Partial<Scenario> = {}): Scenario => ({
    assignments: [asg(subMeter, '2026-01-01', null, null, null)],
    readings: [rdg(subMeter, '2026-10-20', 560)],
    ...over,
  });

  it('SINGLE READING — a one-meter unit is billed from that reading and the opening the shared rules find: closing - opening, nothing else changes', async () => {
    scenarios.set(2201, ONE_METER(94, { verdict: { kind: 'opening', value: 500, date: '2026-09-30', source: 'previous_reading' } }));
    await build([2201]);
    const result = await service.generateBillsForBillRun(801);

    expect(result.failed).toEqual([]);
    expect(billOf(2201).consumptionKwh).toBe('60.0000'); // 560 - 500
    // the ORIGINAL query still ran first, untouched; the opening rules were asked after it, and only because the period held a single reading
    const original = readingsQueries.find((q) => q.some((c) => c.method === 'getMany')) ?? [];
    expect(original.map((c) => c.method)).toEqual(['leftJoinAndSelect', 'where', 'andWhere', 'andWhere', 'andWhere', 'orderBy', 'getMany']); // approved readings with a value only, the meter joined
    expect(openingAsked).toEqual([2201]);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringMatching(/Unit 2201: one reading in 2026-10-01 to 2026-10-31 \(560\); opening taken from the previous valid reading of the same meter dated 2026-09-30 \(500\) = 60 kWh/),
    );
  });

  it('SINGLE READING — a first-ever reading is billed from the VERIFIED commissioning baseline, and the log says where the opening came from', async () => {
    scenarios.set(2202, ONE_METER(95, { verdict: { kind: 'opening', value: 100, date: '2026-10-03', source: 'commissioning_baseline' } }));
    await build([2202]);
    const result = await service.generateBillsForBillRun(801);

    expect(result.failed).toEqual([]);
    expect(billOf(2202).consumptionKwh).toBe('460.0000'); // 560 - 100
    expect(logSpy).toHaveBeenCalledWith(expect.stringMatching(/opening taken from the verified commissioning baseline of the meter assignment dated 2026-10-03 \(100\)/));
  });

  it('SINGLE READING — anything the rules cannot vouch for (long gap, missing / unverified baseline, assignment change) is "Manual review required": not billed, never estimated', async () => {
    scenarios.set(2301, ONE_METER(96, { verdict: { kind: 'review', code: 'GAP_EXCEEDS_CYCLE', reason: 'the previous valid reading of meter SM-96 is dated 2026-06-20, before the start of the preceding billing window (2026-09-01)' } }));
    scenarios.set(2302, ONE_METER(97, { verdict: { kind: 'review', code: 'NO_OPENING', reason: 'meter SM-97 has no earlier valid reading to open from and no commissioning baseline recorded on its assignment' } }));
    scenarios.set(2303, ONE_METER(98, { verdict: { kind: 'review', code: 'BASELINE_UNVERIFIED', reason: 'the baseline reading 100 of meter SM-98 is not backed by an audit record of who recorded it and when' } }));
    await build([2301, 2302, 2303]);
    const result = await service.generateBillsForBillRun(801);

    expect(result.generated).toHaveLength(0);
    for (const [id, code] of [[2301, 'GAP_EXCEEDS_CYCLE'], [2302, 'NO_OPENING'], [2303, 'BASELINE_UNVERIFIED']] as const) {
      expect(billOf(id)).toBeUndefined();
      const reason = failureOf(result, id)?.reason ?? '';
      expect(reason).toContain(`Manual review required (${code}) for unit ${id}, 2026-10-01 to 2026-10-31 — not billed automatically:`);
      expect(reason).toMatch(/Generate missing bills/);
    }
  });

  it('SINGLE READING — a reading that is not accepted, or has no value, is refused with the usual reason and the opening rules are not even asked', async () => {
    scenarios.set(2304, ONE_METER(99, { readings: [rdg(99, '2026-10-20', null)] }));
    await build([2304]);
    const result = await service.generateBillsForBillRun(801);

    expect(failureOf(result, 2304)?.reason).toBe('No qualifying meter reading found for unit 2304 in this billing period');
    expect(openingAsked).toEqual([]);
  });

  it('SINGLE READING — below the opening is blocked as negative consumption, never billed as zero', async () => {
    scenarios.set(2401, ONE_METER(90, { readings: [rdg(90, '2026-10-20', 480)], verdict: { kind: 'opening', value: 500, date: '2026-09-30', source: 'previous_reading' } }));
    await build([2401]);
    const result = await service.generateBillsForBillRun(801);

    expect(failureOf(result, 2401)?.reason).toBe('Negative consumption (-20 kWh) for unit 2401 — blocked, not billed as zero');
  });

  it('METER REPLACEMENT UNCHANGED: a unit replaced mid-period is measured meter by meter exactly as before and the opening rules are never asked about it', async () => {
    scenarios.set(1001, { ...replacedMidPeriod(), verdict: { kind: 'opening', value: 1, date: '2026-09-30', source: 'previous_reading' } }); // an "opening" exists — and must be ignored
    await build([1001]);
    const result = await service.generateBillsForBillRun(801);

    expect(result.failed).toEqual([]);
    expect(billOf(1001).consumptionKwh).toBe('230.0000');
    expect(openingAsked).toEqual([]);
  });

  it('EXISTING CONSUMPTION UNCHANGED: two or more readings in the period are billed newest minus oldest and the opening rules are never asked', async () => {
    scenarios.set(2501, { assignments: [asg(91, '2026-01-01', null, null, null)], readings: [rdg(91, '2026-10-02', 500), rdg(91, '2026-10-30', 560)], verdict: { kind: 'opening', value: 1, date: '2026-09-30', source: 'previous_reading' } });
    await build([2501]);
    const result = await service.generateBillsForBillRun(801);

    expect(result.failed).toEqual([]);
    expect(billOf(2501).consumptionKwh).toBe('60.0000'); // 560 - 500, not 560 - 1
    expect(openingAsked).toEqual([]);
  });

  // ── one calculation for every kind of billing ─────────────────────────────────────────────────────────────────────────────────────────────
  it('consolidated and per-unit billing customers get the same calculation: a customer\'s billing type never reaches consumption', async () => {
    scenarios.set(3001, replacedMidPeriod());
    scenarios.set(3002, replacedMidPeriod());
    await build([3001, 3002]);
    const customers: Record<number, unknown> = {
      3001: { id: 68, propertyBilling: [{ propertyId: 41, billingType: 'Consolidated' }] },
      3002: { id: 69, propertyBilling: [{ propertyId: 41, billingType: 'Per Unit' }] },
    };
    customerService.findByUnitId.mockImplementation(async (unitId: number) => [customers[unitId]]);
    const result = await service.generateBillsForBillRun(801);

    expect(result.failed).toEqual([]);
    expect(billOf(3001).customerId).toBe(68);
    expect(billOf(3002).customerId).toBe(69);
    expect(billOf(3001).consumptionKwh).toBe('230.0000');
    expect(billOf(3002).consumptionKwh).toBe('230.0000');
    expect(billOf(3001).totalDue).toBe(billOf(3002).totalDue);
  });

  it('a recovery bill run (tariff as of an earlier date) uses the same consumption calculation for a replaced unit', async () => {
    scenarios.set(1001, replacedMidPeriod());
    await build([1001], { ...BILL_RUN, id: 802, tariffResolutionDate: '2026-10-01' } as unknown as BillRun);
    const result = await service.generateBillsForBillRun(802);
    expect(tariffService.resolveForUnitsAsOf).toHaveBeenCalledWith([1001], '2026-10-01');
    expect(result.failed).toEqual([]);
    expect(billOf(1001).consumptionKwh).toBe('230.0000');
  });

  it('the charge line carries the summed kWh, and the log says how each meter contributed (the audit trail of a replacement bill)', async () => {
    scenarios.set(1001, replacedMidPeriod());
    await build([1001]);
    await service.generateBillsForBillRun(801);
    const consumptionLine = savedLineItems.find((li) => li.lineType === 'consumption_charge');
    expect(consumptionLine).toMatchObject({ quantity: '230.0000', amount: '115.00', description: 'Consumption Charge (230.00 kWh)' });
    expect(billOf(1001).tariffRateSnapshot).toBe('0.5000');
    expect(logSpy).toHaveBeenCalledWith(expect.stringMatching(/Unit 1001 had a meter change .* measured per meter: SM-11: 1000 \(reading\) to 1150 \(final reading\) = 150 \+ SM-12: 5 \(initial reading\) to 85 \(reading\) = 80 = 230 kWh/));
  });

  // ── readings are preserved ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  it('billing never writes to, updates or deletes a reading: only SELECT queries on the readings and assignments tables, only Bills and lines saved', async () => {
    scenarios.set(1001, replacedMidPeriod());
    scenarios.set(1002, { assignments: [asg(21, '2026-01-01', null, null, null)], readings: [rdg(21, '2026-10-02', 500), rdg(21, '2026-10-30', 560)] });
    scenarios.set(1003, { assignments: [asg(11, '2026-01-01', '2026-10-16', null, null), asg(12, '2026-10-16', null, 5, null)], readings: replacedMidPeriod().readings });
    await build([1001, 1002, 1003]);
    await service.generateBillsForBillRun(801);

    for (const method of ['save', 'update', 'delete', 'insert', 'softDelete', 'remove', 'upsert', 'query']) {
      expect(readingsRepo[method]).not.toHaveBeenCalled();
    }
    const forbidden = ['update', 'delete', 'insert', 'softDelete', 'restore'];
    expect([...readingsLog, ...assignmentsLog].filter((c) => forbidden.includes(c.method))).toEqual([]);
    // the only things the generation transaction ever saves are bills and their line items
    expect(new Set(savedEntities)).toEqual(new Set([Bill, BillLineItem]));
    expect(savedEntities).not.toContain(MeterReading);
    expect(savedEntities).not.toContain(MeterAssignment);
  });

  it('asks the database only for this unit\'s rows inside the period (parameterised, never string-built)', async () => {
    scenarios.set(1001, replacedMidPeriod());
    await build([1001]);
    await service.generateBillsForBillRun(801);

    expect(assignmentsLog.find((c) => c.method === 'where')?.args).toEqual(['a.unit_id = :unitId', { unitId: 1001 }]);
    expect(assignmentsLog.find((c) => c.method === 'andWhere')?.args).toEqual(['a.deleted_at IS NULL']);
    expect(readingsLog.find((c) => c.method === 'where')?.args).toEqual(['r.unit_id = :unitId', { unitId: 1001 }]);
    expect(readingsLog.find((c) => c.method === 'andWhere')?.args).toEqual(['r.reading_date BETWEEN :periodStart AND :periodEnd', { periodStart: '2026-10-01', periodEnd: '2026-10-31' }]);
  });
});
