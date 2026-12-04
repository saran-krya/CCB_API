import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { SubMeter } from '../../meter/entities/sub-meter.entity';
import { ReadingSource } from './reading-source.entity';

export enum ReplacementMappingStatus {
  /** The old meter's identifier was closed; the new meter has no identifier at this source yet. Readings under the new device's id are unlinked until it is mapped. */
  PENDING = 'pending',
  /** The new meter's identifier was mapped (`new_mapping_id` points at the mapping). */
  MAPPED = 'mapped',
  /** A person said this source needs no new identifier (it identifies meters by their CCB code or serial number, or the new meter keeps the old identifier). */
  NOT_REQUIRED = 'not_required',
}

/**
 * What a meter replacement left to do at ONE reading source. When a meter is replaced (MeterAssignmentService.replace) the identifier the source used for the OLD meter is closed on
 * the replacement date, in the same transaction, and one row per source records that the NEW meter needs its own identifier there. It is `pending` until somebody maps the new device's
 * id (or says none is needed), and it stays on file afterwards: it names the mapping that was closed and the one it led to, so the history of every identifier is traceable.
 */
@Entity('meter_replacement_mappings')
@Index('UQ_mrm_source_old_new_date', ['source', 'oldSubMeter', 'newSubMeter', 'replacementDate'], { unique: true })
@Index('IDX_mrm_status', ['status'])
@Index('IDX_mrm_old_meter', ['oldSubMeter'])
@Index('IDX_mrm_new_meter', ['newSubMeter'])
export class MeterReplacementMapping {
  @PrimaryGeneratedColumn()
  id!: number;

  @ManyToOne(() => ReadingSource, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'source_id', foreignKeyConstraintName: 'FK_mrm_source' })
  source!: ReadingSource;

  @ManyToOne(() => SubMeter, { nullable: false })
  @JoinColumn({ name: 'old_sub_meter_id', foreignKeyConstraintName: 'FK_mrm_old_meter' })
  oldSubMeter!: SubMeter;

  @ManyToOne(() => SubMeter, { nullable: false })
  @JoinColumn({ name: 'new_sub_meter_id', foreignKeyConstraintName: 'FK_mrm_new_meter' })
  newSubMeter!: SubMeter;

  /** The identifier the source used for the old meter. */
  @Column({ name: 'old_external_id', type: 'varchar', length: 100 })
  oldExternalId!: string;

  /** The `meter_external_ids` row that was closed on the replacement date (a plain audit pointer, not a foreign key). */
  @Column({ name: 'closed_mapping_id', type: 'int', nullable: true })
  closedMappingId!: number | null;

  /** The day the new meter took over: the old identifier is valid through this day and the new one from it. */
  @Column({ name: 'replacement_date', type: 'date' })
  replacementDate!: string;

  @Column({ name: 'new_external_id', type: 'varchar', length: 100, nullable: true })
  newExternalId!: string | null;

  @Column({ name: 'new_mapping_id', type: 'int', nullable: true })
  newMappingId!: number | null;

  @Column({ type: 'varchar', length: 20, default: ReplacementMappingStatus.PENDING })
  status!: ReplacementMappingStatus;

  @Column({ type: 'varchar', length: 255, nullable: true })
  note!: string | null;

  @Column({ name: 'resolved_by_id', type: 'int', nullable: true })
  resolvedById!: number | null;

  @Column({ name: 'resolved_at', type: 'datetime', precision: 6, nullable: true })
  resolvedAt!: Date | null;

  @Column({ name: 'created_by_id', type: 'int', nullable: true })
  createdById!: number | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
