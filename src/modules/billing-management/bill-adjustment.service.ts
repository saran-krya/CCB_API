import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { AUDIT_MODULE, BILL_ADJUSTMENT_AUDIT_ACTION } from '../../audit/audit.constants';
import { AuditService } from '../../audit/audit.service';
import { BUSINESS_CODE_PREFIXES, generateBusinessCode } from '../../common/utils/business-code.util';
import { paginate } from '../../common/utils/pagination.util';
import { applySearch } from '../../common/utils/search-text.util';
import { aliasColumns, applySort } from '../../common/utils/sort.util';
import { User } from '../user/entities/user.entity';
import { BillingManagementService, AdjustmentPreview } from './billing-management.service';
import {
  BILL_ADJUSTMENT_SORT_COLUMNS,
  BillAdjustmentQueryDto,
  BillAdjustmentResponse,
  CancelBillAdjustmentDto,
  CreateBillAdjustmentDto,
  RejectBillAdjustmentDto,
  ApproveBillAdjustmentDto,
} from './dto/bill-adjustment.dto';
import { BillAdjustment, BillAdjustmentStatus, BillAdjustmentTrigger } from './entities/bill-adjustment.entity';

const SORTABLE = aliasColumns('a', BILL_ADJUSTMENT_SORT_COLUMNS);

const num = (v: string | number | null | undefined): number => Number(v ?? 0);
const money = (n: number): number => Math.round(n * 100) / 100;

/**
 * Post-billing adjustments: the answer to a reading that belongs to an ISSUED bill's period but arrived (or was found wrong) after the bill was issued.
 *
 * An issued bill is a financial snapshot and is NEVER changed — not by a late reading, not by an adjustment. The difference is raised as a separate document, a credit or debit note:
 *
 *   prepare (BILL_ADJUSTMENT_CREATE)   the consumption is recomputed with the approved readings now on file by the very same calculation bill generation uses, and the money difference at the
 *                                      bill's own frozen figures; the result is frozen on the row (a draft). Only one adjustment of a bill is in progress at a time, and the figures start from the
 *                                      bill as it stands after the adjustments already approved — never twice;
 *   submit                             draft → pending approval;
 *   approve / reject (…_APPROVE)       by somebody OTHER than the person who prepared it, and only while the readings still say what they said when it was prepared — otherwise it is refused and
 *                                      has to be prepared again; an approved adjustment is final;
 *   cancel                             the author withdraws a draft or a pending adjustment.
 * Every step is audited with who, when, the figures and the reason.
 */
@Injectable()
export class BillAdjustmentService {
  constructor(
    @InjectRepository(BillAdjustment) private readonly adjustments: Repository<BillAdjustment>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly billing: BillingManagementService,
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
  ) {}

  // ───────────────────────────────────────── reads ─────────────────────────────────────────

  async list(query: BillAdjustmentQueryDto) {
    const qb = this.baseQuery();
    if (query.billId) qb.andWhere('a.billId = :billId', { billId: query.billId });
    if (query.unitId) qb.andWhere('a.unitId = :unitId', { unitId: query.unitId });
    if (query.propertyId) qb.andWhere('a.propertyId = :propertyId', { propertyId: query.propertyId });
    if (query.status) qb.andWhere('a.status = :status', { status: query.status });
    if (query.triggerType) qb.andWhere('a.triggerType = :triggerType', { triggerType: query.triggerType });
    applySearch(qb, ['a.businessCode', 'a.reason', 'b.businessCode', 'u.unitNumber', 'p.name'], query.search);
    applySort(qb, SORTABLE, query, { key: 'createdAt' });
    qb.addOrderBy('a.id', 'DESC');
    const result = await paginate(qb, query);
    const names = await this.userNames(result.items.flatMap((a) => [a.createdById, a.reviewedById]));
    return { ...result, items: result.items.map((a) => this.toResponse(a, names)) };
  }

  async findOne(id: number): Promise<BillAdjustmentResponse> {
    const row = await this.baseQuery().where('a.id = :id', { id }).getOne();
    if (!row) throw new NotFoundException('Bill adjustment not found');
    return this.toResponse(row, await this.userNames([row.createdById, row.reviewedById]));
  }

  async forBill(billId: number): Promise<BillAdjustmentResponse[]> {
    const rows = await this.baseQuery().where('a.billId = :billId', { billId }).orderBy('a.id', 'DESC').getMany();
    const names = await this.userNames(rows.flatMap((a) => [a.createdById, a.reviewedById]));
    return rows.map((a) => this.toResponse(a, names));
  }

  /** What an adjustment of the bill would be right now (nothing is written). */
  async preview(billId: number): Promise<AdjustmentPreview> {
    return this.billing.previewAdjustment(billId, await this.approvedOffset(billId));
  }

  // ───────────────────────────────────────── actions ─────────────────────────────────────────

  async create(dto: CreateBillAdjustmentDto, actorId?: number): Promise<BillAdjustmentResponse> {
    const inProgress = await this.adjustments.count({ where: { billId: dto.billId, status: In([BillAdjustmentStatus.DRAFT, BillAdjustmentStatus.PENDING_APPROVAL]) } });
    if (inProgress > 0) throw new ConflictException('This bill already has an adjustment in progress: finish it (approve, reject) or cancel it before preparing another.');
    const preview = await this.preview(dto.billId);
    if (!preview.ok) throw new BadRequestException(`The adjustment cannot be computed: ${preview.reason}`);
    if (preview.deltaConsumptionKwh === 0 && preview.totalDelta === 0) {
      throw new BadRequestException('Nothing to adjust: the consumption recomputed from the readings on file equals what the bill stands at.');
    }

    const saved = await this.dataSource.transaction(async (manager) => {
      const row = await manager.save(
        BillAdjustment,
        manager.create(BillAdjustment, {
          billId: preview.billId,
          unitId: preview.unitId,
          propertyId: preview.propertyId,
          customerId: preview.customerId,
          triggerType: dto.triggerType ?? BillAdjustmentTrigger.LATE_READING,
          triggerReadingIds: dto.triggerReadingIds ?? null,
          periodStart: preview.periodStart,
          periodEnd: preview.periodEnd,
          originalConsumptionKwh: preview.originalConsumptionKwh.toFixed(4),
          recalculatedConsumptionKwh: preview.recalculatedConsumptionKwh.toFixed(4),
          deltaConsumptionKwh: preview.deltaConsumptionKwh.toFixed(4),
          tariffRate: preview.tariffRate.toFixed(4),
          vatRate: preview.vatRate.toFixed(2),
          taxable: preview.taxable,
          subtotalDelta: preview.subtotalDelta.toFixed(2),
          vatDelta: preview.vatDelta.toFixed(2),
          totalDelta: preview.totalDelta.toFixed(2),
          direction: preview.direction,
          status: BillAdjustmentStatus.DRAFT,
          reason: dto.reason.trim(),
          calcNote: preview.calcNote.slice(0, 500),
          createdById: actorId ?? null,
        }),
      );
      row.businessCode = generateBusinessCode(BUSINESS_CODE_PREFIXES.BILL_ADJUSTMENT, row.id);
      await manager.update(BillAdjustment, row.id, { businessCode: row.businessCode });
      await this.record(manager, row.id, BILL_ADJUSTMENT_AUDIT_ACTION.CREATE, null, this.snapshot(row), actorId);
      return row;
    });
    return this.findOne(saved.id);
  }

  async submit(id: number, actorId?: number): Promise<BillAdjustmentResponse> {
    await this.dataSource.transaction(async (manager) => {
      const row = await this.lock(manager, id);
      if (row.status !== BillAdjustmentStatus.DRAFT) throw new ConflictException(`Only a draft can be submitted; this adjustment is ${row.status.replace('_', ' ')}.`);
      const before = this.snapshot(row);
      await manager.update(BillAdjustment, id, { status: BillAdjustmentStatus.PENDING_APPROVAL, submittedById: actorId ?? null, submittedAt: new Date() });
      await this.record(manager, id, BILL_ADJUSTMENT_AUDIT_ACTION.SUBMIT, before, { ...before, status: BillAdjustmentStatus.PENDING_APPROVAL }, actorId);
    });
    return this.findOne(id);
  }

  async approve(id: number, dto: ApproveBillAdjustmentDto, actorId?: number): Promise<BillAdjustmentResponse> {
    await this.dataSource.transaction(async (manager) => {
      const row = await this.lock(manager, id);
      if (row.status !== BillAdjustmentStatus.PENDING_APPROVAL) throw new ConflictException(`Only a pending adjustment can be approved; this one is ${row.status.replace('_', ' ')}.`);
      this.assertNotAuthor(row, actorId, 'approved');
      // the readings must still say what they said when it was prepared
      const offset = await this.approvedOffset(row.billId, id, manager);
      const now = await this.billing.previewAdjustment(row.billId, offset);
      if (!now.ok) throw new ConflictException(`The adjustment can no longer be computed: ${now.reason}`);
      if (now.recalculatedConsumptionKwh.toFixed(4) !== num(row.recalculatedConsumptionKwh).toFixed(4) || now.totalDelta.toFixed(2) !== num(row.totalDelta).toFixed(2)) {
        throw new ConflictException(
          `The readings changed since this adjustment was prepared (it was ${num(row.recalculatedConsumptionKwh)} kWh / ${num(row.totalDelta)}, it would now be ${now.recalculatedConsumptionKwh} kWh / ${now.totalDelta}). Cancel it and prepare a new one.`,
        );
      }
      const before = this.snapshot(row);
      await manager.update(BillAdjustment, id, { status: BillAdjustmentStatus.APPROVED, reviewedById: actorId ?? null, reviewedAt: new Date(), reviewNotes: dto.notes?.trim() || null });
      await this.record(manager, id, BILL_ADJUSTMENT_AUDIT_ACTION.APPROVE, before, { ...before, status: BillAdjustmentStatus.APPROVED, notes: dto.notes?.trim() || null }, actorId);
    });
    return this.findOne(id);
  }

  async reject(id: number, dto: RejectBillAdjustmentDto, actorId?: number): Promise<BillAdjustmentResponse> {
    await this.dataSource.transaction(async (manager) => {
      const row = await this.lock(manager, id);
      if (row.status !== BillAdjustmentStatus.PENDING_APPROVAL) throw new ConflictException(`Only a pending adjustment can be rejected; this one is ${row.status.replace('_', ' ')}.`);
      this.assertNotAuthor(row, actorId, 'rejected');
      const before = this.snapshot(row);
      await manager.update(BillAdjustment, id, { status: BillAdjustmentStatus.REJECTED, reviewedById: actorId ?? null, reviewedAt: new Date(), reviewNotes: dto.notes.trim() });
      await this.record(manager, id, BILL_ADJUSTMENT_AUDIT_ACTION.REJECT, before, { ...before, status: BillAdjustmentStatus.REJECTED, notes: dto.notes.trim() }, actorId);
    });
    return this.findOne(id);
  }

  async cancel(id: number, dto: CancelBillAdjustmentDto, actorId?: number): Promise<BillAdjustmentResponse> {
    await this.dataSource.transaction(async (manager) => {
      const row = await this.lock(manager, id);
      if (row.status !== BillAdjustmentStatus.DRAFT && row.status !== BillAdjustmentStatus.PENDING_APPROVAL) throw new ConflictException(`Only a draft or a pending adjustment can be cancelled; this one is ${row.status.replace('_', ' ')}.`);
      if (actorId !== undefined && row.createdById !== null && row.createdById !== actorId) throw new ForbiddenException('Only the person who prepared an adjustment can withdraw it.');
      const before = this.snapshot(row);
      await manager.update(BillAdjustment, id, { status: BillAdjustmentStatus.CANCELLED, reviewNotes: dto.reason.trim() });
      await this.record(manager, id, BILL_ADJUSTMENT_AUDIT_ACTION.CANCEL, before, { ...before, status: BillAdjustmentStatus.CANCELLED, reason: dto.reason.trim() }, actorId);
    });
    return this.findOne(id);
  }

  // ───────────────────────────────────────── internals ─────────────────────────────────────────

  /** What the approved adjustments of a bill already moved (optionally leaving one out): kWh and money. */
  private async approvedOffset(billId: number, exceptId?: number, manager?: EntityManager): Promise<{ kwh: number; subtotal: number; vat: number; total: number }> {
    const db = manager ?? this.dataSource;
    const rows: Array<{ kwh: string | null; subtotal: string | null; vat: string | null; total: string | null }> = await db.query(
      `SELECT SUM(delta_consumption_kwh) AS kwh, SUM(subtotal_delta) AS subtotal, SUM(vat_delta) AS vat, SUM(total_delta) AS total
         FROM bill_adjustments WHERE bill_id = ? AND status = 'approved' AND deleted_at IS NULL ${exceptId ? 'AND id <> ?' : ''}`,
      exceptId ? [billId, exceptId] : [billId],
    );
    const r = rows[0];
    return { kwh: num(r?.kwh), subtotal: money(num(r?.subtotal)), vat: money(num(r?.vat)), total: money(num(r?.total)) };
  }

  private assertNotAuthor(row: BillAdjustment, actorId: number | undefined, verb: string): void {
    if (actorId !== undefined && (row.createdById === actorId || row.submittedById === actorId)) {
      throw new ForbiddenException(`An adjustment is ${verb} by somebody other than the person who prepared or submitted it.`);
    }
  }

  private async lock(manager: EntityManager, id: number): Promise<BillAdjustment> {
    await manager.createQueryBuilder(BillAdjustment, 'a').setLock('pessimistic_write').where('a.id = :id', { id }).getOne();
    const row = await manager.findOne(BillAdjustment, { where: { id } });
    if (!row) throw new NotFoundException('Bill adjustment not found');
    return row;
  }

  private snapshot(row: BillAdjustment) {
    return {
      id: row.id,
      businessCode: row.businessCode ?? null,
      billId: row.billId,
      status: row.status,
      originalConsumptionKwh: num(row.originalConsumptionKwh),
      recalculatedConsumptionKwh: num(row.recalculatedConsumptionKwh),
      deltaConsumptionKwh: num(row.deltaConsumptionKwh),
      subtotalDelta: num(row.subtotalDelta),
      vatDelta: num(row.vatDelta),
      totalDelta: num(row.totalDelta),
      direction: row.direction,
      reason: row.reason,
    };
  }

  private async record(manager: EntityManager, id: number, action: string, oldValue: unknown, newValue: unknown, actorId?: number): Promise<void> {
    await this.audit.record({ moduleName: AUDIT_MODULE.BILLING_MANAGEMENT, entityId: id, action, oldValue: oldValue ?? undefined, newValue, performedBy: actorId }, manager);
  }

  private baseQuery() {
    return this.adjustments.createQueryBuilder('a').leftJoinAndSelect('a.bill', 'b').leftJoinAndSelect('b.unit', 'u').leftJoinAndSelect('b.property', 'p');
  }

  private async userNames(ids: Array<number | null | undefined>): Promise<Map<number, string>> {
    const distinct = [...new Set(ids.filter((i): i is number => typeof i === 'number'))];
    const map = new Map<number, string>();
    if (distinct.length === 0) return map;
    for (const u of await this.users.find({ where: { id: In(distinct) }, select: ['id', 'firstName', 'lastName', 'email'] })) {
      map.set(u.id, `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() || u.email);
    }
    return map;
  }

  private toResponse(a: BillAdjustment, names: Map<number, string>): BillAdjustmentResponse {
    return {
      id: a.id,
      businessCode: a.businessCode ?? null,
      billId: a.billId,
      billReference: a.bill?.businessCode ?? null,
      unitId: a.unitId,
      unitNumber: a.bill?.unit?.unitNumber ?? null,
      propertyId: a.propertyId,
      propertyName: a.bill?.property?.name ?? null,
      customerId: a.customerId,
      triggerType: a.triggerType,
      triggerReadingIds: a.triggerReadingIds ?? [],
      periodStart: String(a.periodStart).slice(0, 10),
      periodEnd: String(a.periodEnd).slice(0, 10),
      originalConsumptionKwh: num(a.originalConsumptionKwh),
      recalculatedConsumptionKwh: num(a.recalculatedConsumptionKwh),
      deltaConsumptionKwh: num(a.deltaConsumptionKwh),
      tariffRate: num(a.tariffRate),
      vatRate: num(a.vatRate),
      taxable: !!a.taxable,
      subtotalDelta: num(a.subtotalDelta),
      vatDelta: num(a.vatDelta),
      totalDelta: num(a.totalDelta),
      direction: a.direction,
      status: a.status,
      reason: a.reason,
      calcNote: a.calcNote ?? null,
      createdById: a.createdById ?? null,
      createdByName: a.createdById ? (names.get(a.createdById) ?? null) : null,
      createdAt: a.createdAt,
      submittedAt: a.submittedAt ?? null,
      reviewedById: a.reviewedById ?? null,
      reviewedByName: a.reviewedById ? (names.get(a.reviewedById) ?? null) : null,
      reviewedAt: a.reviewedAt ?? null,
      reviewNotes: a.reviewNotes ?? null,
    };
  }
}
