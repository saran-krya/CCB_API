import { Test } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { BILL_RUN_NO_BILLABLE_UNITS_MESSAGE, BillRunService } from './bill-run.service';
import { BillRun, BillRunStatus } from './entities/bill-run.entity';
import { BillRunBatch } from './entities/bill-run-batch.entity';
import { Property } from '../property/entities/property.entity';
import { MeterReading } from '../sftp/entities/meter-reading.entity';
import { BillingReadinessService, BillingReadinessStatus } from '../billing-readiness/billing-readiness.service';
import { BillingCycleService } from '../billing-cycle/billing-cycle.service';
import { BillingManagementService } from '../billing-management/billing-management.service';
import { BillingCycleMaster } from '../billing-cycle/entities/billing-cycle-master.entity';
import { AuditService } from '../../audit/audit.service';
import { WorkflowOrchestrationService } from '../workflow/workflow-orchestration.service';
import { User } from '../user/entities/user.entity';

/**
 * D8 — a property with zero billable units must not become a bill run. "Billable" is the readiness rule's own definition (a unit with an ACTIVE cooling-service
 * agreement; `billableUnits` on the readiness item / the recovery eligibility's units). The refusal happens in submitWithinTransaction — the one place a bill run row is
 * ever created, shared by submit, batch and resubmit — BEFORE the row lock and the insert, so nothing is written and no property-cycle slot is occupied.
 */
describe('BillRunService — a property with no billable unit cannot submit a bill run (D8)', () => {
  let service: BillRunService;
  let billRunsRepo: { findOne: jest.Mock };
  let billingReadiness: { getReadiness: jest.Mock; checkRecoveredReadingEligibility: jest.Mock };
  let workflowOrchestration: { registerAutoApproveHandler: jest.Mock; startInstance: jest.Mock };
  let auditService: { record: jest.Mock };
  let manager: { createQueryBuilder: jest.Mock; create: jest.Mock; save: jest.Mock; findOne: jest.Mock };

  const READY = (propertyId: number, billableUnits: number) => ({
    propertyId,
    propertyName: `Property ${propertyId}`,
    propertyCode: `PRP-${propertyId}`,
    communityId: 14,
    communityName: 'Azizi Grand',
    cyclePeriodStart: '2026-10-27',
    cyclePeriodEnd: '2026-10-30',
    cycleVersionId: 22,
    status: BillingReadinessStatus.READY,
    reasons: [],
    billableUnits,
    occupiedUnits: billableUnits,
    unitsMissingTariff: 0,
    unitsMissingMeterMapping: 0,
    unitsMissingReading: 0,
    unitsWithMeterChangeIssues: 0,
    criticalAnomalies: 0,
    highAnomalies: 0,
    mediumAnomalies: 0,
    lowAnomalies: 0,
  });

  const CYCLE_INFO = { closed: true, periodStart: '2026-10-27', periodEnd: '2026-10-30', masterId: 9, versionId: 22, billGenerationDays: 1, billIssueDays: 2, billDueDays: 21 };

  const lockStub = (existing: BillRun | null) => ({ setLock: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(), getOne: jest.fn().mockResolvedValue(existing) });

  /** Which bill-run rows were created (BillRun inserts only — the batch header is a different entity). */
  const createdRuns = () => manager.create.mock.calls.filter(([entity]) => entity === BillRun);
  /** The duplicate-prevention row lock is only ever taken for a property that is about to get a row. */
  const lockTaken = () => manager.createQueryBuilder.mock.calls.length;

  beforeEach(async () => {
    billRunsRepo = { findOne: jest.fn() };
    billingReadiness = {
      getReadiness: jest.fn().mockImplementation(({ propertyId }: { propertyId: number }) => Promise.resolve([READY(propertyId, 24)])),
      checkRecoveredReadingEligibility: jest.fn(),
    };
    workflowOrchestration = { registerAutoApproveHandler: jest.fn(), startInstance: jest.fn().mockResolvedValue(undefined) };
    auditService = { record: jest.fn().mockResolvedValue(undefined) };
    manager = {
      createQueryBuilder: jest.fn().mockReturnValue(lockStub(null)),
      create: jest.fn().mockImplementation((_entity, data) => ({ ...data })),
      save: jest.fn().mockImplementation((_entity, data) => Promise.resolve({ id: 501, ...data })),
      findOne: jest.fn().mockImplementation((_entity, opts: { where: { id: number } }) => Promise.resolve({ id: opts.where.id, name: `Property ${opts.where.id}` })),
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        BillRunService,
        { provide: getRepositoryToken(BillRun), useValue: billRunsRepo },
        { provide: getRepositoryToken(BillRunBatch), useValue: { findOne: jest.fn(), find: jest.fn() } },
        { provide: getRepositoryToken(Property), useValue: { findOne: jest.fn() } },
        { provide: getRepositoryToken(MeterReading), useValue: { createQueryBuilder: jest.fn() } },
        { provide: getRepositoryToken(User), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: getRepositoryToken(BillingCycleMaster), useValue: { createQueryBuilder: jest.fn() } },
        { provide: BillingReadinessService, useValue: billingReadiness },
        {
          provide: BillingCycleService,
          useValue: {
            getReadingPeriodForProperty: jest.fn().mockResolvedValue(CYCLE_INFO),
            getHistoricalVersionsForProperty: jest.fn().mockResolvedValue([]),
            getVersionDayConfig: jest.fn().mockResolvedValue({ billGenerationDays: 1, billIssueDays: 2, billDueDays: 21 }),
          },
        },
        { provide: BillingManagementService, useValue: { generateBillsForBillRun: jest.fn(), getSummary: jest.fn() } },
        { provide: AuditService, useValue: auditService },
        { provide: DataSource, useValue: { transaction: jest.fn().mockImplementation((cb: (m: unknown) => Promise<unknown>) => cb(manager)) } },
        { provide: WorkflowOrchestrationService, useValue: workflowOrchestration },
      ],
    }).compile();
    service = moduleRef.get(BillRunService);
    jest.spyOn(service, 'findOne').mockImplementation((id: number) => Promise.resolve({ id } as unknown as BillRun));
  });

  describe('single submission', () => {
    it('zero billable units: refused with a clear reason', async () => {
      billingReadiness.getReadiness.mockResolvedValue([READY(41, 0)]);

      const attempt = service.submit({ propertyId: 41, notes: 'nothing to bill' }, 7);

      await expect(attempt).rejects.toThrow(BadRequestException);
      await expect(attempt).rejects.toThrow('No billable units are available for the selected property and billing cycle');
      expect(BILL_RUN_NO_BILLABLE_UNITS_MESSAGE).toMatch(/^No billable units are available for the selected property and billing cycle/);
    });

    it('no empty bill run, no workflow, no audit entry and no property-cycle slot (no row lock, no insert) after the refusal', async () => {
      billingReadiness.getReadiness.mockResolvedValue([READY(41, 0)]);

      await expect(service.submit({ propertyId: 41 }, 7)).rejects.toThrow(BadRequestException);

      expect(createdRuns()).toHaveLength(0);
      expect(manager.save).not.toHaveBeenCalled();
      expect(lockTaken()).toBe(0);
      expect(workflowOrchestration.startInstance).not.toHaveBeenCalled();
      expect(auditService.record).not.toHaveBeenCalled();
    });

    it('the same property submits normally once it has a billable unit — the refusal left nothing behind', async () => {
      billingReadiness.getReadiness.mockResolvedValueOnce([READY(41, 0)]).mockResolvedValueOnce([READY(41, 1)]);

      await expect(service.submit({ propertyId: 41 }, 7)).rejects.toThrow('No billable units are available');
      await service.submit({ propertyId: 41 }, 7);

      expect(createdRuns()).toHaveLength(1);
      expect(createdRuns()[0][1]).toMatchObject({ propertyId: 41, status: BillRunStatus.PENDING_APPROVAL, billableUnits: 1 });
      expect(workflowOrchestration.startInstance).toHaveBeenCalledTimes(1);
    });

    it('one billable unit is enough: submitted, with that count stored on the run', async () => {
      billingReadiness.getReadiness.mockResolvedValue([READY(41, 1)]);

      await service.submit({ propertyId: 41 }, 7);

      expect(createdRuns()).toHaveLength(1);
      expect(createdRuns()[0][1]).toMatchObject({ billableUnits: 1 });
    });

    it('many billable units: submitted exactly as before', async () => {
      await service.submit({ propertyId: 41 }, 7);

      expect(createdRuns()).toHaveLength(1);
      expect(createdRuns()[0][1]).toMatchObject({ billableUnits: 24, cycleVersionId: 22, cyclePeriodStart: '2026-10-27', cyclePeriodEnd: '2026-10-30' });
      expect(lockTaken()).toBe(1);
    });

    it('a property that is not Ready keeps its own, existing refusal (D8 does not replace the readiness gate)', async () => {
      billingReadiness.getReadiness.mockResolvedValue([{ ...READY(41, 24), status: BillingReadinessStatus.NOT_READY }]);

      await expect(service.submit({ propertyId: 41 }, 7)).rejects.toThrow(/Not Ready/);
    });
  });

  describe('recovery submission (past period)', () => {
    const ELIGIBLE = (units: number) => ({
      propertyId: 41, propertyName: 'Grand Tower A', propertyCode: 'PRP-000041', readingDate: '2026-09-28', resolution: 'resolved' as const, cycleVersionId: 22,
      periodStart: '2026-09-27', periodEnd: '2026-09-30', ageDays: 16, eligibleForBilling: true, blockingReasons: [] as string[], missingReadingMeterIds: [] as string[], existingBillRun: null,
      units: Array.from({ length: units }, (_, i) => ({ unitId: 2048 + i, unitNumber: `U-${i}`, hasQualifyingReading: true, meterBusinessCode: `M-${i}`, tariffStatus: 'resolved' as const, tariffVersionId: 26, resolvedCustomer: null, occupantVerificationRequired: true })),
    });

    it('an eligible past period with no billable unit is refused as well, and nothing is written', async () => {
      billingReadiness.checkRecoveredReadingEligibility.mockResolvedValue(ELIGIBLE(0));

      await expect(service.submit({ propertyId: 41, readingDate: '2026-09-28', occupantVerificationConfirmed: true }, 7)).rejects.toThrow('No billable units are available');

      expect(createdRuns()).toHaveLength(0);
      expect(lockTaken()).toBe(0);
    });

    it('an eligible past period with billable units still submits', async () => {
      billingReadiness.checkRecoveredReadingEligibility.mockResolvedValue(ELIGIBLE(3));

      await service.submit({ propertyId: 41, readingDate: '2026-09-28', occupantVerificationConfirmed: true }, 7);

      expect(createdRuns()).toHaveLength(1);
      expect(createdRuns()[0][1]).toMatchObject({ billableUnits: 3, tariffResolutionDate: '2026-09-27' });
    });
  });

  describe('batch submission', () => {
    it('a batch containing a zero-billable property: that property is skipped with the reason, the others are submitted, and no run exists for the skipped one', async () => {
      billingReadiness.getReadiness.mockImplementation(({ propertyId }: { propertyId: number }) => Promise.resolve([READY(propertyId, propertyId === 41 ? 0 : 24)]));

      const result = await service.submitBatch({ propertyIds: [41, 42], notes: 'batch' }, 7);

      expect(result.submitted).toHaveLength(1);
      expect(result.submitted[0]).toMatchObject({ propertyId: 42, billableUnits: 24 });
      expect(result.skipped).toEqual([
        { propertyId: 41, propertyName: 'Property 41', reason: expect.stringContaining('No billable units are available for the selected property and billing cycle') },
      ]);
      expect(createdRuns().map(([, data]) => (data as { propertyId: number }).propertyId)).toEqual([42]);
      expect(lockTaken()).toBe(1); // only the property that gets a row takes the slot lock
      expect(workflowOrchestration.startInstance).toHaveBeenCalledTimes(1);
    });

    it('the order does not matter: the zero-billable property first or last, the same outcome', async () => {
      billingReadiness.getReadiness.mockImplementation(({ propertyId }: { propertyId: number }) => Promise.resolve([READY(propertyId, propertyId === 43 ? 0 : 24)]));

      const result = await service.submitBatch({ propertyIds: [42, 43, 44], notes: 'batch' }, 7);

      expect(result.submitted.map((r) => r.propertyId)).toEqual([42, 44]);
      expect(result.skipped.map((s) => s.propertyId)).toEqual([43]);
      expect(createdRuns()).toHaveLength(2);
    });

    it('a batch whose every property has no billable unit is refused as a whole, naming each, and creates no bill run', async () => {
      billingReadiness.getReadiness.mockImplementation(({ propertyId }: { propertyId: number }) => Promise.resolve([READY(propertyId, 0)]));

      const attempt = service.submitBatch({ propertyIds: [41, 42] }, 7);

      await expect(attempt).rejects.toThrow(BadRequestException);
      await expect(attempt).rejects.toThrow(/No properties in this batch passed validation: Property 41 \(No billable units are available[^)]*\); Property 42 \(No billable units are available/);
      expect(createdRuns()).toHaveLength(0);
      expect(lockTaken()).toBe(0);
      expect(workflowOrchestration.startInstance).not.toHaveBeenCalled();
    });
  });

  describe('resubmission of a returned or rejected run', () => {
    it('is refused when the property has no billable unit any more — no new row replaces the old one', async () => {
      billRunsRepo.findOne.mockResolvedValue({ id: 19, propertyId: 41, batchId: null, status: BillRunStatus.REJECTED });
      billingReadiness.getReadiness.mockResolvedValue([READY(41, 0)]);

      await expect(service.resubmit(19, { notes: 'try again' }, 7)).rejects.toThrow('No billable units are available');

      expect(createdRuns()).toHaveLength(0);
      expect(manager.save).not.toHaveBeenCalled();
      expect(lockTaken()).toBe(0);
    });
  });

  describe('the pre-submit validation shows it', () => {
    it('zero billable units: the billable_units check fails with the reason and the validation as a whole does not pass', async () => {
      billingReadiness.getReadiness.mockResolvedValue([READY(41, 0)]);

      const { checks, allPassed } = await service.getValidationChecks(41);

      expect(checks.find((c) => c.id === 'billable_units')).toMatchObject({ passed: false, detail: BILL_RUN_NO_BILLABLE_UNITS_MESSAGE });
      expect(allPassed).toBe(false);
    });

    it('billable units present: the check passes with the count and the rest of the validation is as before', async () => {
      const { checks, allPassed } = await service.getValidationChecks(41);

      expect(checks.find((c) => c.id === 'billable_units')).toMatchObject({ passed: true });
      expect(checks.find((c) => c.id === 'billable_units')?.detail).toMatch(/^24 billable unit\(s\)/);
      expect(checks.map((c) => c.id)).toEqual(['cycle_closed', 'billable_units', 'billing_ready', 'no_critical_or_high_anomaly', 'tariff_assigned', 'meter_change_readings', 'no_duplicate']);
      expect(allPassed).toBe(true);
    });
  });
});
