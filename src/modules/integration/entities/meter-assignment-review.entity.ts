import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { SubMeter } from '../../meter/entities/sub-meter.entity';
import { IntegrationSource } from './integration-source.entity';

export enum MeterAssignmentReviewStatus {
  /** The meter stays in inventory and a person has to decide (see `reasonCode`). */
  PENDING = 'pending',
  /** The sync assigned the meter to the unit through MeterAssignmentService. */
  ASSIGNED = 'assigned',
  /** CCB already had the meter on the unit the provider names: nothing was written. */
  CONFIRMED = 'confirmed',
  /** A person decided the provider's statement is not to be acted on (kept while the statement stays the same). */
  DISMISSED = 'dismissed',
  /** A person changed the assignment after the sync made it and the provider still says the same: never re-assigned. */
  SUPERSEDED = 'superseded',
}

export enum MeterCommissioningStatus {
  NOT_APPLICABLE = 'not_applicable',
  /** Assigned, but the verified effective date and/or opening reading were not available: a person records the commissioning. */
  PENDING = 'pending',
  COMMISSIONED = 'commissioned',
}

/**
 * RETIRED (2026-11-30). A provider's meter synchronization imports meter INVENTORY only: it never assigns, installs, commissions or replaces a meter, so nothing writes this table any more.
 * The table and its entity are kept so that rows written while automatic assignment existed stay readable as history (see the migration `MeterAssignmentReviews1799943000000` for the meaning of
 * every status). What a provider reports about where a meter is lives in `entity_source_mappings.external_context`, as reference information only.
 *
 * Historical meaning: what a provider's meter synchronization found out about where a sub meter is, and what CCB did about it — one row per (integration source, sub meter).
 */
@Entity('meter_assignment_reviews')
@Index('UQ_mar_source_meter', ['source', 'subMeter'], { unique: true })
@Index('IDX_mar_status', ['status', 'commissioningStatus'])
@Index('IDX_mar_sub_meter', ['subMeter'])
export class MeterAssignmentReview {
  @PrimaryGeneratedColumn()
  id!: number;

  @ManyToOne(() => IntegrationSource, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'source_id', foreignKeyConstraintName: 'FK_mar_source' })
  source!: IntegrationSource;

  @ManyToOne(() => SubMeter, { nullable: false })
  @JoinColumn({ name: 'sub_meter_id', foreignKeyConstraintName: 'FK_mar_sub_meter' })
  subMeter!: SubMeter;

  /** The provider's own id for the meter. */
  @Column({ name: 'external_id', type: 'varchar', length: 150 })
  externalId!: string;

  @Column({ name: 'property_ref', type: 'varchar', length: 150, nullable: true })
  propertyRef!: string | null;

  @Column({ name: 'unit_ref', type: 'varchar', length: 150, nullable: true })
  unitRef!: string | null;

  @Column({ name: 'installation_date', type: 'date', nullable: true })
  installationDate!: string | null;

  @Column({ name: 'initial_reading', type: 'decimal', precision: 14, scale: 4, nullable: true })
  initialReading!: string | null;

  /** A hash of what the provider reported (references, date, reading): a changed statement is new information and is evaluated again. */
  @Column({ name: 'reference_hash', type: 'varchar', length: 64 })
  referenceHash!: string;

  @Column({ type: 'varchar', length: 20, default: MeterAssignmentReviewStatus.PENDING })
  status!: MeterAssignmentReviewStatus;

  @Column({ name: 'reason_code', type: 'varchar', length: 40, nullable: true })
  reasonCode!: string | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  detail!: string | null;

  /** How the references were resolved: the property / unit found, the evidence each rests on (mapping, another source's mapping, natural key), the checks made. Names and ids only. */
  @Column({ type: 'json', nullable: true })
  evidence!: Record<string, unknown> | null;

  /** The assignment this sync made or confirmed (a plain audit pointer). */
  @Column({ name: 'assignment_id', type: 'int', nullable: true })
  assignmentId!: number | null;

  @Column({ name: 'commissioning_status', type: 'varchar', length: 20, default: MeterCommissioningStatus.NOT_APPLICABLE })
  commissioningStatus!: MeterCommissioningStatus;

  @Column({ name: 'commissioning_reason', type: 'varchar', length: 200, nullable: true })
  commissioningReason!: string | null;

  @Column({ name: 'last_execution_id', type: 'int', nullable: true })
  lastExecutionId!: number | null;

  @Column({ name: 'first_seen_at', type: 'datetime', precision: 6 })
  firstSeenAt!: Date;

  @Column({ name: 'last_seen_at', type: 'datetime', precision: 6 })
  lastSeenAt!: Date;

  @Column({ name: 'resolved_by_id', type: 'int', nullable: true })
  resolvedById!: number | null;

  @Column({ name: 'resolved_at', type: 'datetime', precision: 6, nullable: true })
  resolvedAt!: Date | null;

  @Column({ name: 'resolution_note', type: 'varchar', length: 500, nullable: true })
  resolutionNote!: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
