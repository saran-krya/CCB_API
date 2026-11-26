import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { SubMeter } from '../../meter/entities/sub-meter.entity';
import { User } from '../../user/entities/user.entity';
import { MeterReading } from '../../sftp/entities/meter-reading.entity';
import { ConflictStatus } from '../reading-source.constants';
import { ReadingRawPayload } from './reading-raw-payload.entity';
import { ReadingSource } from './reading-source.entity';

/**
 * Decision D8: the same meter and date arriving with a DIFFERENT value than the one already stored is a conflict. The stored reading is never overwritten:
 * the incoming value is quarantined here until a reviewer decides (keep the stored one, or correct it to the incoming one through the normal, audited
 * correction path). The same value arriving again is an ordinary idempotent duplicate and creates nothing.
 *
 * `UNIQUE(sub_meter_id, reading_date, incoming_value)`: re-delivering the same conflicting value does not pile up a second row.
 */
@Entity('reading_conflicts')
@Index('UQ_rc_meter_date_incoming', ['subMeter', 'readingDate', 'incomingValue'], { unique: true })
@Index('IDX_rc_status', ['status'])
export class ReadingConflict {
  @PrimaryGeneratedColumn()
  id!: number;

  @ManyToOne(() => SubMeter, { nullable: false })
  @JoinColumn({ name: 'sub_meter_id', foreignKeyConstraintName: 'FK_rc_sub_meter' })
  subMeter!: SubMeter;

  @Column({ name: 'meter_code', type: 'varchar', length: 100 })
  meterCode!: string;

  @Column({ name: 'reading_date', type: 'date' })
  readingDate!: string;

  @ManyToOne(() => MeterReading, { nullable: true })
  @JoinColumn({ name: 'existing_reading_id', foreignKeyConstraintName: 'FK_rc_existing_reading' })
  existingReading!: MeterReading | null;

  @Column({ name: 'existing_value', type: 'decimal', precision: 14, scale: 4, nullable: true })
  existingValue!: string | null;

  @Column({ name: 'incoming_value', type: 'decimal', precision: 14, scale: 4 })
  incomingValue!: string;

  @Column({ name: 'incoming_unit', type: 'varchar', length: 20, nullable: true })
  incomingUnit!: string | null;

  @Column({ name: 'incoming_row_ref', type: 'varchar', length: 100, nullable: true })
  incomingRowRef!: string | null;

  @ManyToOne(() => ReadingSource, { nullable: true })
  @JoinColumn({ name: 'source_id', foreignKeyConstraintName: 'FK_rc_source' })
  source!: ReadingSource | null;

  @ManyToOne(() => ReadingRawPayload, { nullable: true })
  @JoinColumn({ name: 'raw_payload_id', foreignKeyConstraintName: 'FK_rc_raw_payload' })
  rawPayload!: ReadingRawPayload | null;

  /** The legacy SFTP log row the incoming value came in with, when it came from the SFTP path. */
  @Column({ name: 'source_file_id', type: 'int', nullable: true })
  sourceFileId!: number | null;

  @Column({ type: 'varchar', length: 20, default: ConflictStatus.OPEN })
  status!: ConflictStatus;

  @ManyToOne(() => User, { nullable: true })
  @JoinColumn({ name: 'resolved_by_id', foreignKeyConstraintName: 'FK_rc_resolved_by' })
  resolvedBy!: User | null;

  @Column({ name: 'resolved_at', type: 'datetime', precision: 6, nullable: true })
  resolvedAt!: Date | null;

  @Column({ name: 'resolution_note', type: 'varchar', length: 500, nullable: true })
  resolutionNote!: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
