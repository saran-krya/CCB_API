import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { SubMeter } from '../../meter/entities/sub-meter.entity';
import { ReadingSource } from './reading-source.entity';

export enum ReadingGapStatus {
  /** A reading was expected for this meter and day and has not arrived. */
  OPEN = 'open',
  /** The reading arrived afterwards. */
  RESOLVED = 'resolved',
  /** A person decided no reading will come (the meter was off, the building empty …) and said why. */
  WAIVED = 'waived',
}

/**
 * A day for which a reading was EXPECTED from a source and did not arrive. Found by the missing-reading scan (ReadingGapService): for each source with an expectation it judges the
 * days that have ended in the SOURCE's time zone (after its cut-off), and for each such day expects a reading from every active meter that measured a unit on that day (its assignment
 * window, replacement dates included) and that the source is known to deliver for. Nothing is ever estimated or invented: a gap is only a fact — "no reading for this meter on this day".
 *
 * `UNIQUE (source, meter, day)` makes the scan idempotent. A gap closes by itself when the reading arrives, and can be waived with a reason; it is never deleted.
 */
@Entity('reading_gaps')
@Index('UQ_rg_source_meter_date', ['source', 'subMeter', 'readingDate'], { unique: true })
@Index('IDX_rg_status_date', ['status', 'readingDate'])
@Index('IDX_rg_meter_date', ['subMeter', 'readingDate'])
@Index('IDX_rg_property_date', ['propertyId', 'readingDate'])
export class ReadingGap {
  @PrimaryGeneratedColumn()
  id!: number;

  @ManyToOne(() => ReadingSource, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'source_id', foreignKeyConstraintName: 'FK_rg_source' })
  source!: ReadingSource;

  @ManyToOne(() => SubMeter, { nullable: false })
  @JoinColumn({ name: 'sub_meter_id', foreignKeyConstraintName: 'FK_rg_sub_meter' })
  subMeter!: SubMeter;

  /** The unit the meter measured on that day, and its property (plain ids: a gap is a fact about that day and must outlive any later move). */
  @Column({ name: 'unit_id', type: 'int', nullable: true })
  unitId!: number | null;

  @Column({ name: 'property_id', type: 'int', nullable: true })
  propertyId!: number | null;

  @Column({ name: 'reading_date', type: 'date' })
  readingDate!: string;

  @Column({ type: 'varchar', length: 20, default: ReadingGapStatus.OPEN })
  status!: ReadingGapStatus;

  @CreateDateColumn({ name: 'detected_at' })
  detectedAt!: Date;

  @Column({ name: 'resolved_at', type: 'datetime', precision: 6, nullable: true })
  resolvedAt!: Date | null;

  @Column({ name: 'resolved_reading_id', type: 'int', nullable: true })
  resolvedReadingId!: number | null;

  @Column({ name: 'waived_by_id', type: 'int', nullable: true })
  waivedById!: number | null;

  @Column({ name: 'waived_at', type: 'datetime', precision: 6, nullable: true })
  waivedAt!: Date | null;

  @Column({ name: 'waive_reason', type: 'varchar', length: 500, nullable: true })
  waiveReason!: string | null;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
