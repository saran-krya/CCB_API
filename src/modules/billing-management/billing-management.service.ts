import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { Bill, BillStatus } from './entities/bill.entity';
import { BillLineItem, BillLineItemType } from './entities/bill-line-item.entity';
import { BillRun, BillRunStatus } from '../bill-run/entities/bill-run.entity';
import { Unit } from '../unit/entities/unit.entity';
import { whereUnitIsBillable } from '../unit/unit-billable.util';
import { MeterReading, ReadingApprovalStatus } from '../sftp/entities/meter-reading.entity';
import { MeterAssignment } from '../meter/entities/meter-assignment.entity';
import { readingNumber } from '../meter/reading-consumption.util';
import { queryVerifiedEvents } from '../meter/verified-events.query';
import { OpeningReadingService } from '../billing-readiness/opening-reading.service';
import { OpeningReviewCode } from '../billing-readiness/opening-reading.rules';
import {
  EventPoint,
  MeterReadingGroup,
  PeriodReadingFact,
  UnitAssignmentFact,
  computeChainConsumption,
  consumptionAcrossEvents,
  mixedMeterBlock,
  planMeterChain,
} from './meter-replacement-consumption.util';
import { GenerationTrigger, generationAuditValue, parseGenerationAudit } from './bill-generation-audit.util';
import { TariffService } from '../tariff/tariff.service';
import { TariffRateType, TariffVersion } from '../tariff/entities/tariff-version.entity';
import { TariffTier } from '../tariff/entities/tariff-tier.entity';
import { CustomerService } from '../customer/customer.service';
import { AuditService } from '../../audit/audit.service';
import { BUSINESS_CODE_PREFIXES, generateBusinessCode } from '../../common/utils/business-code.util';
import { BILL_SEARCH_COLUMNS, BILL_SORT_COLUMNS, BillQueryDto, CancelBillDto } from './dto/billing-management.dto';
import { applySearch } from '../../common/utils/search-text.util';
import { applySort } from '../../common/utils/sort.util';
import { AUDIT_MODULE } from '../../audit/audit.constants';
import { SORT_ORDER } from '../../common/constants/sort.constants';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { ISO_DATE_LENGTH } from '../../common/constants/time.constants';
import { LOCK_MODE } from '../../common/constants/database.constants';
import { DEFAULT_LIMIT } from '../../common/constants/pagination.constants';

const BILLING_MANAGEMENT_AUDIT_MODULE = AUDIT_MODULE.BILLING_MANAGEMENT;

// This service is deliberately NOT responsible for Bill Run creation, submission, approval,
// rejection, or return-for-correction — that entire workflow lives exclusively in BillRunService /
// bill-run.controller.ts (Bill Run Request). This service's only relationship to that workflow is
// READING BillRun.status === APPROVED as its trigger precondition; it never writes to BillRun.
@Injectable()
export class BillingManagementService {
  private readonly logger = new Logger(BillingManagementService.name);

  constructor(
    @InjectRepository(Bill) private readonly bills: Repository<Bill>,
    @InjectRepository(BillLineItem) private readonly lineItems: Repository<BillLineItem>,
    @InjectRepository(BillRun) private readonly billRuns: Repository<BillRun>,
    @InjectRepository(Unit) private readonly units: Repository<Unit>,
    @InjectRepository(MeterReading) private readonly meterReadings: Repository<MeterReading>,
    @InjectRepository(MeterAssignment) private readonly meterAssignments: Repository<MeterAssignment>,
    @InjectRepository(TariffTier) private readonly tariffTiers: Repository<TariffTier>,
    private readonly tariffService: TariffService,
    private readonly customerService: CustomerService,
    private readonly auditService: AuditService,
    private readonly dataSource: DataSource,
    private readonly openings: OpeningReadingService,
  ) {}

  async findAll(query: BillQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? DEFAULT_LIMIT;
    const qb = this.bills
      .createQueryBuilder('b')
      .leftJoinAndSelect('b.property', 'property')
      .leftJoinAndSelect('b.unit', 'unit')
      .leftJoinAndSelect('b.customer', 'customer')
      .leftJoinAndSelect('b.billRun', 'billRun')
      .leftJoinAndSelect('property.community', 'community');

    if (query.billRunId) qb.andWhere('b.billRunId = :billRunId', { billRunId: query.billRunId });
    if (query.propertyId) qb.andWhere('b.propertyId = :propertyId', { propertyId: query.propertyId });
    if (query.unitId) qb.andWhere('b.unitId = :unitId', { unitId: query.unitId });
    if (query.customerId) qb.andWhere('b.customerId = :customerId', { customerId: query.customerId });
    if (query.communityId) qb.andWhere('community.id = :communityId', { communityId: query.communityId });
    if (query.status) qb.andWhere('b.status = :status', { status: query.status });
    if (query.cycleEndDate) qb.andWhere('b.billingPeriodEnd = :cycleEndDate', { cycleEndDate: query.cycleEndDate });
    applySearch(qb, BILL_SEARCH_COLUMNS, query.search);

    // ORDER BY only ever from the allowlist (BILL_SORT_COLUMNS). This is also reached from the customer portal, whose query used to skip validation,
    // so the allowlist must hold here too, not only in the DTO.
    applySort(qb, BILL_SORT_COLUMNS, query, { key: 'generatedAt' });

    const [items, total] = await qb
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();

    return {
      items: items.map((b) => this.toResponseShape(b)),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async findOne(id: number) {
    const bill = await this.bills.findOne({
      where: { id },
      relations: { property: { community: true }, unit: true, customer: true, billRun: true, tariffVersion: true, generatedBy: true, issuedBy: true, cancelledBy: true },
    });
    if (!bill) throw new NotFoundException(ERROR_MESSAGES.BILL_NOT_FOUND);
    const lineItems = await this.lineItems.find({ where: { billId: id }, order: { displayOrder: SORT_ORDER.ASC } });
    return { ...this.toResponseShape(bill), lineItems };
  }

  async getSummary(query: Pick<BillQueryDto, 'billRunId' | 'propertyId' | 'cycleEndDate'>) {
    const qb = this.bills.createQueryBuilder('b');
    if (query.billRunId) qb.andWhere('b.billRunId = :billRunId', { billRunId: query.billRunId });
    if (query.propertyId) qb.andWhere('b.propertyId = :propertyId', { propertyId: query.propertyId });
    if (query.cycleEndDate) qb.andWhere('b.billingPeriodEnd = :cycleEndDate', { cycleEndDate: query.cycleEndDate });

    const rows = await qb
      .select('b.status', 'status')
      .addSelect('COUNT(*)', 'count')
      .addSelect('SUM(b.totalDue)', 'totalAmount')
      .groupBy('b.status')
      .getRawMany<{ status: BillStatus; count: string; totalAmount: string | null }>();

    const byStatus: Record<string, { count: number; totalAmount: number }> = {};
    let totalBills = 0;
    let totalBilledAmount = 0;
    for (const r of rows) {
      const count = Number(r.count);
      const amount = Number(r.totalAmount ?? 0);
      byStatus[r.status] = { count, totalAmount: amount };
      totalBills += count;
      totalBilledAmount += amount;
    }

    // Overdue is derived, never stored — count separately using the same rule getDisplayStatus() uses.
    const today = new Date().toISOString().slice(0, ISO_DATE_LENGTH);
    const overdueQb = this.bills
      .createQueryBuilder('b')
      .where('b.status = :status', { status: BillStatus.ISSUED })
      .andWhere('b.billDueDate < :today', { today });
    if (query.billRunId) overdueQb.andWhere('b.billRunId = :billRunId', { billRunId: query.billRunId });
    if (query.propertyId) overdueQb.andWhere('b.propertyId = :propertyId', { propertyId: query.propertyId });
    if (query.cycleEndDate) overdueQb.andWhere('b.billingPeriodEnd = :cycleEndDate', { cycleEndDate: query.cycleEndDate });
    const overdueCount = await overdueQb.getCount();

    return {
      totalBills,
      totalBilledAmount: Math.round(totalBilledAmount * 100) / 100,
      pendingReviewCount: byStatus[BillStatus.PENDING_REVIEW]?.count ?? 0,
      issuedCount: byStatus[BillStatus.ISSUED]?.count ?? 0,
      cancelledCount: byStatus[BillStatus.CANCELLED]?.count ?? 0,
      overdueCount,
    };
  }

  // The ONLY entry point that creates Bills. Called after BillRun.status transitions to APPROVED
  // (see bill-run.service.ts's approve() method, which calls this directly — Bill Run Request owns
  // the trigger, this service owns what happens next). Idempotent: safe to call more than once for
  // the same billRunId — already-billed units are skipped, never re-generated or duplicated (belt
  // and suspenders alongside the DB-level UNIQUE(bill_run_id, unit_id) constraint, which is the
  // real, final guard against a race).
  //
  // Partial-failure model: one unit's generation failure does NOT abort the whole BillRun's
  // generation — every other billable unit still gets its Bill. A failed unit is recorded and
  // returned in `failed`, never silently dropped. This mirrors Field Inspection's own per-unit
  // independence precedent from earlier this session, and matches the real operational need: a
  // single unit with e.g. no qualifying reading should not block billing for the other 24 units in
  // the same property.
  //
  // `trigger` only labels the audit entry: the approval that flips a bill run to APPROVED calls this once (the default), and "Generate missing bills" calls it again
  // for the units that still have no Bill. Because every unit that already has a Bill row (issued OR cancelled) is skipped before anything is calculated, a second call
  // can never duplicate a bill or recalculate an issued one — it only attempts the units that have none.
  async generateBillsForBillRun(billRunId: number, actorId?: number, trigger: GenerationTrigger = 'approval') {
    const billRun = await this.billRuns.findOne({ where: { id: billRunId } });
    if (!billRun) throw new NotFoundException(ERROR_MESSAGES.BILL_RUN_NOT_FOUND);
    if (billRun.status !== BillRunStatus.APPROVED) {
      throw new BadRequestException('Bills can only be generated for an APPROVED bill run');
    }

    const billableUnits = await whereUnitIsBillable(
      this.units.createQueryBuilder('u').where('u.property_id = :propertyId', { propertyId: billRun.propertyId }),
      'u',
    ).getMany();
    const unitIds = billableUnits.map((u) => u.id);

    const alreadyBilled = await this.bills.find({ where: { billRunId, unitId: In(unitIds.length ? unitIds : [0]) } });
    const alreadyBilledUnitIds = new Set(alreadyBilled.map((b) => b.unitId));
    const pendingUnits = billableUnits.filter((u) => !alreadyBilledUnitIds.has(u.id));

    if (pendingUnits.length === 0) {
      this.logger.debug(`generateBillsForBillRun(${billRunId}) — nothing to do, every billable unit already has a Bill`);
      return { generated: [], failed: [], alreadyBilled: alreadyBilled.length };
    }

    // billRun.tariffResolutionDate is NULL for every routine BillRun (unaffected — falls straight to
    // the routine resolver below, byte-for-byte as before this field existed). It is set ONLY by
    // Missed Reading Recovery's submission path (BillRunService.submitWithinTransaction), to the
    // resolved period's own start date — in which case tariff resolution uses the AS-OF-DATE
    // resolver instead, so a recovered period bills at whatever rate actually applied then, never
    // today's. This is exactly the "explicit signal scoped to that one call" this comment used to
    // call for before the field existed: a live check previously confirmed the routine resolver and
    // resolveForUnitsAsOf CAN genuinely diverge even for an ordinary just-closed cycle (property 50,
    // periodStart 2026-10-01: a newer tariff had already gone ACTIVE by generation time with an
    // effectiveFrom after that cycle's own start) — so this branch is deliberately gated on the
    // explicit per-row field, never a date-comparison heuristic that could misfire for a routine run.
    const pendingUnitIds = pendingUnits.map((u) => u.id);
    const tariffByUnitId: Map<number, TariffVersion | null | 'ambiguous'> = billRun.tariffResolutionDate
      ? await this.tariffService.resolveForUnitsAsOf(pendingUnitIds, billRun.tariffResolutionDate)
      : await this.tariffService.resolveForUnits(pendingUnitIds);

    const generated: Bill[] = [];
    const failed: { unitId: number; reason: string }[] = [];

    for (const unit of pendingUnits) {
      try {
        const tariffResult = tariffByUnitId.get(unit.id) ?? null;
        // 'ambiguous' (only possible via resolveForUnitsAsOf, the recovery path) must never be
        // silently treated as "no tariff" vs "pick one" — it is its own distinct failure, with its
        // own message, never passed through to generateOneBill as if it were a resolved version.
        if (tariffResult === 'ambiguous') {
          throw new BadRequestException(`Tariff as of ${billRun.tariffResolutionDate} is ambiguous for unit ${unit.id} — more than one overlapping tariff version matches and cannot be resolved automatically`);
        }
        const bill = await this.generateOneBill(billRun, unit, tariffResult, actorId);
        generated.push(bill);
      } catch (err) {
        const reason = err instanceof Error ? err.message : ERROR_MESSAGES.UNKNOWN_ERROR;
        this.logger.warn(`Bill generation failed for unit ${unit.id} (bill run ${billRunId}): ${reason}`);
        failed.push({ unitId: unit.id, reason });
      }
    }

    await this.auditService.record({
      moduleName: BILLING_MANAGEMENT_AUDIT_MODULE,
      entityId: billRunId,
      action: 'GENERATE',
      // The failed units and WHY travel with the counts (bounded; see bill-generation-audit.util.ts): the trail is where "why has this unit no bill?" is answered.
      newValue: generationAuditValue({
        trigger,
        generatedCount: generated.length,
        failed,
        skippedAlreadyBilled: alreadyBilled.length,
        unitNumbers: new Map(pendingUnits.map((u) => [u.id, u.unitNumber])),
      }),
      performedBy: actorId,
    });

    // Bills returned here come straight from generateOneBill()'s own save() — property/unit/
    // customer/billRun relations are NOT loaded on these objects, so toResponseShape()'s derived
    // display fields (propertyName, unitNumber, customerName, etc.) are null in this specific
    // response even though the underlying FK columns are correctly persisted. The numeric/status
    // fields callers actually need right after generation (id, totalDue, consumptionKwh, status,
    // etc.) are all correct. Call GET /billing/bills or GET /billing/bills/:id afterward for the
    // fully-joined shape — deliberately not eager-loading relations here to avoid extra queries on
    // every generation call for fields the immediate caller rarely needs.
    return {
      generated: generated.map((b) => this.toResponseShape(b)),
      failed,
      alreadyBilled: alreadyBilled.length,
    };
  }

  // Which of a bill run's billable units have NO Bill, and why — read-only, writes nothing. A unit is "missing" when no Bill row of any status (issued or cancelled) exists for
  // it in this run. The reason a unit was held back is the one the LATEST generation run recorded in the audit trail for it (a unit billed since is no longer listed).
  async getMissingBillsSummary(billRunId: number) {
    const billRun = await this.billRuns.findOne({ where: { id: billRunId } });
    if (!billRun) throw new NotFoundException(ERROR_MESSAGES.BILL_RUN_NOT_FOUND);

    const billableUnits = await whereUnitIsBillable(
      this.units.createQueryBuilder('u').where('u.property_id = :propertyId', { propertyId: billRun.propertyId }),
      'u',
    ).getMany();
    const unitIds = billableUnits.map((u) => u.id);
    const billed = unitIds.length ? await this.bills.find({ where: { billRunId, unitId: In(unitIds) } }) : [];
    const billedUnitIds = new Set(billed.map((b) => b.unitId));
    const missing = billableUnits
      .filter((u) => !billedUnitIds.has(u.id))
      .sort((a, b) => a.unitNumber.localeCompare(b.unitNumber, undefined, { numeric: true, sensitivity: 'base' }));

    const approved = billRun.status === BillRunStatus.APPROVED;
    const reasons = new Map<number, string>();
    let lastAttempt: { at: Date; trigger: GenerationTrigger; generatedCount: number; failedCount: number } | null = null;
    if (approved && missing.length > 0) {
      const [latest] = await this.auditService.findByModuleAndEntity(BILLING_MANAGEMENT_AUDIT_MODULE, billRunId, 'GENERATE', 1);
      const parsed = parseGenerationAudit(latest?.newValue);
      if (latest && parsed) {
        lastAttempt = { at: latest.createdAt, trigger: parsed.trigger, generatedCount: parsed.generatedCount, failedCount: parsed.failedCount };
        for (const f of parsed.failed) reasons.set(f.unitId, f.reason);
      }
    }

    return {
      billRunId,
      status: billRun.status,
      billableUnits: billableUnits.length,
      billed: billableUnits.length - missing.length,
      missingCount: missing.length,
      missingUnits: missing.map((u) => ({ unitId: u.id, unitNumber: u.unitNumber, lastFailure: reasons.get(u.id) ?? null })),
      canGenerate: approved && missing.length > 0,
      lastAttempt,
    };
  }

  // "Generate missing bills": runs generation again for an APPROVED bill run, for the billable units that have no Bill. Idempotent and safe to repeat or to run from two
  // screens at once: units that already have a Bill (issued or cancelled) are skipped before anything is calculated, each unit is created under a row lock and the database
  // refuses a second Bill for the same (bill run, unit), so no bill is duplicated and no issued bill is ever recalculated. Every attempt is audited with its failures.
  async generateMissingBills(billRunId: number, actorId?: number) {
    const before = await this.getMissingBillsSummary(billRunId);
    if (before.status !== BillRunStatus.APPROVED) throw new BadRequestException('Bills can only be generated for an APPROVED bill run');

    const result = await this.generateBillsForBillRun(billRunId, actorId, 'generate_missing');
    const unitNumbers = new Map(before.missingUnits.map((u) => [u.unitId, u.unitNumber]));
    return {
      generatedCount: result.generated.length,
      alreadyBilled: result.alreadyBilled,
      failed: result.failed.map((f) => ({ unitId: f.unitId, unitNumber: unitNumbers.get(f.unitId) ?? null, reason: f.reason })),
      summary: await this.getMissingBillsSummary(billRunId),
    };
  }

  // One Bill = one Unit + one BillRun. Each unit's generation runs in its own transaction — not one
  // giant transaction for the whole BillRun — so one unit's failure can never roll back Bills that
  // already succeeded for sibling units in the same run (see the design doc's "Performance
  // considerations" section: bounded per-property unit counts make this safe, and per-unit
  // transactions keep a single slow/failing unit from blocking the rest).
  private async generateOneBill(billRun: BillRun, unit: Unit, tariffVersion: TariffVersion | null, actorId?: number): Promise<Bill> {
    return this.dataSource.transaction(async (manager) => {
      // Row-locked re-check inside the transaction — the real duplicate-prevention guard, same
      // pattern as BillRunService.submitWithinTransaction's own pessimistic_write check. The
      // pre-filtered `pendingUnits` list above is a fast-path optimization only, never the sole
      // protection; this lock plus the DB UNIQUE index are what actually prevent a race.
      const existing = await manager
        .createQueryBuilder(Bill, 'b')
        .setLock(LOCK_MODE.PESSIMISTIC_WRITE)
        .where('b.bill_run_id = :billRunId', { billRunId: billRun.id })
        .andWhere('b.unit_id = :unitId', { unitId: unit.id })
        .getOne();
      if (existing) return existing;

      if (!tariffVersion) throw new BadRequestException(`No active tariff resolves for unit ${unit.id}`);

      const unitCustomers = await this.customerService.findByUnitId(unit.id);
      const { currentCustomer } = this.customerService.resolveCurrentCustomer(unitCustomers);
      if (!currentCustomer) throw new BadRequestException(`No current customer (tenant or owner) resolves for unit ${unit.id}`);

      const consumptionKwh = await this.calculateConsumption(unit.id, billRun.cyclePeriodStart, billRun.cyclePeriodEnd);
      if (consumptionKwh === null) throw new BadRequestException(`No qualifying meter reading found for unit ${unit.id} in this billing period`);
      // Negative consumption must never silently become zero, and must never silently produce an
      // incorrect financial Bill — block generation for this unit outright (Phase 1 guard; real
      // meter rollover/replacement handling is explicitly out of scope until real business data for
      // it exists — see this module's design doc, "Negative consumption").
      if (consumptionKwh < 0) throw new BadRequestException(`Negative consumption (${consumptionKwh} kWh) for unit ${unit.id} — blocked, not billed as zero`);

      const tiers = tariffVersion.rateType === TariffRateType.TIERED
        ? await this.tariffTiers.find({ where: { version: { id: tariffVersion.id } }, order: { tierOrder: SORT_ORDER.ASC } })
        : [];

      const calc = this.calculateCharges(consumptionKwh, tariffVersion, tiers);
      this.validateReconciliation(calc);

      let bill = manager.create(Bill, {
        billRunId: billRun.id,
        propertyId: billRun.propertyId,
        unitId: unit.id,
        customerId: currentCustomer.id,
        billingCycleMasterId: billRun.cycleMasterId,
        billingCycleVersionId: billRun.cycleVersionId,
        billingPeriodStart: billRun.cyclePeriodStart,
        billingPeriodEnd: billRun.cyclePeriodEnd,
        billIssueDate: billRun.billIssueDate,
        billDueDate: billRun.billDueDate,
        consumptionKwh: consumptionKwh.toFixed(4),
        tariffVersionId: tariffVersion.id,
        tariffRateSnapshot: calc.effectiveRate.toFixed(4),
        billingServiceFeeSnapshot: Number(tariffVersion.billingServiceFee ?? 0).toFixed(2),
        vatRateSnapshot: Number(tariffVersion.vat ?? 0).toFixed(2),
        subtotal: calc.subtotal.toFixed(2),
        vatAmount: calc.vatAmount.toFixed(2),
        totalDue: calc.totalDue.toFixed(2),
        // A generated Bill IS the customer invoice — there is no separate manual "Issue" review
        // step in this architecture (Bill Run Request/Register is the only approval gate, and it
        // already happened before generateBillsForBillRun runs at all). Issued at generation time,
        // by whichever actor triggered generation (the approver, via BillRunService.approve()).
        status: BillStatus.ISSUED,
        generatedAt: new Date(),
        generatedById: actorId ?? null,
        issuedAt: new Date(),
        issuedById: actorId ?? null,
      });
      let saved = await manager.save(Bill, bill);
      saved.businessCode = generateBusinessCode(BUSINESS_CODE_PREFIXES.INVOICE, saved.id);
      saved = await manager.save(Bill, saved);

      const lineItemEntities = calc.lineItems.map((li, i) =>
        manager.create(BillLineItem, { billId: saved.id, ...li, displayOrder: i + 1 }),
      );
      await manager.save(BillLineItem, lineItemEntities);

      return saved;
    });
  }

  /**
   * What a post-billing adjustment of an ISSUED bill would be, read-only: the consumption recomputed with the APPROVED readings on file now (the very same calculation bill generation uses)
   * against the consumption the bill stands at, and the money difference at the bill's OWN frozen figures — its line items (consumption charge, service fee, their VAT flags) and, for a
   * tiered tariff, the bill's tariff version and its tiers — with generation's own rounding. Nothing is written and the bill is never touched.
   *
   * `offset` is what earlier APPROVED adjustments of the same bill already moved (kWh and money): the new difference is measured from the bill as it stands after them, never twice.
   */
  async previewAdjustment(
    billId: number,
    offset: { kwh: number; subtotal: number; vat: number; total: number } = { kwh: 0, subtotal: 0, vat: 0, total: 0 },
  ): Promise<AdjustmentPreview> {
    const bill = await this.bills.findOne({ where: { id: billId } });
    if (!bill) throw new NotFoundException(ERROR_MESSAGES.BILL_NOT_FOUND ?? 'Bill not found');
    if (bill.status === BillStatus.CANCELLED) throw new BadRequestException('A cancelled bill cannot be adjusted.');
    const base = { billId: bill.id, unitId: bill.unitId, propertyId: bill.propertyId, customerId: bill.customerId, periodStart: String(bill.billingPeriodStart).slice(0, 10), periodEnd: String(bill.billingPeriodEnd).slice(0, 10) };

    const consumption = await this.previewConsumption(bill.unitId, base.periodStart, base.periodEnd);
    if (consumption.kind === 'blocked') return { ok: false, ...base, reason: consumption.reason };

    const items = await this.lineItems.find({ where: { billId: bill.id }, order: { displayOrder: SORT_ORDER.ASC } });
    const consumptionLine = items.find((i) => i.lineType === BillLineItemType.CONSUMPTION_CHARGE);
    const feeLine = items.find((i) => i.lineType === BillLineItemType.BILLING_SERVICE_FEE);
    if (!consumptionLine) return { ok: false, ...base, reason: 'The bill has no consumption charge line, so its charge cannot be recomputed.' };

    const rate = Number(bill.tariffRateSnapshot);
    const vatRate = Number(bill.vatRateSnapshot);
    const fee = feeLine ? Number(feeLine.amount) : 0;
    const consumptionTaxable = !!consumptionLine.taxable;
    const feeTaxable = !!feeLine?.taxable;

    // the position the bill stands at now: as issued, plus what approved adjustments already moved
    const baselineKwh = round4(Number(bill.consumptionKwh) + offset.kwh);
    const baselineSubtotal = round2(Number(bill.subtotal) + offset.subtotal);
    const baselineVat = round2(Number(bill.vatAmount) + offset.vat);
    const baselineTotal = round2(Number(bill.totalDue) + offset.total);

    // the consumption charge for the recomputed consumption: generation's own arithmetic
    let newCharge: number;
    let method: string;
    const version = await this.dataSource.getRepository(TariffVersion).findOne({ where: { id: bill.tariffVersionId } });
    if (version && version.rateType === TariffRateType.TIERED) {
      const tiers = await this.tariffTiers.find({ where: { version: { id: version.id } }, order: { tierOrder: SORT_ORDER.ASC } });
      newCharge = this.calculateCharges(consumption.consumptionKwh, version, tiers).consumptionCharge;
      method = `the bill's tiered tariff (${tiers.length} tiers)`;
    } else {
      newCharge = round2(consumption.consumptionKwh * rate);
      method = `the bill's flat rate ${rate.toFixed(4)} per kWh`;
    }
    const newSubtotal = round2(newCharge + fee);
    const newVat = round2(((consumptionTaxable ? newCharge : 0) + (feeTaxable ? fee : 0)) * (vatRate / 100));
    const newTotal = round2(newSubtotal + newVat);

    const deltaKwh = round4(consumption.consumptionKwh - baselineKwh);
    const subtotalDelta = round2(newSubtotal - baselineSubtotal);
    const vatDelta = round2(newVat - baselineVat);
    const totalDelta = round2(newTotal - baselineTotal);
    return {
      ok: true,
      ...base,
      originalConsumptionKwh: baselineKwh,
      recalculatedConsumptionKwh: consumption.consumptionKwh,
      deltaConsumptionKwh: deltaKwh,
      tariffRate: rate,
      vatRate,
      taxable: consumptionTaxable,
      subtotalDelta,
      vatDelta,
      totalDelta,
      direction: totalDelta > 0 ? 'debit' : totalDelta < 0 ? 'credit' : 'none',
      calcNote: `Recomputed from the approved readings now on file, at ${method}; the bill as issued${offset.total !== 0 ? ' and its earlier approved adjustments' : ''} is the starting point.`,
    };
  }

  // Consumption of ONE unit for the billing period.
  //
  // A unit whose meter was REPLACED inside the period (a hand-over between two of its meter assignments lies within
  // periodStart..periodEnd) is measured meter by meter and added up: the old meter from the period's opening reading to the final reading
  // recorded when it came off, the new meter from the opening reading recorded when it took over to the period's closing reading. A
  // reading of one meter is NEVER subtracted from a reading of another (see meter-replacement-consumption.util.ts for the rules).
  // When a boundary reading is missing, inconsistent or backwards the unit is BLOCKED with the reason (same per-unit failure channel as
  // every other generation failure), never billed from a guess.
  //
  // Every other unit — no assignment history, one meter, a replacement entirely before or after the period — goes down the ORIGINAL
  // single-meter path below (calculateSingleMeterConsumption), which is byte-for-byte what it was before meter replacement support.
  // Bills are only ever created here; nothing in this path writes or deletes a reading.
  //
  // One more refusal, for those units: when the unit's readings in the period come from MORE THAN ONE meter and its assignments show no
  // replacement between them, the original newest-minus-oldest subtraction would mix two registers, so the unit is blocked (the meters are
  // named). Units whose readings come from one meter are unaffected, and readiness applies the very same rule (meter-replacement-consumption.util.ts).
  private async calculateConsumption(unitId: number, periodStart: string, periodEnd: string): Promise<number | null> {
    const period = { start: periodStart, end: periodEnd };
    const plan = planMeterChain(await this.loadUnitAssignments(unitId), period);
    if (plan.kind === 'single') {
      // One meter in the period: the ORIGINAL calculation below applies — provided every reading it will subtract comes from that ONE meter.
      // Readings of two meters with no replacement recorded between them would be subtracted across two registers (negative, or silently
      // wrong): the unit is blocked instead, with the meters named. Read-only; no reading or assignment is touched.
      const mixed = mixedMeterBlock(await this.loadReadingMeterGroups(unitId, periodStart, periodEnd), period);
      if (mixed) throw new BadRequestException(this.unitBlockedMessage(unitId, period, mixed.reason));
      return this.calculateSingleMeterConsumption(unitId, periodStart, periodEnd);
    }
    if (plan.kind === 'blocked') throw new BadRequestException(this.unitBlockedMessage(unitId, period, plan.reason));

    const readings = await this.loadPeriodReadings(unitId, periodStart, periodEnd);
    const events = await this.loadVerifiedEvents([...new Set(plan.segments.map((s) => s.assignment.subMeterId))], periodEnd);
    const result = computeChainConsumption(plan.segments, readings, period, events);
    if (result.kind === 'blocked') throw new BadRequestException(this.unitBlockedMessage(unitId, period, result.reason));

    const parts = result.segments
      .map((s) => `${s.subMeterCode ?? `#${s.subMeterId}`}: ${s.opening} (${s.openingFrom}) to ${s.closing} (${s.closingFrom}) = ${s.consumption}`)
      .join(' + ');
    this.logger.log(`Unit ${unitId} had a meter change in ${periodStart} to ${periodEnd} — measured per meter: ${parts} = ${result.consumption} kWh`);
    if (result.ignoredReadings > 0) {
      this.logger.warn(
        `Unit ${unitId}: ${result.ignoredReadings} reading(s) dated in ${periodStart} to ${periodEnd} belong to no meter of its meter change (another meter, or outside that meter's dates) and were left out`,
      );
    }
    return result.consumption;
  }

  // The failure sentence of a unit whose meter data cannot be billed. It reaches the generation audit entry (with the unit) and whoever runs
  // "Generate missing bills", so it says what is wrong (the rule's own sentence) and what to do once it is fixed.
  private unitBlockedMessage(unitId: number, period: { start: string; end: string }, reason: string): string {
    return `Cannot bill unit ${unitId} for ${period.start} to ${period.end} — blocked, not billed: ${reason} Once it is corrected, use "Generate missing bills" on the bill run.`;
  }

  // The meters behind the unit's readings in the period: the EXACT rows the single-meter query below reads (this unit, reading_date BETWEEN the
  // period), grouped by meter. Read-only; used only to refuse a subtraction across two registers (mixedMeterBlock).
  private async loadReadingMeterGroups(unitId: number, periodStart: string, periodEnd: string): Promise<MeterReadingGroup[]> {
    const rows = await this.meterReadings
      .createQueryBuilder('r')
      .leftJoin('r.subMeter', 'sm')
      .select('r.sub_meter_id', 'subMeterId')
      .addSelect('sm.business_code', 'subMeterCode')
      .addSelect('COUNT(*)', 'readings')
      .addSelect("MIN(DATE_FORMAT(r.reading_date, '%Y-%m-%d'))", 'firstDate')
      .addSelect("MAX(DATE_FORMAT(r.reading_date, '%Y-%m-%d'))", 'lastDate')
      .where('r.unit_id = :unitId', { unitId })
      .andWhere('r.reading_date BETWEEN :periodStart AND :periodEnd', { periodStart, periodEnd })
      .andWhere('r.sub_meter_id IS NOT NULL')
      .andWhere('r.approval_status = :approved', { approved: ReadingApprovalStatus.APPROVED })
      .andWhere('r.reading_value IS NOT NULL')
      .andWhere('r.deleted_at IS NULL')
      .groupBy('r.sub_meter_id')
      .addGroupBy('sm.business_code')
      .getRawMany<{ subMeterId: number | string; subMeterCode: string | null; readings: number | string; firstDate: string; lastDate: string }>();
    return rows.map((r) => ({
      subMeterId: Number(r.subMeterId),
      subMeterCode: r.subMeterCode ?? null,
      readings: Number(r.readings),
      firstDate: r.firstDate,
      lastDate: r.lastDate,
    }));
  }

  // Every period a meter measured this unit (history, never edited away). Read-only. `deleted_at` is explicit even though TypeORM adds it.
  private async loadUnitAssignments(unitId: number): Promise<UnitAssignmentFact[]> {
    const rows = await this.meterAssignments
      .createQueryBuilder('a')
      .leftJoin('a.subMeter', 'sm')
      .select('a.id', 'id')
      .addSelect('a.sub_meter_id', 'subMeterId')
      .addSelect('sm.business_code', 'subMeterCode')
      .addSelect("DATE_FORMAT(a.effective_from, '%Y-%m-%d')", 'effectiveFrom')
      .addSelect("DATE_FORMAT(a.effective_to, '%Y-%m-%d')", 'effectiveTo')
      .addSelect('a.initial_reading', 'initialReading')
      .addSelect('a.final_reading', 'finalReading')
      .where('a.unit_id = :unitId', { unitId })
      .andWhere('a.deleted_at IS NULL')
      .orderBy('a.effective_from', SORT_ORDER.ASC)
      .addOrderBy('a.id', SORT_ORDER.ASC)
      .getRawMany<{
        id: number | string;
        subMeterId: number | string;
        subMeterCode: string | null;
        effectiveFrom: string;
        effectiveTo: string | null;
        initialReading: string | null;
        finalReading: string | null;
      }>();
    return rows.map((r) => ({
      id: Number(r.id),
      unitId,
      subMeterId: Number(r.subMeterId),
      subMeterCode: r.subMeterCode ?? null,
      effectiveFrom: r.effectiveFrom,
      effectiveTo: r.effectiveTo ?? null,
      initialReading: readingNumber(r.initialReading),
      finalReading: readingNumber(r.finalReading),
    }));
  }

  // The unit's stored readings inside the period, with the meter that sent each (same filter shape as the single-meter query: this unit,
  // reading_date BETWEEN period start and end). Read-only; which of them count for which meter is decided by the pure calculator.
  private async loadPeriodReadings(unitId: number, periodStart: string, periodEnd: string): Promise<PeriodReadingFact[]> {
    const rows = await this.meterReadings
      .createQueryBuilder('r')
      .select('r.id', 'id')
      .addSelect('r.sub_meter_id', 'subMeterId')
      .addSelect("DATE_FORMAT(r.reading_date, '%Y-%m-%d')", 'readingDate')
      .addSelect('r.reading_value', 'readingValue')
      .addSelect('r.approval_status', 'approvalStatus')
      .where('r.unit_id = :unitId', { unitId })
      .andWhere('r.reading_date BETWEEN :periodStart AND :periodEnd', { periodStart, periodEnd })
      .andWhere('r.deleted_at IS NULL')
      .orderBy('r.reading_date', SORT_ORDER.ASC)
      .getRawMany<{ id: number | string; subMeterId: number | string | null; readingDate: string; readingValue: string | null; approvalStatus: string | null }>();
    return rows.map((r) => ({
      id: Number(r.id),
      subMeterId: r.subMeterId === null || r.subMeterId === undefined ? null : Number(r.subMeterId),
      readingDate: r.readingDate,
      readingValue: readingNumber(r.readingValue),
      rejected: r.approvalStatus !== ReadingApprovalStatus.APPROVED,
    }));
  }

  // ── The single-meter calculation (calculateConsumption above dispatches here for every unit with no meter hand-over in the period). Two or more readings in the
  // period: UNCHANGED — newest minus oldest. Exactly one reading: see consumptionFromSingleReading below. ──
  // Real consumption calculation, reusing the SAME rule already used by MeterService
  // (meter.service.ts: consumption = closing - opening) rather than a second, divergent
  // implementation — see this module's design doc, "Negative consumption," for why this is
  // explicitly flagged rather than silently trusted. "Qualifying readings" = MeterReading rows for
  // this unit with reading_date inside the billing period, ordered by date (same filter shape as
  // BillingReadinessService.getReadingCountsByUnitId, just returning the actual rows here instead
  // of a count, since the value itself is needed, not just presence).
  private async calculateSingleMeterConsumption(unitId: number, periodStart: string, periodEnd: string): Promise<number | null> {
    // Only APPROVED readings with a value enter a bill: one that is still pending (it arrived after the bill run was approved, or was sent back) or rejected is never used, so a bill can
    // never be built on a reading nobody has accepted — "Generate missing bills" run days later included.
    const readings = await this.meterReadings
      .createQueryBuilder('r')
      .leftJoinAndSelect('r.subMeter', 'sm')
      .where('r.unit_id = :unitId', { unitId })
      .andWhere('r.reading_date BETWEEN :periodStart AND :periodEnd', { periodStart, periodEnd })
      .andWhere('r.approval_status = :approved', { approved: ReadingApprovalStatus.APPROVED })
      .andWhere('r.reading_value IS NOT NULL')
      .orderBy('r.reading_date', SORT_ORDER.DESC)
      .getMany();

    if (readings.length === 0) return null;
    const closing = Number(readings[0].readingValue);
    // A verified reset / roll-over / baseline correction of the meter inside the stretch splits it into two registers (see consumptionAcrossEvents).
    const meterId = readings[0].subMeter?.id ?? null;
    const events = meterId !== null ? ((await this.loadVerifiedEvents([meterId], periodEnd)).get(meterId) ?? []) : [];
    // One reading in the period has no opening INSIDE it: where its opening comes from (the previous valid reading, or a verified commissioning baseline) — and whether it
    // may be used at all — is decided by the shared opening rules (billing-readiness/opening-reading.rules.ts).
    if (readings.length === 1) return this.consumptionFromSingleReading(unitId, readings[0], periodStart, periodEnd, events);
    const oldest = readings[readings.length - 1];
    return this.consumptionBetween(unitId, Number(oldest.readingValue), oldest.readingDate, closing, readings[0].readingDate, events);
  }

  /** closing − opening, measured around any VERIFIED register event between the two readings (a reset, roll-over or baseline correction is not consumption). A contradiction blocks the unit. */
  private consumptionBetween(unitId: number, opening: number, openingDate: string, closing: number, closingDate: string, events: readonly EventPoint[]): number {
    const inside = events.filter((e) => e.eventDate > String(openingDate).slice(0, 10) && e.eventDate <= String(closingDate).slice(0, 10));
    if (inside.length === 0) return closing - opening;
    const across = consumptionAcrossEvents(opening, closing, inside);
    if (across.kind === 'blocked') throw new BadRequestException(`Cannot bill unit ${unitId}: the meter ${across.reason}. Correct or re-verify the event, or the readings.`);
    return across.consumption;
  }

  /** The VERIFIED register events (never a proposed or rejected one) of these meters dated on or before `upTo`, by meter. */
  private async loadVerifiedEvents(subMeterIds: number[], upTo: string): Promise<Map<number, EventPoint[]>> {
    return queryVerifiedEvents(this.dataSource, subMeterIds, upTo);
  }

  /**
   * What bill generation WOULD measure for a unit and period right now — the very same calculation, read-only — or why it would refuse (`blocked`). Post-billing adjustments use it to
   * recompute an issued bill's consumption with the readings that arrived later; nothing is written.
   */
  async previewConsumption(unitId: number, periodStart: string, periodEnd: string): Promise<{ kind: 'ok'; consumptionKwh: number } | { kind: 'blocked'; reason: string }> {
    try {
      const kwh = await this.calculateConsumption(unitId, periodStart, periodEnd);
      if (kwh === null) return { kind: 'blocked', reason: 'No qualifying (approved) meter reading was found in the period.' };
      return { kind: 'ok', consumptionKwh: kwh };
    } catch (err) {
      return { kind: 'blocked', reason: err instanceof Error ? err.message : String(err) };
    }
  }

  // BILLING_READINESS_BUSINESS_RULES_CONFIRMATION.md item 5 (D6): ONE valid reading in the window satisfies readiness, so generation must be able to bill it. Consumption is
  // still closing - opening (the approved formula, untouched); only WHERE the opening comes from changes when the window holds a single reading, and it is decided by ONE
  // shared set of rules that readiness applies as well (billing-readiness/opening-reading.rules.ts, loaded by OpeningReadingService):
  //   - the previous valid reading of the SAME meter under a CONTINUOUS assignment, no older than the start of the preceding billing window; or
  //   - a VERIFIED commissioning baseline (the assignment's initial_reading, vouched for by the audit trail) when the meter has no earlier reading;
  // and otherwise the unit is NOT billed automatically: it fails with "Manual review required (<code>)" and the reason, is listed under "Generate missing bills", and the whole
  // accumulated difference is never charged to this cycle. Nothing is invented or estimated; no reading is written. A single reading that is itself not accepted (pending /
  // rejected / no value) is refused exactly as before ("No qualifying meter reading found").
  private async consumptionFromSingleReading(unitId: number, closingReading: MeterReading, periodStart: string, periodEnd: string, events: readonly EventPoint[] = []): Promise<number | null> {
    const closing = readingNumber(closingReading.readingValue);
    if (closing === null) return null;
    const window = { start: periodStart, end: periodEnd };
    const verdict = (await this.openings.resolveForUnits([unitId], window)).get(unitId);
    if (!verdict) return null;
    if (verdict.kind === 'review') throw new BadRequestException(this.manualReviewMessage(unitId, window, verdict.code, verdict.reason));
    const source = verdict.source === 'previous_reading' ? 'the previous valid reading of the same meter' : 'the verified commissioning baseline of the meter assignment';
    this.logger.log(
      `Unit ${unitId}: one reading in ${periodStart} to ${periodEnd} (${closing}); opening taken from ${source} dated ${verdict.date} (${verdict.value}) = ${closing - verdict.value} kWh`,
    );
    return this.consumptionBetween(unitId, verdict.value, verdict.date, closing, closingReading.readingDate, events);
  }

  // The failure sentence of a unit whose single reading cannot be billed automatically. Like every other per-unit failure it reaches the generation audit entry (with the
  // unit) and the "Generate missing bills" list; the code is stable, the rest says what is wrong and what to do once it is corrected.
  private manualReviewMessage(unitId: number, period: { start: string; end: string }, code: OpeningReviewCode, reason: string): string {
    return `Manual review required (${code}) for unit ${unitId}, ${period.start} to ${period.end} — not billed automatically: ${reason}. Once it is resolved, use "Generate missing bills" on the bill run.`;
  }

  private calculateCharges(consumptionKwh: number, tariffVersion: TariffVersion, tiers: TariffTier[]) {
    let consumptionCharge: number;
    let effectiveRate: number;

    if (tariffVersion.rateType === TariffRateType.FLAT) {
      effectiveRate = Number(tariffVersion.flatRate ?? 0);
      consumptionCharge = round2(consumptionKwh * effectiveRate);
    } else {
      consumptionCharge = 0;
      let remaining = consumptionKwh;
      for (const tier of tiers) {
        if (remaining <= 0) break;
        const bandMax = tier.maxKwh != null ? Number(tier.maxKwh) - Number(tier.minKwh) : remaining;
        const bandKwh = Math.min(remaining, bandMax);
        consumptionCharge += bandKwh * Number(tier.ratePerKwh);
        remaining -= bandKwh;
      }
      consumptionCharge = round2(consumptionCharge);
      // Blended effective rate for the snapshot column — informational (the real charge breakdown
      // is the line items themselves), never used to recompute the charge.
      effectiveRate = consumptionKwh > 0 ? round4(consumptionCharge / consumptionKwh) : 0;
    }

    const billingServiceFee = round2(Number(tariffVersion.billingServiceFee ?? 0));
    const subtotal = round2(consumptionCharge + billingServiceFee);

    // VAT applies PER FEE, gated by whether that fee's key is literally present in
    // vatApplicableFees — never assumed for every charge. Confirmed against real, live tariff
    // configuration: the array's real key set today is one-time/ancillary fees only
    // (activationFee, moveOutFee, nocFee, meterVerificationFee, billingServiceFee, meterRentalFee)
    // — 'consumptionCharge'/'flatRate' has never appeared in any real vat_applicable_fees value in
    // this database, so consumption is currently never VAT-gated by this mechanism. This is a real,
    // data-driven finding, not an assumption — see the module's design doc.
    const vatApplicableFees = tariffVersion.vatApplicableFees ?? [];
    const vatRate = Number(tariffVersion.vat ?? 0);
    const consumptionTaxable = vatApplicableFees.includes('consumptionCharge') || vatApplicableFees.includes('flatRate');
    const serviceFeeTaxable = vatApplicableFees.includes('billingServiceFee');

    const vatableAmount = (consumptionTaxable ? consumptionCharge : 0) + (serviceFeeTaxable ? billingServiceFee : 0);
    const vatAmount = round2(vatableAmount * (vatRate / 100));
    const totalDue = round2(subtotal + vatAmount);

    const lineItems: { lineType: BillLineItemType; description: string; quantity: string | null; unitRate: string | null; amount: string; taxable: boolean }[] = [
      {
        lineType: BillLineItemType.CONSUMPTION_CHARGE,
        description: `Consumption Charge (${consumptionKwh.toFixed(2)} kWh)`,
        quantity: consumptionKwh.toFixed(4),
        unitRate: effectiveRate.toFixed(4),
        amount: consumptionCharge.toFixed(2),
        taxable: consumptionTaxable,
      },
      {
        lineType: BillLineItemType.BILLING_SERVICE_FEE,
        description: 'Billing Service Fee',
        quantity: null,
        unitRate: null,
        amount: billingServiceFee.toFixed(2),
        taxable: serviceFeeTaxable,
      },
    ];
    if (vatAmount > 0) {
      lineItems.push({
        lineType: BillLineItemType.VAT,
        description: `VAT (${vatRate}%)`,
        quantity: null,
        unitRate: null,
        amount: vatAmount.toFixed(2),
        taxable: false,
      });
    }

    return { consumptionCharge, billingServiceFee, subtotal, vatAmount, totalDue, effectiveRate, lineItems };
  }

  // The line-item reconciliation invariant, enforced before persisting — mirrors the real principle
  // already established for BillRun-adjacent financial documents this session: every stored amount
  // must be independently reproducible by summing the line items, never trusted as an isolated
  // number. Throws rather than silently persisting a Bill whose numbers don't add up.
  private validateReconciliation(calc: { lineItems: { amount: string }[]; totalDue: number }): void {
    const sum = round2(calc.lineItems.reduce((s, li) => s + Number(li.amount), 0));
    if (Math.abs(sum - calc.totalDue) > 0.01) {
      throw new BadRequestException(`Reconciliation failed: line items sum to ${sum} but totalDue is ${calc.totalDue}`);
    }
  }

  async cancelBill(id: number, dto: CancelBillDto, actorId?: number): Promise<Bill> {
    return this.dataSource.transaction(async (manager) => {
      // Row-locked re-check — same pattern as generateOneBill's own pessimistic_write guard
      // (above). An unlocked findOne() here would let two concurrent cancel requests both read
      // status !== CANCELLED, both pass the check, and both write — silently overwriting the
      // first request's cancelledAt/cancelledById/cancellationReason and recording two audit
      // entries for one real cancellation. The lock makes the second request's transaction wait
      // for the first to commit, then see the now-CANCELLED status and correctly reject.
      const bill = await manager
        .createQueryBuilder(Bill, 'b')
        .setLock(LOCK_MODE.PESSIMISTIC_WRITE)
        .where('b.id = :id', { id })
        .getOne();
      if (!bill) throw new NotFoundException(ERROR_MESSAGES.BILL_NOT_FOUND);
      if (bill.status === BillStatus.CANCELLED) {
        // Same convention as WorkflowOrchestrationService's own already-processed guard — this is
        // a state conflict (someone else already cancelled it, or the client is retrying a request
        // that already succeeded), not a malformed request.
        throw new ConflictException('This bill has already been cancelled — refresh to see its current status.');
      }

      bill.status = BillStatus.CANCELLED;
      bill.cancelledAt = new Date();
      bill.cancelledById = actorId ?? null;
      bill.cancellationReason = dto.reason;
      const saved = await manager.save(Bill, bill);

      await this.auditService.record(
        { moduleName: BILLING_MANAGEMENT_AUDIT_MODULE, entityId: id, action: 'CANCEL', newValue: { status: saved.status, reason: dto.reason }, performedBy: actorId },
        manager,
      );
      return saved;
    });
  }

  // Derived display status — Overdue is NEVER stored, computed the same way at every read site
  // (list, detail, summary counts above) rather than risking drift between a stored flag and this
  // logic. Mirrors the real precedent this design is based on (no cron/daily job).
  getDisplayStatus(bill: Pick<Bill, 'status' | 'billDueDate'>): string {
    if (bill.status !== BillStatus.ISSUED) return bill.status;
    const today = new Date().toISOString().slice(0, ISO_DATE_LENGTH);
    return bill.billDueDate < today ? 'overdue' : bill.status;
  }

  private toResponseShape(bill: Bill) {
    return {
      id: bill.id,
      businessCode: bill.businessCode ?? null,
      billRunId: bill.billRunId,
      billRunBusinessCode: bill.billRun?.businessCode ?? null,
      propertyId: bill.propertyId,
      propertyName: bill.property?.name ?? null,
      communityId: bill.property?.community?.id ?? null,
      communityName: bill.property?.community?.name ?? null,
      unitId: bill.unitId,
      unitNumber: bill.unit?.unitNumber ?? null,
      customerId: bill.customerId,
      customerName: bill.customer ? `${bill.customer.fullName ?? ''}`.trim() || null : null,
      billingCycleMasterId: bill.billingCycleMasterId,
      billingCycleVersionId: bill.billingCycleVersionId,
      billingPeriodStart: bill.billingPeriodStart,
      billingPeriodEnd: bill.billingPeriodEnd,
      billIssueDate: bill.billIssueDate,
      billDueDate: bill.billDueDate,
      consumptionKwh: bill.consumptionKwh,
      tariffVersionId: bill.tariffVersionId,
      tariffRateSnapshot: bill.tariffRateSnapshot,
      billingServiceFeeSnapshot: bill.billingServiceFeeSnapshot,
      vatRateSnapshot: bill.vatRateSnapshot,
      subtotal: bill.subtotal,
      vatAmount: bill.vatAmount,
      totalDue: bill.totalDue,
      status: bill.status,
      displayStatus: this.getDisplayStatus(bill),
      generatedAt: bill.generatedAt,
      generatedById: bill.generatedById ?? null,
      issuedAt: bill.issuedAt ?? null,
      issuedById: bill.issuedById ?? null,
      cancelledAt: bill.cancelledAt ?? null,
      cancelledById: bill.cancelledById ?? null,
      cancellationReason: bill.cancellationReason ?? null,
    };
  }
}

/** What a post-billing adjustment of an issued bill would be (see BillingManagementService.previewAdjustment). */
export type AdjustmentPreview =
  | {
      ok: true;
      billId: number;
      unitId: number;
      propertyId: number;
      customerId: number;
      periodStart: string;
      periodEnd: string;
      originalConsumptionKwh: number;
      recalculatedConsumptionKwh: number;
      deltaConsumptionKwh: number;
      tariffRate: number;
      vatRate: number;
      taxable: boolean;
      subtotalDelta: number;
      vatDelta: number;
      totalDelta: number;
      direction: 'debit' | 'credit' | 'none';
      calcNote: string;
    }
  | { ok: false; billId: number; unitId: number; propertyId: number; customerId: number; periodStart: string; periodEnd: string; reason: string };

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
