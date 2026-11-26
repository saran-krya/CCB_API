import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { SubMeter } from '../../meter/entities/sub-meter.entity';
import { ReadingSource } from './reading-source.entity';

/**
 * A meter identifier a SOURCE uses (its own id for the device) mapped to a CCB sub meter, for sources whose ids are not CCB's business codes. The mapping
 * is scoped to one source (`source_id`): two sources may use the same text for two different meters.
 *
 * A mapping has a lifecycle and is never overwritten or deleted by the application: it is VERIFIED while it applies, and it is closed (`valid_to`) when the meter
 * it names is replaced, or REVOKED by an administrator — the row stays, so every reading ever received can still be traced to the meter it was attributed to.
 * `valid_from` / `valid_to` are inclusive CCB dates (NULL `valid_from` = since the beginning; NULL `valid_to` = still open). At most ONE verified, open mapping
 * exists for a (source, identifier) — the service layer guarantees it in a transaction; the unique key stops two mappings that start the same day.
 *
 * `method` says how it came to be (`manual_alias`, `auto`, `manual_resolution`); `import_id` / `record_id` point at the master import and the provider record
 * that produced it, when there is one (plain audit pointers, not foreign keys: the audit trail must outlive any clean-up of the import tables).
 */
@Entity('meter_external_ids')
@Index('UQ_mei_source_value_from', ['source', 'externalId', 'validFrom'], { unique: true })
@Index('IDX_mei_source_value', ['source', 'externalId'])
@Index('IDX_mei_sub_meter', ['subMeter'])
export class MeterExternalId {
  @PrimaryGeneratedColumn()
  id!: number;

  @ManyToOne(() => ReadingSource, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'source_id', foreignKeyConstraintName: 'FK_mei_source' })
  source!: ReadingSource;

  @ManyToOne(() => SubMeter, { nullable: false })
  @JoinColumn({ name: 'sub_meter_id', foreignKeyConstraintName: 'FK_mei_sub_meter' })
  subMeter!: SubMeter;

  @Column({ name: 'external_id', type: 'varchar', length: 100 })
  externalId!: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  note!: string | null;

  /** `verified` while it applies, `revoked` once an administrator withdrew it. */
  @Column({ type: 'varchar', length: 20, default: 'verified' })
  status!: string;

  @Column({ type: 'varchar', length: 30, nullable: true })
  method!: string | null;

  @Column({ name: 'valid_from', type: 'date', nullable: true })
  validFrom!: string | null;

  @Column({ name: 'valid_to', type: 'date', nullable: true })
  validTo!: string | null;

  @Column({ name: 'verified_at', type: 'datetime', precision: 6, nullable: true })
  verifiedAt!: Date | null;

  @Column({ name: 'verified_by', type: 'int', nullable: true })
  verifiedBy!: number | null;

  @Column({ name: 'import_id', type: 'int', nullable: true })
  importId!: number | null;

  @Column({ name: 'record_id', type: 'int', nullable: true })
  recordId!: number | null;

  @Column({ name: 'revoked_at', type: 'datetime', precision: 6, nullable: true })
  revokedAt!: Date | null;

  @Column({ name: 'revoked_by', type: 'int', nullable: true })
  revokedBy!: number | null;

  @Column({ name: 'revoked_reason', type: 'varchar', length: 255, nullable: true })
  revokedReason!: string | null;

  @Column({ name: 'created_by', type: 'int', nullable: true })
  createdBy!: number | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;
}
