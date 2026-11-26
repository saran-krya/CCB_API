import { Test } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { BillRunService } from './bill-run.service';
import { BillRun, BillRunStatus } from './entities/bill-run.entity';
import { BillRunBatch } from './entities/bill-run-batch.entity';
import { Property } from '../property/entities/property.entity';
import { MeterReading } from '../sftp/entities/meter-reading.entity';
import { BillingReadinessReason, BillingReadinessService, BillingReadinessStatus } from '../billing-readiness/billing-readiness.service';
import { BillingCycleService } from '../billing-cycle/billing-cycle.service';
import { BillingManagementService } from '../billing-management/billing-management.service';
import { BillingCycleMaster } from '../billing-cycle/entities/billing-cycle-master.entity';
import { AuditService } from '../../audit/audit.service';
import { WorkflowOrchestrationService } from '../workflow/workflow-orchestration.service';
import { User } from '../user/entities/user.entity';

/**
 * D5 — readiness is re-checked at EVERY Finance approval level (Level 1, Level 2, and the SLA auto-approve). The submit-time counts stored on the bill run are not
 * trusted: the property is evaluated again for the run's OWN window and cycle version, and the approval is refused — with the reason, leaving the run exactly as it was —
 * when the property is no longer Ready or its billable-unit count moved. The two-level maker-checker workflow (who may act, no self-approval, one level at a time) is
 * untouched: the re-check sits after those guards, under the run's row lock, before anything is recorded.
 */
describe('BillRunService.approve — readiness is re-checked at every approval level (D5)', () => {
  let service: BillRunService;
  let readiness: { getReadiness: jest.Mock; getReadinessForPeriod: jest.Mock; evaluateHistoricalCycle: jest.Mock; checkRecoveredReadingEligibility: jest.Mock };
  let workflowOrchestration: { assertCanAct: jest.Mock; recordApproval: jest.Mock; registerAutoApproveHandler: jest.Mock };
  let billingManagement: { generateBillsForBillRun: jest.Mock };
  let manager: { createQueryBuilder: jest.Mock; save: jest.Mock };

  const PENDING = {
    id: 19,
    businessCode: 'BLR-000019',
    propertyId: 41,
    cycleMasterId: 3,
    cycleVersionId: 22,
    cyclePeriodStart: '2026-11-01',
    cyclePeriodEnd: '2026-11-15',
    status: BillRunStatus.PENDING_APPROVAL,
    submittedById: 7,
    billableUnits: 24,
  } as BillRun;

  const OWN_WINDOW = { masterId: 3, versionId: 22, periodStart: '2026-11-01', periodEnd: '2026-11-15' };

  /** A freshly evaluated readiness item; every count 0 and READY unless overridden. */
  const item = (over: Record<string, unknown> = {}) => ({
    propertyId: 41, status: BillingReadinessStatus.READY, reasons: [] as BillingReadinessReason[], billableUnits: 24,
    unitsMissingTariff: 0, unitsMissingMeterMapping: 0, unitsMissingReading: 0, unitsWithMeterChangeIssues: 0,
    criticalAnomalies: 0, highAnomalies: 0, mediumAnomalies: 0, lowAnomalies: 0, ...over,
  });

  const LEVEL_1 = { instance: { id: 501 }, isFinalLevel: false };
  const LEVEL_2 = { instance: { id: 501 }, isFinalLevel: true };

  const setRun = (over: Record<string, unknown> = {}) =>
    manager.createQueryBuilder.mockReturnValue({ setLock: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), getOne: jest.fn().mockResolvedValue({ ...PENDING, ...over }) });

  /** Nothing was recorded, saved or generated — the run is exactly as it was. */
  const expectNothingChanged = () => {
    expect(manager.save).not.toHaveBeenCalled();
    expect(workflowOrchestration.recordApproval).not.toHaveBeenCalled();
    expect(billingManagement.generateBillsForBillRun).not.toHaveBeenCalled();
  };

  beforeEach(async () => {
    readiness = { getReadiness: jest.fn(), getReadinessForPeriod: jest.fn().mockResolvedValue(item()), evaluateHistoricalCycle: jest.fn(), checkRecoveredReadingEligibility: jest.fn() };
    workflowOrchestration = { assertCanAct: jest.fn(), recordApproval: jest.fn().mockResolvedValue(undefined), registerAutoApproveHandler: jest.fn() };
    billingManagement = { generateBillsForBillRun: jest.fn().mockResolvedValue({ generated: [], failed: [], alreadyBilled: 0 }) };
    manager = {
      createQueryBuilder: jest.fn(),
      save: jest.fn().mockImplementation((_entity, data) => Promise.resolve({ ...data })),
    };
    setRun();
    const moduleRef = await Test.createTestingModule({
      providers: [
        BillRunService,
        { provide: getRepositoryToken(BillRun), useValue: { createQueryBuilder: jest.fn(), findOne: jest.fn() } },
        { provide: getRepositoryToken(BillRunBatch), useValue: { findOne: jest.fn(), find: jest.fn() } },
        { provide: getRepositoryToken(Property), useValue: { findOne: jest.fn() } },
        { provide: getRepositoryToken(MeterReading), useValue: { createQueryBuilder: jest.fn() } },
        { provide: getRepositoryToken(User), useValue: { find: jest.fn() } },
        { provide: getRepositoryToken(BillingCycleMaster), useValue: { createQueryBuilder: jest.fn() } },
        { provide: BillingReadinessService, useValue: readiness },
        { provide: BillingCycleService, useValue: { getReadingPeriodForProperty: jest.fn(), getHistoricalVersionsForProperty: jest.fn() } },
        { provide: BillingManagementService, useValue: billingManagement },
        { provide: AuditService, useValue: { record: jest.fn().mockResolvedValue(undefined) } },
        { provide: DataSource, useValue: { transaction: jest.fn().mockImplementation((cb: (m: unknown) => Promise<unknown>) => cb(manager)) } },
        { provide: WorkflowOrchestrationService, useValue: workflowOrchestration },
      ],
    }).compile();
    service = moduleRef.get(BillRunService);
    jest.spyOn(service, 'findOne').mockImplementation(() => Promise.resolve(manager.save.mock.results[0]?.value as unknown as Promise<BillRun>));
  });

  describe('readiness changes before LEVEL 1', () => {
    it('refuses the approval with the reason; the run stays pending, no approval is recorded, nothing is billed', async () => {
      workflowOrchestration.assertCanAct.mockResolvedValue(LEVEL_1);
      readiness.getReadinessForPeriod.mockResolvedValue(
        item({ status: BillingReadinessStatus.NOT_READY, reasons: [BillingReadinessReason.CRITICAL_OR_HIGH_ANOMALY], highAnomalies: 1 }),
      );

      const attempt = service.approve(19, {}, 11);

      await expect(attempt).rejects.toThrow(BadRequestException);
      await expect(attempt).rejects.toThrow(/BLR-000019 cannot be approved/);
      await expect(attempt).rejects.toThrow(/no longer ready for billing/);
      await expect(attempt).rejects.toThrow(/Not Ready — 1 critical\/high anomaly reading\(s\) are unresolved or awaiting approval/);
      expectNothingChanged();
    });

    it('names every reason that now holds the property back, with its count', async () => {
      workflowOrchestration.assertCanAct.mockResolvedValue(LEVEL_1);
      readiness.getReadinessForPeriod.mockResolvedValue(
        item({
          status: BillingReadinessStatus.NOT_READY,
          reasons: [BillingReadinessReason.MISSING_TARIFF, BillingReadinessReason.MISSING_READING, BillingReadinessReason.METER_CHANGE_READINGS_INCOMPLETE],
          unitsMissingTariff: 2, unitsMissingReading: 3, unitsWithMeterChangeIssues: 1,
        }),
      );

      const attempt = service.approve(19, {}, 11);

      await expect(attempt).rejects.toThrow(/2 unit\(s\) have no active tariff/);
      await expect(attempt).rejects.toThrow(/3 unit\(s\) have no reading in the billing window/);
      await expect(attempt).rejects.toThrow(/1 unit\(s\) have a replaced or mixed meter that cannot be billed/);
      expectNothingChanged();
    });

    it('a property that went On Hold (medium/low anomaly) is refused as well — submission only ever accepted READY', async () => {
      workflowOrchestration.assertCanAct.mockResolvedValue(LEVEL_1);
      readiness.getReadinessForPeriod.mockResolvedValue(
        item({ status: BillingReadinessStatus.ON_HOLD, reasons: [BillingReadinessReason.MEDIUM_OR_LOW_ANOMALY], mediumAnomalies: 2 }),
      );

      await expect(service.approve(19, {}, 11)).rejects.toThrow(/On Hold — 2 medium\/low anomaly reading\(s\) are unresolved/);
      expectNothingChanged();
    });

    it('a property that is still Ready but now bills a different number of units is refused, with both numbers', async () => {
      workflowOrchestration.assertCanAct.mockResolvedValue(LEVEL_1);
      readiness.getReadinessForPeriod.mockResolvedValue(item({ billableUnits: 23 }));

      const attempt = service.approve(19, {}, 11);

      await expect(attempt).rejects.toThrow(BadRequestException);
      await expect(attempt).rejects.toThrow(/number of billable units changed from 24 when the run was submitted to 23 now/);
      expectNothingChanged();
    });

    it('a property that no longer exists cannot have its readiness confirmed, so the approval is refused', async () => {
      workflowOrchestration.assertCanAct.mockResolvedValue(LEVEL_1);
      readiness.getReadinessForPeriod.mockResolvedValue(null);

      await expect(service.approve(19, {}, 11)).rejects.toThrow(/property could not be found/);
      expectNothingChanged();
    });
  });

  describe('readiness changes before LEVEL 2 (final)', () => {
    it('refuses the final approval: the run is not approved and no bill is generated', async () => {
      workflowOrchestration.assertCanAct.mockResolvedValue(LEVEL_2);
      readiness.getReadinessForPeriod.mockResolvedValue(
        item({ status: BillingReadinessStatus.NOT_READY, reasons: [BillingReadinessReason.MISSING_READING], unitsMissingReading: 1 }),
      );

      const attempt = service.approve(19, {}, 12);

      await expect(attempt).rejects.toThrow(BadRequestException);
      await expect(attempt).rejects.toThrow(/no longer ready for billing/);
      await expect(attempt).rejects.toThrow(/1 unit\(s\) have no reading in the billing window/);
      expectNothingChanged();
    });

    it('the SLA auto-approve (system actor) is held to the same check — a breached SLA never approves a run that is no longer ready', async () => {
      workflowOrchestration.assertCanAct.mockResolvedValue(LEVEL_2);
      readiness.getReadinessForPeriod.mockResolvedValue(
        item({ status: BillingReadinessStatus.NOT_READY, reasons: [BillingReadinessReason.CRITICAL_OR_HIGH_ANOMALY], criticalAnomalies: 1 }),
      );

      await expect(service.approve(19, { notes: 'Auto-approved by system' }, undefined, true)).rejects.toThrow(/no longer ready for billing/);
      expectNothingChanged();
    });
  });

  describe('readiness remains valid', () => {
    it('Level 1 then Level 2 both succeed: Level 1 leaves the run pending, Level 2 approves and generates the bills once', async () => {
      workflowOrchestration.assertCanAct.mockResolvedValueOnce(LEVEL_1).mockResolvedValueOnce(LEVEL_2);

      const level1 = await service.approve(19, {}, 11);
      expect(level1.status).toBe(BillRunStatus.PENDING_APPROVAL);
      expect(workflowOrchestration.recordApproval).toHaveBeenCalledTimes(1);
      expect(billingManagement.generateBillsForBillRun).not.toHaveBeenCalled();

      manager.save.mockClear();
      const level2 = await service.approve(19, {}, 12);
      expect(level2.status).toBe(BillRunStatus.APPROVED);
      expect(workflowOrchestration.recordApproval).toHaveBeenCalledTimes(2);
      expect(billingManagement.generateBillsForBillRun).toHaveBeenCalledTimes(1);
      expect(billingManagement.generateBillsForBillRun).toHaveBeenCalledWith(19, 12);
      // checked at EACH level, not once
      expect(readiness.getReadinessForPeriod).toHaveBeenCalledTimes(2);
    });

    it('re-checks the run\'s OWN window and cycle version — never the property\'s current cycle (which rolls on once this window has passed)', async () => {
      workflowOrchestration.assertCanAct.mockResolvedValue(LEVEL_1);

      await service.approve(19, {}, 11);

      expect(readiness.getReadinessForPeriod).toHaveBeenCalledWith(41, OWN_WINDOW);
      expect(readiness.getReadiness).not.toHaveBeenCalled();
    });
  });

  describe('a recovery run (past period, tariffResolutionDate set) is re-checked with the eligibility its submission used', () => {
    const RECOVERY = { tariffResolutionDate: '2026-09-27', cyclePeriodStart: '2026-09-27', cyclePeriodEnd: '2026-09-30' };
    const eligibility = (over: Record<string, unknown> = {}) => ({ eligibleForBilling: true, blockingReasons: [] as string[], units: new Array(24).fill({}), ...over });

    it('ignores the run\'s own row, passes its stored window, and approves when it is still eligible with the same units', async () => {
      workflowOrchestration.assertCanAct.mockResolvedValue(LEVEL_2);
      setRun(RECOVERY);
      readiness.evaluateHistoricalCycle.mockResolvedValue(eligibility());

      const result = await service.approve(19, {}, 12);

      expect(result.status).toBe(BillRunStatus.APPROVED);
      expect(readiness.evaluateHistoricalCycle).toHaveBeenCalledWith(41, 22, { periodStart: '2026-09-27', periodEnd: '2026-09-30', masterId: 3 }, { ignoreBillRunId: 19 });
      expect(readiness.getReadinessForPeriod).not.toHaveBeenCalled();
    });

    it('refuses with the eligibility\'s own blocking reasons when the past period is no longer billable', async () => {
      workflowOrchestration.assertCanAct.mockResolvedValue(LEVEL_1);
      setRun(RECOVERY);
      readiness.evaluateHistoricalCycle.mockResolvedValue(
        eligibility({ eligibleForBilling: false, blockingReasons: ['1 of 24 required meter(s) do not have enough readings in this period to compute consumption'] }),
      );

      await expect(service.approve(19, {}, 11)).rejects.toThrow(/do not have enough readings in this period to compute consumption/);
      expectNothingChanged();
    });

    it('refuses when the number of billable units moved', async () => {
      workflowOrchestration.assertCanAct.mockResolvedValue(LEVEL_1);
      setRun(RECOVERY);
      readiness.evaluateHistoricalCycle.mockResolvedValue(eligibility({ units: new Array(22).fill({}) }));

      await expect(service.approve(19, {}, 11)).rejects.toThrow(/number of billable units changed from 24 when the run was submitted to 22 now/);
      expectNothingChanged();
    });
  });

  describe('the existing maker-checker rules are untouched', () => {
    it('the submitter still cannot approve their own run — and readiness is not even consulted for that refusal', async () => {
      workflowOrchestration.assertCanAct.mockResolvedValue(LEVEL_1);

      await expect(service.approve(19, {}, 7)).rejects.toThrow(/cannot be approved by the same user who submitted it/);

      expect(readiness.getReadinessForPeriod).not.toHaveBeenCalled();
      expectNothingChanged();
    });

    it('a run that is no longer pending is still refused for that reason first', async () => {
      workflowOrchestration.assertCanAct.mockResolvedValue(LEVEL_1);
      setRun({ status: BillRunStatus.APPROVED });

      await expect(service.approve(19, {}, 11)).rejects.toThrow('Only a bill run pending approval can be approved');

      expect(readiness.getReadinessForPeriod).not.toHaveBeenCalled();
    });

    it('a user the workflow does not allow to act is refused before anything is read', async () => {
      workflowOrchestration.assertCanAct.mockRejectedValue(new BadRequestException('not the approver for this level'));

      await expect(service.approve(19, {}, 11)).rejects.toThrow('not the approver for this level');

      expect(manager.createQueryBuilder).not.toHaveBeenCalled();
      expect(readiness.getReadinessForPeriod).not.toHaveBeenCalled();
    });
  });
});
