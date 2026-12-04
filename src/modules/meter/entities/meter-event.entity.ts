import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { MeterReading } from '../../sftp/entities/meter-reading.entity';
import { SubMeter } from './sub-meter.entity';

/** What happened to the meter's register. */
export enum MeterEventType {
  /** The register was set back to a starting value (the device was reset, re-initialised or its memory lost). */
  RESET = 'reset',
  /** The register passed its largest value and started again (`readingBefore` is the value it wraps at, `baselineAfter` where it restarts, normally 0). */
  ROLLOVER = 'rollover',
  /** The register's value was corrected without any real consumption (a wrong baseline entered, a firmware correction): the jump is not consumption. */
  BASELINE_CORRECTION = 'baseline_correction',
}

export enum MeterEventStatus {
  /** Proposed (by a person, or from a reading flagged as "counter went backwards"). It changes nothing yet: the readings it explains stay flagged. */
  PENDING = 'pending',
  /** A second, authorised person confirmed it. From now on the checks and the bill understand the discontinuity. */
  VERIFIED = 'verified',
  REJECTED = 'rejected',
}

/**
 * A legitimate discontinuity in a sub meter's register — a reset, a roll-over or a baseline correction. Without one, a register that restarts is a reading LOWER than the previous
 * (VAL-008, held for review) and, if it ever got to a bill, a negative consumption. With a VERIFIED one the checks compare the first reading after it with `baselineAfter` instead of
 * with the old register, and the bill measures the stretch around it as (`readingBefore` − opening) + (closing − `baselineAfter`), exactly like a replaced meter's two registers.
 *
 * `eventDate` is the first day the NEW register state applies: readings dated before it belong to the old state. A rollover / reset / correction is proposed by one person and must be
 * verified by ANOTHER holding the verify permission (never the proposer); a verified event is history and is never edited or deleted — a wrong one is answered by a new, opposite event.
 */
@Entity('meter_events')
@Index('UQ_me_meter_date_type', ['subMeter', 'eventDate', 'eventType'], { unique: true })
@Index('IDX_me_meter_status_date', ['subMeter', 'status', 'eventDate'])
@Index('IDX_me_source_reading', ['sourceReading'])
export class MeterEvent {
  @PrimaryGeneratedColumn()
  id!: number;

  @ManyToOne(() => SubMeter, { nullable: false })
  @JoinColumn({ name: 'sub_meter_id', foreignKeyConstraintName: 'FK_me_sub_meter' })
  subMeter!: SubMeter;

  @Column({ name: 'event_type', type: 'varchar', length: 30 })
  eventType!: MeterEventType;

  @Column({ name: 'event_date', type: 'date' })
  eventDate!: string;

  /** The last register value of the OLD state (the value a rollover wraps at). NULL when it was not known: the bill then refuses the stretch around the event until it is. */
  @Column({ name: 'reading_before', type: 'decimal', precision: 14, scale: 4, nullable: true })
  readingBefore!: string | null;

  /** The first register value of the NEW state (0 after a rollover). */
  @Column({ name: 'baseline_after', type: 'decimal', precision: 14, scale: 4 })
  baselineAfter!: string;

  @Column({ type: 'varchar', length: 20, default: MeterEventStatus.PENDING })
  status!: MeterEventStatus;

  @Column({ type: 'varchar', length: 500 })
  reason!: string;

  /** The reading flagged "counter went backwards" this event was proposed from, when it was. */
  @ManyToOne(() => MeterReading, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'source_reading_id', foreignKeyConstraintName: 'FK_me_source_reading' })
  sourceReading!: MeterReading | null;

  @Column({ name: 'recorded_by_id', type: 'int', nullable: true })
  recordedById!: number | null;

  @Column({ name: 'verified_by_id', type: 'int', nullable: true })
  verifiedById!: number | null;

  @Column({ name: 'verified_at', type: 'datetime', precision: 6, nullable: true })
  verifiedAt!: Date | null;

  @Column({ name: 'verification_note', type: 'varchar', length: 500, nullable: true })
  verificationNote!: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
