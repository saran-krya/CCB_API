import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { SftpIngestionLog } from './sftp-ingestion-log.entity';
import { SubMeter } from '../../meter/entities/sub-meter.entity';
import { Unit } from '../../unit/entities/unit.entity';
import { Property } from '../../property/entities/property.entity';
import { Community } from '../../community/entities/community.entity';
import { User } from '../../user/entities/user.entity';
import { AnomalySeverity } from '../validation.service';
import { ReadingRawPayload } from '../../reading-ingestion/entities/reading-raw-payload.entity';
import { ReadingSource } from '../../reading-ingestion/entities/reading-source.entity';

export enum ReadingAnomalyCode {
  MISSING_METER_ID = 'VAL-001',
  MISSING_READING_VALUE = 'VAL-002',
  NON_NUMERIC_READING_VALUE = 'VAL-003',
  NEGATIVE_READING_VALUE = 'VAL-004',
  MISSING_READING_DATE = 'VAL-005',
  MISSING_UNIT = 'VAL-006',
  /** The meter id is not registered in CCB, or the meter was not mapped to a unit on the reading date: the reading cannot be linked to a unit. */
  UNMAPPED_METER = 'VAL-007',
  /** Lower than the previous accepted reading of the same meter. */
  READING_DECREASED = 'VAL-008',
  /** The same value for several readings in a row from a meter that used to consume. */
  STUCK_METER = 'VAL-009',
  /** The day's consumption is far above the meter's recent average. */
  CONSUMPTION_SPIKE = 'VAL-010',
  /** The reading date is after today. */
  FUTURE_DATE = 'VAL-011',
}

export enum ReadingValidationStatus {
  CLEAN = 'clean',
  ANOMALY = 'anomaly',
  MISSING = 'missing',
}

export enum ReadingApprovalStatus {
  PENDING = 'pending',
  APPROVED = 'approved',
  /** A reviewer decided the reading is wrong. It stays on file (never deleted), is not "accepted", and — like a pending anomaly — keeps an
   *  unresolved anomaly open for billing readiness until it is corrected and approved. */
  REJECTED = 'rejected',
}

/** A reading counts as UNRESOLVED (for billing readiness and field inspection) until it is approved: a rejected reading is a reviewer saying "this is wrong", not
 *  a resolution, so it keeps holding the property back until it is corrected and approved. */
export const UNRESOLVED_READING_STATUSES = [ReadingApprovalStatus.PENDING, ReadingApprovalStatus.REJECTED];

@Entity('meter_readings')
@Index('IDX_meter_readings_meter_id', ['meterId'])
@Index('IDX_meter_readings_reading_date', ['readingDate'])
@Index('IDX_meter_readings_source_file_id', ['sourceFile'])
@Index('IDX_meter_readings_validation_status', ['validationStatus'])
@Index('UQ_meter_readings_sub_meter_reading_date', ['subMeter', 'readingDate'], { unique: true })
export class MeterReading extends BaseEntity {
  @Column({ name: 'meter_id', type: 'varchar', length: 100 })
  meterId!: string;

  @Column({ name: 'reading_date', type: 'date' })
  readingDate!: string;

  @Column({ name: 'reading_value', type: 'decimal', precision: 14, scale: 4, nullable: true })
  readingValue?: string | null;

  @Column({ name: 'unit', type: 'varchar', length: 20, nullable: true })
  unit?: string | null;

  @Column({ name: 'validation_status', type: 'enum', enum: ReadingValidationStatus, default: ReadingValidationStatus.CLEAN })
  validationStatus!: ReadingValidationStatus;

  @Column({ name: 'anomaly_code', type: 'enum', enum: ReadingAnomalyCode, nullable: true })
  anomalyCode?: ReadingAnomalyCode | null;

  @Column({ name: 'anomaly_severity', type: 'enum', enum: AnomalySeverity, nullable: true })
  anomalySeverity?: AnomalySeverity | null;

  @Column({ name: 'anomaly_message', type: 'varchar', length: 255, nullable: true })
  anomalyMessage?: string | null;

  @Column({ name: 'approval_status', type: 'enum', enum: ReadingApprovalStatus, default: ReadingApprovalStatus.PENDING })
  approvalStatus!: ReadingApprovalStatus;

  @Column({ name: 'approved_at', type: 'datetime', nullable: true })
  approvedAt?: Date | null;

  @Column({ name: 'approved_by', type: 'varchar', length: 100, nullable: true })
  approvedBy?: string | null;

  /** The value as received, kept when a reviewer corrects the reading (NULL = never corrected). */
  @Column({ name: 'original_reading_value', type: 'decimal', precision: 14, scale: 4, nullable: true })
  originalReadingValue?: string | null;

  /** The reviewer's note / reason for the latest decision (approve, reject or correct). */
  @Column({ name: 'review_note', type: 'varchar', length: 500, nullable: true })
  reviewNote?: string | null;

  /** Who made the latest review decision (a real user reference; `approved_by` is the free-text name kept for the existing screens). */
  @ManyToOne(() => User, { nullable: true })
  @JoinColumn({ name: 'reviewed_by_id', foreignKeyConstraintName: 'FK_mr_reviewed_by' })
  reviewedByUser?: User | null;

  @Column({ name: 'reviewed_at', type: 'datetime', nullable: true })
  reviewedAt?: Date | null;

  @ManyToOne(() => SftpIngestionLog, (log) => log.meterReadings, { nullable: true, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'source_file_id' })
  sourceFile?: SftpIngestionLog | null;

  /** The registered reading source this reading came from (NULL for readings that predate source registration: those carry `source_file_id` and are the legacy SFTP source's). */
  @ManyToOne(() => ReadingSource, { nullable: true })
  @JoinColumn({ name: 'source_id', foreignKeyConstraintName: 'FK_mr_source' })
  source?: ReadingSource | null;

  /** The exact received bytes (raw payload batch) this reading was read from — the traceability anchor. */
  @ManyToOne(() => ReadingRawPayload, { nullable: true })
  @JoinColumn({ name: 'raw_payload_id', foreignKeyConstraintName: 'FK_mr_raw_payload' })
  rawPayload?: ReadingRawPayload | null;

  /** Where in that payload: `row 12`, `record 3`. */
  @Column({ name: 'source_row_ref', type: 'varchar', length: 100, nullable: true })
  sourceRowRef?: string | null;

  /** The moment the source took the reading, when it reported a time of day (the reading itself is still one per meter per day). */
  @Column({ name: 'observed_at', type: 'datetime', precision: 6, nullable: true })
  observedAt?: Date | null;

  @ManyToOne(() => SubMeter, { nullable: true })
  @JoinColumn({ name: 'sub_meter_id' })
  subMeter?: SubMeter | null;

  @ManyToOne(() => Unit, { nullable: true })
  @JoinColumn({ name: 'unit_id' })
  propertyUnit?: Unit | null;

  @ManyToOne(() => Property, { nullable: true })
  @JoinColumn({ name: 'property_id' })
  property?: Property | null;

  @ManyToOne(() => Community, { nullable: true })
  @JoinColumn({ name: 'community_id' })
  community?: Community | null;
}
