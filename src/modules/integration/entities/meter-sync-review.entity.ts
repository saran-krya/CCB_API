import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import type { DuplicateCandidate } from '../../meter/meter-duplicate.service';
import { IntegrationSource } from './integration-source.entity';

export enum MeterSyncReviewStatus {
  /** Waiting for an administrator: nothing has been created, linked or changed. */
  PENDING = 'pending',
  /** The external meter was linked to an existing CCB meter (a mapping only: no field of the CCB meter was written by the decision). */
  LINKED = 'linked',
  /** The external meter was created as a separate EXTERNAL-origin meter (by an administrator, or because it no longer matched anything). */
  CREATED = 'created',
  /** An administrator decided the external meter does not belong in the inventory. It stays on file and later syncs skip it. */
  REJECTED = 'rejected',
}

export type MeterSyncReviewEntityType = 'master_meters' | 'sub_meters';

/**
 * An external meter that looks like a meter CCB already holds, kept for an administrator's decision. The sync engine NEVER claims, merges into or overwrites a meter it was not
 * explicitly told about: when no mapping exists for (source, external id) and the duplicate probe finds a candidate, the record lands here instead of in the inventory.
 *
 * The external record is kept whole (`payload` = the fields this source owns after its field mapping, `context` = what it reported about location) so the decision can be made — and carried out —
 * later, without asking the source again. One row per (source, entity type, external id): a record that arrives again while pending refreshes this row, and a rejected one is skipped.
 * `candidates` are the CCB meters it may duplicate, with the evidence for each (the same list the administrator sees).
 */
@Entity('meter_sync_reviews')
@Index('UQ_msr_source_external', ['source', 'entityType', 'externalId'], { unique: true })
@Index('IDX_msr_status', ['status'])
export class MeterSyncReview {
  @PrimaryGeneratedColumn()
  id!: number;

  @ManyToOne(() => IntegrationSource, { nullable: false })
  @JoinColumn({ name: 'source_id', foreignKeyConstraintName: 'FK_msr_source' })
  source!: IntegrationSource;

  @Column({ name: 'entity_type', type: 'enum', enum: ['master_meters', 'sub_meters'] })
  entityType!: MeterSyncReviewEntityType;

  @Column({ name: 'external_id', type: 'varchar', length: 150 })
  externalId!: string;

  /** The source's own version of the record, to the microsecond (`datetime(6)`, migration 1799950000000): it becomes the mapping's version when the review is linked or created. */
  @Column({ name: 'external_updated_at', type: 'datetime', precision: 6, nullable: true })
  externalUpdatedAt!: Date | null;

  /** The sync run that last held this record. */
  @Column({ name: 'execution_id', type: 'int', nullable: true })
  executionId!: number | null;

  @Column({ type: 'json', nullable: true })
  payload!: Record<string, unknown> | null;

  @Column({ type: 'json', nullable: true })
  context!: Record<string, unknown> | null;

  @Column({ name: 'payload_hash', type: 'varchar', length: 64 })
  payloadHash!: string;

  /** The property (master meter) or master meter (sub meter) the record was synced under, already resolved to CCB's own id. */
  @Column({ name: 'parent_entity_id', type: 'int', nullable: true })
  parentEntityId!: number | null;

  @Column({ type: 'json', nullable: true })
  candidates!: DuplicateCandidate[] | null;

  @Column({ type: 'enum', enum: MeterSyncReviewStatus, default: MeterSyncReviewStatus.PENDING })
  status!: MeterSyncReviewStatus;

  /** The CCB meter the decision ended on: the one linked to, or the one created. */
  @Column({ name: 'resolved_entity_id', type: 'int', nullable: true })
  resolvedEntityId!: number | null;

  @Column({ name: 'resolved_by', type: 'int', nullable: true })
  resolvedBy!: number | null;

  @Column({ name: 'resolved_at', type: 'datetime', nullable: true })
  resolvedAt!: Date | null;

  @Column({ name: 'resolution_note', type: 'varchar', length: 500, nullable: true })
  resolutionNote!: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
