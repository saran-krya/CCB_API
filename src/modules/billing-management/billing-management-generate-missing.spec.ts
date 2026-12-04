import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, FindOperator } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { BillRun, BillRunStatus } from '../bill-run/entities/bill-run.entity';
import { CustomerService } from '../customer/customer.service';
import { MeterAssignment } from '../meter/entities/meter-assignment.entity';
import { MeterReading } from '../sftp/entities/meter-reading.entity';
import { TariffTier } from '../tariff/entities/tariff-tier.entity';
import { TariffRateType } from '../tariff/entities/tariff-version.entity';
import { TariffService } from '../tariff/tariff.service';
import { Unit, UnitStatus } from '../unit/entities/unit.entity';
import { OpeningReadingService } from '../billing-readiness/opening-reading.service';
import { OpeningVerdict } from '../billing-readiness/opening-reading.rules';
import { BillingManagementService } from './billing-management.service';
import { MAX_AUDITED_FAILURES } from './bill-generation-audit.util';
import { BillLineItem } from './entities/bill-line-item.entity';
import { Bill, BillStatus } from './entities/bill.entity';

/**
 * Bill generation as a person will use it after approval: the failed units are recorded WITH their reasons, "Generate missing bills" attempts only the units that
 * have no Bill (never a duplicate, never a recalculation of an issued or cancelled bill), and the summary says what is still missing and why.
 * Service code is real; repositories are stubbed with an in-memory bills table so a second run sees what the first one wrote.
 */

const FLAT_TARIFF = { id: 26, rateType: TariffRateType.FLAT, flatRate: '0.50', billingServiceFee: '0', vat: '0', vatApplicableFees: [] } as any;
const unit = (id: number, unitNumber: string) => ({ id, unitNumber, status: UnitStatus.ACTIVE }) as unknown as Unit;

const RUN = (status: BillRunStatus = BillRunStatus.APPROVED) =>
  ({
    id: 801,
    propertyId: 41,
    cycleMasterId: 9,
    cycleVersionId: 22,
    cyclePeriodStart: '2026-10-01',
    cyclePeriodEnd: '2026-10-31',
    billIssueDate: '2026-11-03',
    billDueDate: '2026-11-24',
    status,
    tariffResolutionDate: null,
  }) as unknown as BillRun;

describe('BillingManagementService — failed units in the audit trail, and Generate missing bills', () => {
  let service: BillingManagementService;
  let units: Unit[];
  let billTable: { id: number; billRunId: number; unitId: number; status: string }[];
  /** the readings a unit has in the period, newest first (the single-meter formula bills a unit with a closing and an opening one): unitId -> [closing, opening] */
  let readings: Map<number, (string | null)[]>;
  /** What the shared opening rules (opening-reading.rules.ts, loaded by OpeningReadingService) answer for a unit's single reading: unitId -> verdict. A unit with no entry
   *  is "not judged" (its one reading is not accepted), which generation refuses with its usual reason. */
  let verdicts: Map<number, OpeningVerdict>;
  /** the unit ids each opening lookup was asked about, in order */
  let openingAsked: { ids: number[]; window: { start: string; end: string } }[];
  /** every Bill the service built (before saving): what was billed, in kWh and money */
  let createdBills: { unitId: number; consumptionKwh: string; subtotal: string; totalDue: string }[];
  let noTariff: Set<number>;
  let auditEntries: { action: string; entityId: number; newValue: any; createdAt: Date }[];
  let billRun: BillRun | null;
  let tariffAsked: number[][];
  let readingQueriesFor: number[];
  let savedBillUnitIds: number[];

  async function build() {
    billTable = [];
    auditEntries = [];
    tariffAsked = [];
    readingQueriesFor = [];
    openingAsked = [];
    createdBills = [];
    savedBillUnitIds = [];
    let nextBill = 5000;

    const unitsRepo = {
      createQueryBuilder: jest.fn(() => ({ where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(), getMany: jest.fn().mockResolvedValue(units) })),
    };
    const billsRepo = {
      find: jest.fn(async ({ where }: any) => {
        const ids = (where.unitId as FindOperator<number[]>).value;
        return billTable.filter((b) => b.billRunId === where.billRunId && ids.includes(b.unitId));
      }),
    };
    const meterReadingsRepo = {
      createQueryBuilder: jest.fn(() => {
        const state = { unitId: 0 };
        const qb: Record<string, jest.Mock> = {};
        for (const m of ['leftJoin', 'leftJoinAndSelect', 'select', 'addSelect', 'where', 'andWhere', 'orderBy', 'groupBy', 'addGroupBy']) {
          qb[m] = jest.fn((...args: unknown[]) => {
            const params = args[1] as { unitId?: number } | undefined;
            if ((m === 'where' || m === 'andWhere') && params?.unitId) state.unitId = params.unitId;
            return qb;
          });
        }
        qb.getRawMany = jest.fn(async () => []); // the mixed-meter guard: one meter, nothing to refuse
        qb.getMany = jest.fn(async () => {
          readingQueriesFor.push(state.unitId);
          const pair = readings.get(state.unitId);
          return pair ? pair.map((readingValue) => ({ readingValue })) : [];
        });
        return qb;
      }),
    };
    const assignmentsRepo = {
      createQueryBuilder: jest.fn(() => {
        const qb: Record<string, jest.Mock> = {};
        for (const m of ['leftJoin', 'select', 'addSelect', 'where', 'andWhere', 'orderBy', 'addOrderBy']) qb[m] = jest.fn(() => qb);
        qb.getRawMany = jest.fn(async () => []); // no assignment history: the original single-meter path
        return qb;
      }),
    };
    const tariffService = {
      resolveForUnits: jest.fn(async (ids: number[]) => {
        tariffAsked.push([...ids]);
        return new Map(ids.map((id) => [id, noTariff.has(id) ? null : FLAT_TARIFF]));
      }),
      resolveForUnitsAsOf: jest.fn(),
    };
    const manager = {
      createQueryBuilder: jest.fn().mockReturnValue({
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(null),
      }),
      create: jest.fn().mockImplementation((entity, data) => {
        if (entity === Bill) createdBills.push(data);
        return { ...data };
      }),
      save: jest.fn().mockImplementation((entity, data) => {
        if (entity === Bill) {
          if (!data.id) {
            const saved = { id: ++nextBill, ...data };
            billTable.push({ id: saved.id, billRunId: saved.billRunId, unitId: saved.unitId, status: saved.status });
            savedBillUnitIds.push(saved.unitId);
            return Promise.resolve(saved);
          }
          return Promise.resolve(data);
        }
        return Promise.resolve(data);
      }),
    };
    const audit = {
      record: jest.fn(async (entry: any) => {
        auditEntries.push({ action: entry.action, entityId: entry.entityId, newValue: entry.newValue, createdAt: new Date() });
      }),
      // newest first, like the real query
      findByModuleAndEntity: jest.fn(async (_module: string, entityId: number, action: string) =>
        [...auditEntries]
          .reverse()
          .filter((e) => e.entityId === entityId && e.action === action)
          .map((e) => ({ createdAt: e.createdAt, newValue: JSON.stringify(e.newValue) })),
      ),
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        BillingManagementService,
        { provide: getRepositoryToken(Bill), useValue: billsRepo },
        { provide: getRepositoryToken(BillLineItem), useValue: { find: jest.fn() } },
        { provide: getRepositoryToken(BillRun), useValue: { findOne: jest.fn(async () => billRun) } },
        { provide: getRepositoryToken(Unit), useValue: unitsRepo },
        { provide: getRepositoryToken(MeterReading), useValue: meterReadingsRepo },
        { provide: getRepositoryToken(MeterAssignment), useValue: assignmentsRepo },
        {
          provide: OpeningReadingService,
          useValue: {
            resolveForUnits: jest.fn(async (ids: number[], window: { start: string; end: string }) => {
              openingAsked.push({ ids: [...ids], window });
              return new Map(ids.filter((id) => verdicts.has(id)).map((id) => [id, verdicts.get(id)!]));
            }),
          },
        },
        { provide: getRepositoryToken(TariffTier), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: TariffService, useValue: tariffService },
        { provide: CustomerService, useValue: { findByUnitId: jest.fn().mockResolvedValue([{ id: 68 }]), resolveCurrentCustomer: jest.fn().mockReturnValue({ currentCustomer: { id: 68 } }) } },
        { provide: AuditService, useValue: audit },
        // query: the verified meter events (none here) are read through the data source
        { provide: DataSource, useValue: { transaction: jest.fn().mockImplementation((cb: (m: unknown) => Promise<unknown>) => cb(manager)), query: jest.fn().mockResolvedValue([]) } },
      ],
    }).compile();
    service = moduleRef.get(BillingManagementService);
  }

  beforeEach(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    units = [unit(1, 'A-01'), unit(2, 'A-02'), unit(3, 'A-03')];
    readings = new Map([[1, ['110', '10']], [2, ['60', '10']]]); // unit 3 has no readings
    verdicts = new Map();
    noTariff = new Set([2]); // unit 2 has no tariff yet
    billRun = RUN();
    await build();
  });
  afterEach(() => jest.restoreAllMocks());

  const generateEntries = () => auditEntries.filter((e) => e.action === 'GENERATE');

  describe('the audit entry of a generation run', () => {
    it('keeps the counts AND each failed unit with its number and reason (it used to keep the counts only)', async () => {
      const result = await service.generateBillsForBillRun(801, 5);

      expect(result.generated).toHaveLength(1); // unit 1
      expect(generateEntries()).toHaveLength(1);
      const value = generateEntries()[0].newValue;
      expect(value).toMatchObject({ trigger: 'approval', generatedCount: 1, failedCount: 2, skippedAlreadyBilled: 0 });
      expect(value.failed).toEqual([
        { unitId: 2, unitNumber: 'A-02', reason: 'No active tariff resolves for unit 2' },
        { unitId: 3, unitNumber: 'A-03', reason: 'No qualifying meter reading found for unit 3 in this billing period' },
      ]);
    });

    it('REGRESSION — the approval still calls it with two arguments and the bills are what they were (unit 1: 100 kWh at 0.50)', async () => {
      await service.generateBillsForBillRun(801, 5);
      expect(billTable).toHaveLength(1);
      expect(billTable[0]).toMatchObject({ unitId: 1, status: BillStatus.ISSUED });
    });

    it('bounds the list: 120 units that cannot be billed → the exact count, at most MAX_AUDITED_FAILURES listed, and it says the list was cut', async () => {
      units = Array.from({ length: 120 }, (_, i) => unit(i + 1, `B-${i + 1}`));
      readings = new Map(); // nobody has readings
      noTariff = new Set();
      await build();
      await service.generateBillsForBillRun(801, 5);
      const value = generateEntries()[0].newValue;
      expect(value.failedCount).toBe(120);
      expect(value.failed.length).toBeLessThanOrEqual(MAX_AUDITED_FAILURES);
      expect(value.failedTruncated).toBe(true);
    });
  });

  describe('getMissingBillsSummary', () => {
    it('lists the billable units that have no bill, with the reason the latest run recorded for each', async () => {
      await service.generateBillsForBillRun(801, 5);
      const summary = await service.getMissingBillsSummary(801);

      expect(summary).toMatchObject({ billRunId: 801, status: BillRunStatus.APPROVED, billableUnits: 3, billed: 1, missingCount: 2, canGenerate: true });
      expect(summary.missingUnits).toEqual([
        { unitId: 2, unitNumber: 'A-02', lastFailure: 'No active tariff resolves for unit 2' },
        { unitId: 3, unitNumber: 'A-03', lastFailure: 'No qualifying meter reading found for unit 3 in this billing period' },
      ]);
      expect(summary.lastAttempt).toMatchObject({ trigger: 'approval', generatedCount: 1, failedCount: 2 });
    });

    it('a unit that was billed since is no longer listed, and its old failure is not shown', async () => {
      await service.generateBillsForBillRun(801, 5);
      noTariff = new Set();
      await service.generateMissingBills(801, 6);
      const summary = await service.getMissingBillsSummary(801);
      expect(summary.missingUnits.map((u) => u.unitId)).toEqual([3]);
    });

    it('is read-only: no bill is written, no audit entry added', async () => {
      await service.generateBillsForBillRun(801, 5);
      const audited = auditEntries.length;
      const bills = billTable.length;
      await service.getMissingBillsSummary(801);
      expect(auditEntries).toHaveLength(audited);
      expect(billTable).toHaveLength(bills);
    });

    it('an entry written before the list existed (counts only) gives no reason rather than a wrong one', async () => {
      auditEntries.push({ action: 'GENERATE', entityId: 801, newValue: { generatedCount: 1, failedCount: 2, skippedAlreadyBilled: 0 }, createdAt: new Date() });
      const summary = await service.getMissingBillsSummary(801);
      expect(summary.missingUnits.every((u) => u.lastFailure === null)).toBe(true);
    });

    it('a run that is not approved cannot generate; one with nothing missing has nothing to generate; an unknown run is a 404', async () => {
      billRun = RUN(BillRunStatus.PENDING_APPROVAL);
      expect((await service.getMissingBillsSummary(801)).canGenerate).toBe(false);
      billRun = RUN();
      units = [unit(1, 'A-01')];
      readings = new Map([[1, ['110', '10']]]);
      await build();
      await service.generateBillsForBillRun(801, 5);
      expect(await service.getMissingBillsSummary(801)).toMatchObject({ missingCount: 0, canGenerate: false });
      billRun = null;
      await expect(service.getMissingBillsSummary(999)).rejects.toThrow(NotFoundException);
    });
  });

  describe('generateMissingBills', () => {
    it('attempts ONLY the units that have no bill: the issued bill is neither duplicated nor recalculated', async () => {
      await service.generateBillsForBillRun(801, 5);
      expect(savedBillUnitIds).toEqual([1]);
      tariffAsked.length = 0;
      readingQueriesFor.length = 0;
      noTariff = new Set(); // the tariff for unit 2 is configured meanwhile

      const result = await service.generateMissingBills(801, 6);

      expect(tariffAsked).toEqual([[2, 3]]); // unit 1 was never even looked at
      expect(readingQueriesFor).not.toContain(1); // its readings were not read again: nothing was recalculated
      expect(savedBillUnitIds).toEqual([1, 2]); // exactly one new bill; unit 1's was not saved again
      expect(result.generatedCount).toBe(1);
      expect(result.alreadyBilled).toBe(1);
      expect(result.failed).toEqual([{ unitId: 3, unitNumber: 'A-03', reason: 'No qualifying meter reading found for unit 3 in this billing period' }]);
      expect(result.summary).toMatchObject({ missingCount: 1, billed: 2 });
    });

    it('audits the attempt as "generate_missing", with its own failed units and reasons', async () => {
      await service.generateBillsForBillRun(801, 5);
      await service.generateMissingBills(801, 6);
      expect(generateEntries()).toHaveLength(2);
      expect(generateEntries()[1].newValue).toMatchObject({ trigger: 'generate_missing', generatedCount: 0, failedCount: 2, skippedAlreadyBilled: 1 });
      expect(generateEntries()[1].newValue.failed.map((f: { unitId: number }) => f.unitId)).toEqual([2, 3]);
    });

    it('is idempotent: once nothing is missing, a repeat does nothing — no new bill, no new audit entry', async () => {
      noTariff = new Set();
      readings.set(3, ['40', '5']);
      await service.generateBillsForBillRun(801, 5);
      expect(billTable).toHaveLength(3);
      const audited = auditEntries.length;

      const again = await service.generateMissingBills(801, 6);
      const andAgain = await service.generateMissingBills(801, 6);

      expect(again.generatedCount).toBe(0);
      expect(andAgain.generatedCount).toBe(0);
      expect(again.failed).toEqual([]);
      expect(billTable).toHaveLength(3);
      expect(savedBillUnitIds).toEqual([1, 2, 3]); // each unit billed exactly once in total
      expect(auditEntries).toHaveLength(audited);
    });

    it('never regenerates a CANCELLED bill: a unit that has a bill row of any status is skipped', async () => {
      await service.generateBillsForBillRun(801, 5);
      billTable[0].status = BillStatus.CANCELLED; // the issued bill of unit 1 was cancelled by someone
      noTariff = new Set();
      readings.set(3, ['40', '5']);

      const result = await service.generateMissingBills(801, 6);

      expect(result.generatedCount).toBe(2); // units 2 and 3
      expect(billTable.filter((b) => b.unitId === 1)).toHaveLength(1); // still the one cancelled bill, nothing new beside it
      expect(billTable.find((b) => b.unitId === 1)?.status).toBe(BillStatus.CANCELLED);
    });

    it('two runs at once cannot create two bills for a unit (the per-unit locked re-check and the unique index are the real guard; here the second sees the first\'s bill)', async () => {
      noTariff = new Set();
      readings.set(3, ['40', '5']);
      await service.generateBillsForBillRun(801, 5);
      const [a, b] = await Promise.all([service.generateMissingBills(801, 6), service.generateMissingBills(801, 7)]);
      expect(a.generatedCount + b.generatedCount).toBe(0);
      expect(savedBillUnitIds.filter((id) => id === 1)).toHaveLength(1);
    });

    it('only an APPROVED bill run can be generated for (400), and an unknown one is a 404', async () => {
      billRun = RUN(BillRunStatus.PENDING_APPROVAL);
      await expect(service.generateMissingBills(801, 6)).rejects.toThrow(BadRequestException);
      await expect(service.generateMissingBills(801, 6)).rejects.toThrow(/APPROVED bill run/);
      billRun = null;
      await expect(service.generateMissingBills(999, 6)).rejects.toThrow(NotFoundException);
      expect(savedBillUnitIds).toEqual([]);
    });
  });

  // A window with ONE reading: BILLING_READINESS_BUSINESS_RULES_CONFIRMATION.md item 5 (D6) says one valid reading satisfies readiness, so generation bills it as closing - opening
  // (the approved formula, untouched) — but WHERE the opening comes from is decided by the shared opening rules: the previous valid reading of the same meter under a
  // continuous assignment, or a verified commissioning baseline, recent enough. Anything else is "Manual review required": the unit is not billed, the reason is recorded in the
  // audit trail and listed under "Generate missing bills", and the accumulated difference is never charged. (The rules themselves are pinned in opening-reading.rules.spec.ts.)
  describe('a unit with a single reading in the period', () => {
    const NO_READING = 'No qualifying meter reading found for unit 2 in this billing period';
    const oneReadingForUnit2 = async (value: string | null, verdict?: OpeningVerdict) => {
      readings = new Map([[1, ['110', '10']], [2, [value]], [3, ['40', '5']]]);
      verdicts = new Map(verdict ? [[2, verdict]] : []);
      noTariff = new Set();
      await build();
    };
    const previous: OpeningVerdict = { kind: 'opening', value: 10, date: '2026-09-30', source: 'previous_reading' };
    const baseline: OpeningVerdict = { kind: 'opening', value: 10, date: '2026-10-03', source: 'commissioning_baseline' };

    it('with the previous valid reading of the same meter it is BILLED: closing (60) minus that opening (10) = 50 kWh, the approved formula and tariff', async () => {
      await oneReadingForUnit2('60', previous);

      const result = await service.generateBillsForBillRun(801, 5);

      expect(result.failed).toEqual([]);
      expect(result.generated.map((b) => b.unitId)).toEqual([1, 2, 3]);
      const bill = createdBills.find((b) => b.unitId === 2)!;
      expect(bill.consumptionKwh).toBe('50.0000');
      expect(bill.subtotal).toBe('25.00'); // 50 kWh at the flat 0.50
      expect(bill.totalDue).toBe('25.00');
    });

    it('FIRST-EVER reading with a VERIFIED commissioning baseline is billed from that baseline: 60 - 10 = 50 kWh', async () => {
      await oneReadingForUnit2('60', baseline);

      const result = await service.generateBillsForBillRun(801, 5);

      expect(result.failed).toEqual([]);
      expect(createdBills.find((b) => b.unitId === 2)!.consumptionKwh).toBe('50.0000');
    });

    it('asks the shared rules about THIS unit and the bill run\'s own window — and only for a unit with a single reading', async () => {
      await oneReadingForUnit2('60', previous);

      await service.generateBillsForBillRun(801, 5);

      expect(openingAsked).toEqual([{ ids: [2], window: { start: '2026-10-01', end: '2026-10-31' } }]);
    });

    it.each([
      ['LONG GAP', 'GAP_EXCEEDS_CYCLE', 'the previous valid reading of meter SMT-2 is dated 2026-06-20, before the start of the preceding billing window (2026-09-01)'],
      ['MISSING baseline', 'NO_OPENING', 'meter SMT-2 has no earlier valid reading to open from and no commissioning baseline recorded on its assignment'],
      ['UNVERIFIED baseline', 'BASELINE_UNVERIFIED', 'the baseline reading 10 of meter SMT-2 is not backed by an audit record of who recorded it and when'],
      ['ASSIGNMENT not continuous', 'NO_OPENING', 'its earlier reading dated 2026-09-20 belongs to an earlier, non-continuous assignment of the meter'],
    ] as const)('%s: the unit is NOT billed — it fails with "Manual review required (%s)" and the reason, and no bill is created for it', async (_label, code, reason) => {
      await oneReadingForUnit2('60', { kind: 'review', code, reason });

      const result = await service.generateBillsForBillRun(801, 5);

      expect(result.generated.map((b) => b.unitId)).toEqual([1, 3]); // the others are billed as usual
      expect(result.failed).toHaveLength(1);
      expect(result.failed[0].unitId).toBe(2);
      expect(result.failed[0].reason).toBe(
        `Manual review required (${code}) for unit 2, 2026-10-01 to 2026-10-31 — not billed automatically: ${reason}. Once it is resolved, use "Generate missing bills" on the bill run.`,
      );
      expect(createdBills.find((b) => b.unitId === 2)).toBeUndefined();
      expect(savedBillUnitIds).toEqual([1, 3]);
    });

    it('the manual-review failure is recorded in the audit trail with its code and listed as missing, until it is resolved', async () => {
      await oneReadingForUnit2('60', { kind: 'review', code: 'GAP_EXCEEDS_CYCLE', reason: 'whole billing cycle has no reading' });

      await service.generateBillsForBillRun(801, 5);

      const failed = generateEntries()[0].newValue.failed;
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({ unitId: 2, unitNumber: 'A-02' });
      expect(failed[0].reason).toMatch(/^Manual review required \(GAP_EXCEEDS_CYCLE\) for unit 2/);
      const missing = (await service.getMissingBillsSummary(801)).missingUnits;
      expect(missing).toHaveLength(1);
      expect(missing[0]).toMatchObject({ unitId: 2, unitNumber: 'A-02' });
      expect(missing[0].lastFailure).toMatch(/Manual review required \(GAP_EXCEEDS_CYCLE\)/);
    });

    it('RESOLUTION: once the review is resolved (a verified baseline / an approved reading now exists), "Generate missing bills" bills the unit and never duplicates the others', async () => {
      await oneReadingForUnit2('60', { kind: 'review', code: 'BASELINE_UNVERIFIED', reason: 'the baseline reading 10 is not backed by an audit record' });
      await service.generateBillsForBillRun(801, 5);
      expect(savedBillUnitIds).toEqual([1, 3]);

      verdicts = new Map([[2, baseline]]);
      const retry = await service.generateMissingBills(801, 6);

      expect(retry.generatedCount).toBe(1);
      expect(savedBillUnitIds).toEqual([1, 3, 2]);
      expect(createdBills.find((b) => b.unitId === 2)!.consumptionKwh).toBe('50.0000');
    });

    it('a single reading that is not accepted (pending / rejected / no value) is not an opening question: refused exactly as before, with the usual reason', async () => {
      await oneReadingForUnit2('60'); // no verdict: the loader does not judge a reading that is not accepted

      const result = await service.generateBillsForBillRun(801, 5);

      expect(result.failed).toEqual([{ unitId: 2, reason: NO_READING }]);
      expect((await service.getMissingBillsSummary(801)).missingUnits).toEqual([{ unitId: 2, unitNumber: 'A-02', lastFailure: NO_READING }]);
    });

    it('a closing reading with no value is refused and no opening is looked up', async () => {
      await oneReadingForUnit2(null, previous);

      const result = await service.generateBillsForBillRun(801, 5);

      expect(result.failed).toEqual([{ unitId: 2, reason: NO_READING }]);
      expect(openingAsked).toEqual([]);
    });

    it('a closing reading BELOW the opening (a meter that went backwards) is blocked as negative consumption, exactly like any other unit — never billed as zero', async () => {
      await oneReadingForUnit2('8', previous);

      const result = await service.generateBillsForBillRun(801, 5);

      expect(result.failed).toEqual([{ unitId: 2, reason: 'Negative consumption (-2 kWh) for unit 2 — blocked, not billed as zero' }]);
      expect(createdBills.find((b) => b.unitId === 2)).toBeUndefined();
    });

    it('EXISTING CONSUMPTION UNCHANGED: units with two or more readings are billed newest minus oldest and the opening rules are never asked about them', async () => {
      await oneReadingForUnit2('60', previous);

      await service.generateBillsForBillRun(801, 5);

      expect(createdBills.find((b) => b.unitId === 1)!.consumptionKwh).toBe('100.0000'); // 110 - 10
      expect(createdBills.find((b) => b.unitId === 3)!.consumptionKwh).toBe('35.0000'); // 40 - 5
      expect(openingAsked.flatMap((a) => a.ids)).toEqual([2]);
    });
  });
});
