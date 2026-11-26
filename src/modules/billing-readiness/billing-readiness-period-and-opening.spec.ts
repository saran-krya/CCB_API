import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FindOperator } from 'typeorm';
import { BillingCycleService } from '../billing-cycle/billing-cycle.service';
import { BillRun } from '../bill-run/entities/bill-run.entity';
import { CustomerService } from '../customer/customer.service';
import { SubMeter } from '../meter/entities/sub-meter.entity';
import { Property } from '../property/entities/property.entity';
import { MeterReading } from '../sftp/entities/meter-reading.entity';
import { TariffService } from '../tariff/tariff.service';
import { Unit } from '../unit/entities/unit.entity';
import { BillingReadinessReason, BillingReadinessService, BillingReadinessStatus } from './billing-readiness.service';
import { MeterChangeReadinessService, MeterChangeVerdict } from './meter-change-readiness.service';
import { OpeningReadingService } from './opening-reading.service';
import { OpeningVerdict } from './opening-reading.rules';

/**
 * D5 — getReadinessForPeriod: the approval-time re-check evaluates the bill run's OWN window (never the property's current cycle, which rolls on).
 * D6 — evaluateHistoricalCycle: a unit with ONE reading in the period qualifies when the shared opening rules can open it (previous valid reading under a continuous
 *      assignment, or a verified commissioning baseline, recent enough); a unit whose opening needs manual review does not, and says why.
 * D5 — evaluateHistoricalCycle's `ignoreBillRunId`: a recovery run being approved does not block itself.
 * Every dependency is stubbed; the opening rules and their SQL are pinned in opening-reading.rules.spec.ts / opening-reading.service.spec.ts.
 */

type Rec = { where: Array<{ sql: string; params?: Record<string, unknown> }> };

/** A readings query builder: answers the per-unit count / anomaly query with `rows` and records its conditions. */
function readingsQb(rows: unknown[], log: Rec[]) {
  const rec: Rec = { where: [] };
  log.push(rec);
  const qb: Record<string, jest.Mock> = {
    select: jest.fn(() => qb),
    addSelect: jest.fn(() => qb),
    where: jest.fn((sql: string, params?: Record<string, unknown>) => (rec.where.push({ sql, params }), qb)),
    andWhere: jest.fn((sql: string, params?: Record<string, unknown>) => (rec.where.push({ sql, params }), qb)),
    groupBy: jest.fn(() => qb),
    getRawMany: jest.fn(async () => rows),
  };
  return qb;
}
const unitsQb = (units: Unit[]) => ({ where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(), getMany: jest.fn().mockResolvedValue(units) });
const unitOf = (id: number) => ({ id, unitNumber: `U${id}`, status: 'active' }) as unknown as Unit;
const PROPERTY = { id: 41, name: 'Tower', businessCode: 'PRP-41', community: { id: 14, name: 'Community' } };

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('BillingReadinessService.getReadinessForPeriod (D5)', () => {
  const RUN_WINDOW = { masterId: 3, versionId: 22, periodStart: '2026-11-01', periodEnd: '2026-11-15' };
  const units = [unitOf(1), unitOf(2), unitOf(3)];
  let service: BillingReadinessService;
  let log: Rec[];
  let getReadingPeriodForProperty: jest.Mock;
  let propertiesRepo: { findOne: jest.Mock; find: jest.Mock };
  let counts: unknown[];
  let anomalies: unknown[];
  let tariffs: Map<number, unknown>;
  let mapped: number[];

  const build = async () => {
    log = [];
    getReadingPeriodForProperty = jest.fn().mockResolvedValue({ closed: false, periodStart: '2026-11-16', periodEnd: '2026-11-30', versionId: 22, masterId: 3 }); // today's window: OPEN
    propertiesRepo = { findOne: jest.fn().mockResolvedValue(PROPERTY), find: jest.fn().mockResolvedValue([PROPERTY]) };
    const meterReadingsRepo = { createQueryBuilder: jest.fn().mockImplementationOnce(() => readingsQb(counts, log)).mockImplementationOnce(() => readingsQb(anomalies, log)) };
    const moduleRef = await Test.createTestingModule({
      providers: [
        BillingReadinessService,
        { provide: getRepositoryToken(Property), useValue: propertiesRepo },
        { provide: getRepositoryToken(Unit), useValue: { createQueryBuilder: jest.fn().mockReturnValue(unitsQb(units)) } },
        { provide: getRepositoryToken(SubMeter), useValue: { find: jest.fn().mockResolvedValue(mapped.map((id) => ({ unit: { id }, businessCode: `SM-${id}` }))) } },
        { provide: getRepositoryToken(MeterReading), useValue: meterReadingsRepo },
        { provide: getRepositoryToken(BillRun), useValue: { findOne: jest.fn() } },
        { provide: BillingCycleService, useValue: { getReadingPeriodForProperty } },
        { provide: TariffService, useValue: { resolveForUnits: jest.fn().mockResolvedValue(tariffs) } },
        { provide: CustomerService, useValue: { findByUnitIds: jest.fn().mockResolvedValue(new Map()) } },
        { provide: MeterChangeReadinessService, useValue: { evaluate: jest.fn().mockResolvedValue(new Map<number, MeterChangeVerdict>()) } },
        { provide: OpeningReadingService, useValue: { resolveForUnits: jest.fn().mockResolvedValue(new Map()) } },
      ],
    }).compile();
    service = moduleRef.get(BillingReadinessService);
  };

  beforeEach(() => {
    counts = [{ unitId: 1, count: '2' }, { unitId: 2, count: '2' }, { unitId: 3, count: '2' }];
    anomalies = [];
    tariffs = new Map(units.map((u) => [u.id, { id: 26 }]));
    mapped = [1, 2, 3];
  });

  it('evaluates the window it is given and never asks for the current cycle: a run whose window has long closed is READY, not "cycle not closed", even while today\'s window is open', async () => {
    await build();

    const item = await service.getReadinessForPeriod(41, RUN_WINDOW);

    expect(getReadingPeriodForProperty).not.toHaveBeenCalled();
    expect(item).toMatchObject({
      propertyId: 41,
      status: BillingReadinessStatus.READY,
      reasons: [],
      billableUnits: 3,
      cyclePeriodStart: '2026-11-01',
      cyclePeriodEnd: '2026-11-15',
      cycleVersionId: 22,
    });
  });

  it('binds every readings query to the run\'s own dates (reading counts and unresolved readings)', async () => {
    await build();

    await service.getReadinessForPeriod(41, RUN_WINDOW);

    const betweens = log.flatMap((r) => r.where).filter((w) => w.sql === 'r.reading_date BETWEEN :periodStart AND :periodEnd');
    expect(betweens).toHaveLength(2);
    for (const w of betweens) expect(w.params).toEqual({ periodStart: '2026-11-01', periodEnd: '2026-11-15' });
  });

  it('applies the same rules as the readiness screen: a reading that became unresolved / awaiting approval since submission stops the property', async () => {
    anomalies = [{ severity: 'high', count: '1' }];
    await build();

    const item = await service.getReadinessForPeriod(41, RUN_WINDOW);

    expect(item?.status).toBe(BillingReadinessStatus.NOT_READY);
    expect(item?.reasons).toEqual([BillingReadinessReason.CRITICAL_OR_HIGH_ANOMALY]);
    expect(item?.highAnomalies).toBe(1);
  });

  it('a unit that lost its reading in the window is reported missing (NOT READY)', async () => {
    counts = [{ unitId: 1, count: '2' }, { unitId: 3, count: '2' }];
    await build();

    const item = await service.getReadinessForPeriod(41, RUN_WINDOW);

    expect(item?.status).toBe(BillingReadinessStatus.NOT_READY);
    expect(item?.reasons).toEqual([BillingReadinessReason.MISSING_READING]);
    expect(item?.unitsMissingReading).toBe(1);
  });

  it('a unit that lost its tariff since submission stops the property', async () => {
    tariffs = new Map([[1, { id: 26 }], [2, { id: 26 }], [3, null]]);
    await build();

    const item = await service.getReadinessForPeriod(41, RUN_WINDOW);

    expect(item?.reasons).toEqual([BillingReadinessReason.MISSING_TARIFF]);
    expect(item?.unitsMissingTariff).toBe(1);
  });

  it('a window with a medium/low anomaly is ON HOLD (the approval re-check treats anything but READY as changed)', async () => {
    anomalies = [{ severity: 'low', count: '2' }];
    await build();

    const item = await service.getReadinessForPeriod(41, RUN_WINDOW);

    expect(item?.status).toBe(BillingReadinessStatus.ON_HOLD);
    expect(item?.lowAnomalies).toBe(2);
  });

  it('returns null for a property that does not exist', async () => {
    await build();
    propertiesRepo.findOne.mockResolvedValue(null);

    await expect(service.getReadinessForPeriod(999, RUN_WINDOW)).resolves.toBeNull();
  });

  it('the screen\'s own getReadiness is unchanged: it still asks for the current cycle (and so reports it open)', async () => {
    await build();

    const [item] = await service.getReadiness({ propertyId: 41 });

    expect(getReadingPeriodForProperty).toHaveBeenCalledWith(41);
    expect(item.reasons).toEqual([BillingReadinessReason.CYCLE_NOT_CLOSED]);
    expect(item.cyclePeriodStart).toBe('2026-11-16');
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('BillingReadinessService.evaluateHistoricalCycle — a single reading and the shared opening rules (D6), ignoreBillRunId (D5)', () => {
  const VERSION = { versionId: 16, masterId: 9, periodStart: '2026-09-25', periodEnd: '2026-09-30', effectiveFrom: '2026-09-25', deprecatedOn: '2026-09-28', ageDays: 16 };
  const units = [unitOf(2050), unitOf(2051), unitOf(2052)];
  const OPENING: OpeningVerdict = { kind: 'opening', value: 100, date: '2026-09-14', source: 'previous_reading' };
  const GAP: OpeningVerdict = { kind: 'review', code: 'GAP_EXCEEDS_CYCLE', reason: 'the previous valid reading of meter SM-2050 is dated 2026-06-20, before the start of the preceding billing window (2026-08-25)' };
  let service: BillingReadinessService;
  let billRunsFindOne: jest.Mock;
  let evaluate: jest.Mock;
  let resolveForUnits: jest.Mock;

  /** `counts`: readings per unit in the period; `verdicts`: what the shared opening rules answer for the one-reading units. */
  const build = async (counts: Array<{ unitId: number; count: string }>, verdicts: Array<[number, OpeningVerdict]> = []) => {
    billRunsFindOne = jest.fn().mockResolvedValue(null);
    evaluate = jest.fn().mockResolvedValue(new Map<number, MeterChangeVerdict>());
    resolveForUnits = jest.fn(async (ids: number[]) => new Map(verdicts.filter(([id]) => ids.includes(id))));
    const moduleRef = await Test.createTestingModule({
      providers: [
        BillingReadinessService,
        { provide: getRepositoryToken(Property), useValue: { findOne: jest.fn().mockResolvedValue(PROPERTY) } },
        { provide: getRepositoryToken(Unit), useValue: { createQueryBuilder: jest.fn().mockReturnValue(unitsQb(units)) } },
        { provide: getRepositoryToken(SubMeter), useValue: { find: jest.fn().mockResolvedValue(units.map((u) => ({ unit: u, businessCode: `SM-${u.id}` }))) } },
        { provide: getRepositoryToken(MeterReading), useValue: { createQueryBuilder: jest.fn().mockImplementation(() => readingsQb(counts, [])) } },
        { provide: getRepositoryToken(BillRun), useValue: { findOne: billRunsFindOne } },
        { provide: BillingCycleService, useValue: { getHistoricalVersionsForProperty: jest.fn().mockResolvedValue([VERSION]), getReadingPeriodForProperty: jest.fn().mockResolvedValue(null) } },
        { provide: TariffService, useValue: { resolveForUnitsAsOf: jest.fn().mockResolvedValue(new Map(units.map((u) => [u.id, { id: 26 }]))) } },
        { provide: CustomerService, useValue: { findByUnitIds: jest.fn().mockResolvedValue(new Map()), resolveCurrentCustomer: jest.fn().mockReturnValue({ currentCustomer: null }) } },
        { provide: MeterChangeReadinessService, useValue: { evaluate } },
        { provide: OpeningReadingService, useValue: { resolveForUnits } },
      ],
    }).compile();
    service = moduleRef.get(BillingReadinessService);
  };
  const ONE_READING = [{ unitId: 2050, count: '1' }, { unitId: 2051, count: '3' }, { unitId: 2052, count: '2' }];

  it('NORMAL monthly sequence — one reading in the period that the shared rules can open: the unit QUALIFIES, and the period is eligible', async () => {
    await build(ONE_READING, [[2050, OPENING]]);

    const result = await service.evaluateHistoricalCycle(41, 16);

    expect(result.units.map((u) => u.hasQualifyingReading)).toEqual([true, true, true]);
    expect(result.missingReadingMeterIds).toEqual([]);
    expect(result.eligibleForBilling).toBe(true);
  });

  it('VERIFIED first commissioning reading — a baseline opening qualifies exactly like a previous reading', async () => {
    await build(ONE_READING, [[2050, { kind: 'opening', value: 100, date: '2026-09-20', source: 'commissioning_baseline' }]]);

    const result = await service.evaluateHistoricalCycle(41, 16);

    expect(result.units.find((u) => u.unitId === 2050)?.hasQualifyingReading).toBe(true);
    expect(result.eligibleForBilling).toBe(true);
  });

  it('LONG GAP / MISSING or UNVERIFIED baseline / ASSIGNMENT change — a unit that needs manual review does NOT qualify, and the reason says why; the period is not eligible', async () => {
    await build(ONE_READING, [[2050, GAP]]);

    const result = await service.evaluateHistoricalCycle(41, 16);

    expect(result.units.map((u) => u.hasQualifyingReading)).toEqual([false, true, true]);
    expect(result.missingReadingMeterIds).toEqual([`SM-2050 (only 1 reading in this period — manual review needed: ${GAP.reason})`]);
    expect(result.eligibleForBilling).toBe(false);
    expect(result.blockingReasons.join(' ')).toMatch(/a single reading counts when the same meter has an earlier valid reading to open from/);
  });

  it('one reading and no verdict at all (the reading is not accepted): still reported as "only 1 reading — no opening reading", never assumed to be zero consumption', async () => {
    await build(ONE_READING, []);

    const result = await service.evaluateHistoricalCycle(41, 16);

    expect(result.units.map((u) => u.hasQualifyingReading)).toEqual([false, true, true]);
    expect(result.missingReadingMeterIds).toEqual(['SM-2050 (only 1 reading in this period — no opening reading to compute consumption)']);
    expect(result.eligibleForBilling).toBe(false);
  });

  it('the shared rules are asked only about mapped one-reading units without a meter change, for the cycle\'s own dates', async () => {
    await build(ONE_READING, [[2050, OPENING]]);

    await service.evaluateHistoricalCycle(41, 16);

    expect(resolveForUnits).toHaveBeenCalledTimes(1);
    expect(resolveForUnits).toHaveBeenCalledWith([2050], { start: '2026-09-25', end: '2026-09-30' });
  });

  it('when no unit has exactly one reading the rules are asked about no unit (nothing changes for the ordinary case)', async () => {
    await build([{ unitId: 2050, count: '2' }, { unitId: 2051, count: '3' }, { unitId: 2052, count: '2' }]);

    const result = await service.evaluateHistoricalCycle(41, 16);

    expect(resolveForUnits).toHaveBeenCalledWith([], { start: '2026-09-25', end: '2026-09-30' });
    expect(result.eligibleForBilling).toBe(true);
  });

  it('METER REPLACEMENT — a unit with a meter change is judged by billing\'s own verdict and is not asked about an opening', async () => {
    await build(ONE_READING, [[2050, GAP]]);
    evaluate.mockResolvedValue(new Map([[2050, { kind: 'ok', consumption: 12 } as MeterChangeVerdict]]));

    const result = await service.evaluateHistoricalCycle(41, 16);

    expect(resolveForUnits).toHaveBeenCalledWith([], expect.anything());
    expect(result.units.find((u) => u.unitId === 2050)?.hasQualifyingReading).toBe(true);
  });

  it('a unit with no reading at all is never asked (an opening needs a reading in the period to close against)', async () => {
    await build([{ unitId: 2051, count: '3' }, { unitId: 2052, count: '2' }], [[2050, OPENING]]);

    const result = await service.evaluateHistoricalCycle(41, 16);

    expect(resolveForUnits).toHaveBeenCalledWith([], expect.anything());
    expect(result.units.find((u) => u.unitId === 2050)?.hasQualifyingReading).toBe(false);
  });

  describe('ignoreBillRunId (D5, a recovery run being approved)', () => {
    const TWO_EACH = [{ unitId: 2050, count: '2' }, { unitId: 2051, count: '2' }, { unitId: 2052, count: '2' }];

    it('the existing-run lookup leaves out the run being approved, so it does not block its own approval', async () => {
      await build(TWO_EACH);

      const result = await service.evaluateHistoricalCycle(41, 16, { periodStart: '2026-09-25', periodEnd: '2026-09-30', masterId: 9 }, { ignoreBillRunId: 19 });

      const where = billRunsFindOne.mock.calls[0][0].where as { propertyId: number; cycleVersionId: number; id: FindOperator<number> };
      expect(where.propertyId).toBe(41);
      expect(where.cycleVersionId).toBe(16);
      expect(where.id).toBeInstanceOf(FindOperator);
      expect(where.id.type).toBe('not');
      expect(where.id.value).toBe(19);
      expect(result.existingBillRun).toBeNull();
      expect(result.eligibleForBilling).toBe(true);
    });

    it('another run for the same period still blocks (only the run itself is ignored)', async () => {
      await build(TWO_EACH);
      billRunsFindOne.mockResolvedValue({ id: 20, businessCode: 'BLR-000020', status: 'approved' });

      const result = await service.evaluateHistoricalCycle(41, 16, { periodStart: '2026-09-25', periodEnd: '2026-09-30', masterId: 9 }, { ignoreBillRunId: 19 });

      expect(result.eligibleForBilling).toBe(false);
      expect(result.blockingReasons.join(' ')).toMatch(/BLR-000020/);
    });

    it('without the option the lookup is exactly what it was (no id condition)', async () => {
      await build(TWO_EACH);

      await service.evaluateHistoricalCycle(41, 16);

      expect(billRunsFindOne.mock.calls[0][0].where).toEqual({ propertyId: 41, cycleVersionId: 16 });
    });
  });
});
