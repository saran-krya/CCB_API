import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { Bill } from './bill.entity';

export enum BillAdjustmentTrigger {
  /** A reading dated inside the billed period arrived after the bill was issued. */
  LATE_READING = 'late_reading',
  /** A reading of the billed period was found to be wrong after the bill was issued. */
  READING_CORRECTION = 'reading_correction',
  MANUAL = 'manual',
}

export enum BillAdjustmentStatus {
  /** Prepared (the figures are computed and frozen), not yet sent for approval. */
  DRAFT = 'draft',
  PENDING_APPROVAL = 'pending_approval',
  /** Approved by a second person: a final credit / debit note. */
  APPROVED = 'approved',
  REJECTED = 'rejected',
  /** Withdrawn by its author before approval. */
  CANCELLED = 'cancelled',
}

/** A debit adds to what the customer owes, a credit reduces it. `none` = the recomputation changes nothing. */
export type BillAdjustmentDirection = 'debit' | 'credit' | 'none';

/**
 * A post-billing adjustment of an ISSUED bill. The bill is a financial snapshot and is never changed: when readings that belong to its period arrive (or are found wrong) after it was
 * issued, the difference is raised as a separate document — a credit or debit note — that is prepared, reviewed and approved like any other money decision.
 *
 * The figures are computed ONCE, when the adjustment is prepared, and frozen on the row: the consumption the bill was issued with (`original_consumption_kwh`), the consumption
 * recomputed with the readings available now by the very same rules bill generation uses (`recalculated_consumption_kwh`), and the money difference at the bill's OWN tariff
 * snapshot (its rate and VAT as issued — never today's tariff). Approval needs a second person holding the approve permission (never the author); an approved adjustment is final.
 */
@Entity('bill_adjustments')
@Index('UQ_ba_business_code', ['businessCode'], { unique: true })
@Index('IDX_ba_bill', ['billId'])
@Index('IDX_ba_status', ['status'])
@Index('IDX_ba_unit', ['unitId'])
export class BillAdjustment extends BaseEntity {
  @Column({ name: 'business_code', type: 'varchar', length: 20, nullable: true })
  businessCode?: string | null;

  @ManyToOne(() => Bill, { nullable: false })
  @JoinColumn({ name: 'bill_id', foreignKeyConstraintName: 'FK_ba_bill' })
  bill!: Bill;

  @Column({ name: 'bill_id', type: 'int' })
  billId!: number;

  @Column({ name: 'unit_id', type: 'int' })
  unitId!: number;

  @Column({ name: 'property_id', type: 'int' })
  propertyId!: number;

  @Column({ name: 'customer_id', type: 'int' })
  customerId!: number;

  @Column({ name: 'trigger_type', type: 'varchar', length: 30 })
  triggerType!: BillAdjustmentTrigger;

  /** The readings that prompted it (ids only). */
  @Column({ name: 'trigger_reading_ids', type: 'json', nullable: true })
  triggerReadingIds!: number[] | null;

  @Column({ name: 'period_start', type: 'date' })
  periodStart!: string;

  @Column({ name: 'period_end', type: 'date' })
  periodEnd!: string;

  @Column({ name: 'original_consumption_kwh', type: 'decimal', precision: 14, scale: 4 })
  originalConsumptionKwh!: string;

  @Column({ name: 'recalculated_consumption_kwh', type: 'decimal', precision: 14, scale: 4 })
  recalculatedConsumptionKwh!: string;

  @Column({ name: 'delta_consumption_kwh', type: 'decimal', precision: 14, scale: 4 })
  deltaConsumptionKwh!: string;

  /** The bill's own frozen rate and VAT rate (never today's tariff). */
  @Column({ name: 'tariff_rate', type: 'decimal', precision: 10, scale: 4 })
  tariffRate!: string;

  @Column({ name: 'vat_rate', type: 'decimal', precision: 5, scale: 2 })
  vatRate!: string;

  @Column({ type: 'boolean', default: true })
  taxable!: boolean;

  @Column({ name: 'subtotal_delta', type: 'decimal', precision: 12, scale: 2 })
  subtotalDelta!: string;

  @Column({ name: 'vat_delta', type: 'decimal', precision: 12, scale: 2 })
  vatDelta!: string;

  @Column({ name: 'total_delta', type: 'decimal', precision: 12, scale: 2 })
  totalDelta!: string;

  @Column({ type: 'varchar', length: 10 })
  direction!: BillAdjustmentDirection;

  @Column({ type: 'varchar', length: 20, default: BillAdjustmentStatus.DRAFT })
  status!: BillAdjustmentStatus;

  @Column({ type: 'varchar', length: 1000 })
  reason!: string;

  /** How the recomputation was made, in a sentence (which readings opened and closed the period). */
  @Column({ name: 'calc_note', type: 'varchar', length: 500, nullable: true })
  calcNote?: string | null;

  @Column({ name: 'created_by_id', type: 'int', nullable: true })
  createdById?: number | null;

  @Column({ name: 'submitted_by_id', type: 'int', nullable: true })
  submittedById?: number | null;

  @Column({ name: 'submitted_at', type: 'datetime', precision: 6, nullable: true })
  submittedAt?: Date | null;

  @Column({ name: 'reviewed_by_id', type: 'int', nullable: true })
  reviewedById?: number | null;

  @Column({ name: 'reviewed_at', type: 'datetime', precision: 6, nullable: true })
  reviewedAt?: Date | null;

  @Column({ name: 'review_notes', type: 'varchar', length: 500, nullable: true })
  reviewNotes?: string | null;
}
