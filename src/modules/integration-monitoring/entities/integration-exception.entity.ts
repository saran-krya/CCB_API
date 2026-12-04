import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** The kinds of thing that need a person, in one work queue. Each points at the record that is the real source of truth for it (`ref_type` / `ref_id`). */
export enum ExceptionCategory {
  /** A provider's meter the engine could not map to a CCB meter on verified evidence (`meter_master_record`). */
  MAPPING_ERROR = 'mapping_error',
  /** A stored reading that could not be linked to a meter or a unit (`meter_reading`, VAL-007 / VAL-012). */
  ORPHAN_READING = 'orphan_reading',
  /** A reading the automatic checks flagged and nobody has decided yet (`meter_reading`). */
  VALIDATION_FAILURE = 'validation_failure',
  /** A different value arrived for a meter and day that already has one (`reading_conflict`). */
  DUPLICATE_CONFLICT = 'duplicate_conflict',
  /** A reading that was expected and has not arrived (`reading_gap`). */
  MISSING_READING = 'missing_reading',
  /** A batch that could not be processed (`reading_raw_payload`). */
  FAILED_BATCH = 'failed_batch',
  /** A replaced meter's new device has no identifier at a source yet (`meter_replacement_mapping`). */
  REPLACEMENT_MAPPING = 'replacement_mapping',
  /** A reading dated inside a period a bill was already issued for (`meter_reading`, VAL-013). */
  POST_BILLING_READING = 'post_billing_reading',
  /** A proposed reset / roll-over / baseline correction waiting for verification (`meter_event`). */
  METER_EVENT = 'meter_event',
  /** RETIRED (2026-11-30): was a provider's meter the sync could not place on a unit on its own. A synchronization no longer assigns meters; the value stays because it is part of the database ENUM and of old rows. */
  METER_ASSIGNMENT = 'meter_assignment',
}

export enum ExceptionStatus {
  OPEN = 'open',
  IN_PROGRESS = 'in_progress',
  RESOLVED = 'resolved',
  /** Closed without a fix on purpose (with a reason): a known and accepted situation. */
  DISMISSED = 'dismissed',
}

/**
 * The unified work queue of the meter integration. A row does NOT duplicate the underlying record's data or state: that stays where it is (the reading, the conflict, the import
 * record …) and every action goes through that record's own service, with its own permission and audit. What lives HERE is the workflow around it — who it is assigned to, whether
 * somebody is working on it, how many times a retry was tried, and the reason it was dismissed.
 *
 * Rows are created and closed by the exception sweep from the underlying tables, so the queue can never drift from them: an exception whose record is no longer waiting for anything is
 * closed (`auto_closed`) and one whose record needs attention again is re-opened. `UNIQUE (category, ref_type, ref_id)` makes the sweep idempotent and safe to run twice at once.
 */
@Entity('integration_exceptions')
@Index('UQ_ie_ref', ['category', 'refType', 'refId'], { unique: true })
@Index('IDX_ie_status_category', ['status', 'category', 'detectedAt'])
@Index('IDX_ie_assignee', ['assignedToId', 'status'])
@Index('IDX_ie_source_status', ['sourceId', 'status'])
export class IntegrationException {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: 'varchar', length: 30 })
  category!: ExceptionCategory;

  @Column({ name: 'ref_type', type: 'varchar', length: 40 })
  refType!: string;

  @Column({ name: 'ref_id', type: 'int' })
  refId!: number;

  @Column({ type: 'varchar', length: 10, default: 'medium' })
  severity!: 'critical' | 'high' | 'medium' | 'low';

  @Column({ type: 'varchar', length: 200 })
  title!: string;

  @Column({ type: 'varchar', length: 1000, nullable: true })
  detail!: string | null;

  /** Where it came from and what it is about — plain ids, for filtering. */
  @Column({ name: 'source_id', type: 'int', nullable: true })
  sourceId!: number | null;

  @Column({ name: 'sub_meter_id', type: 'int', nullable: true })
  subMeterId!: number | null;

  @Column({ name: 'unit_id', type: 'int', nullable: true })
  unitId!: number | null;

  @Column({ name: 'property_id', type: 'int', nullable: true })
  propertyId!: number | null;

  /** The reading date / replacement date / day the exception is about. */
  @Column({ name: 'event_date', type: 'date', nullable: true })
  eventDate!: string | null;

  @Column({ type: 'varchar', length: 20, default: ExceptionStatus.OPEN })
  status!: ExceptionStatus;

  @Column({ name: 'assigned_to_id', type: 'int', nullable: true })
  assignedToId!: number | null;

  @Column({ name: 'assigned_at', type: 'datetime', precision: 6, nullable: true })
  assignedAt!: Date | null;

  @Column({ name: 'detected_at', type: 'datetime', precision: 6 })
  detectedAt!: Date;

  @Column({ name: 'last_seen_at', type: 'datetime', precision: 6 })
  lastSeenAt!: Date;

  @Column({ name: 'resolved_at', type: 'datetime', precision: 6, nullable: true })
  resolvedAt!: Date | null;

  /** NULL for an exception the sweep closed because the record no longer needs attention. */
  @Column({ name: 'resolved_by_id', type: 'int', nullable: true })
  resolvedById!: number | null;

  /** How it ended: `fixed`, `dismissed`, `auto_closed`, `retried`, `reprocessed` … */
  @Column({ type: 'varchar', length: 40, nullable: true })
  resolution!: string | null;

  @Column({ name: 'resolution_note', type: 'varchar', length: 500, nullable: true })
  resolutionNote!: string | null;

  @Column({ name: 'retry_count', type: 'int', unsigned: true, default: 0 })
  retryCount!: number;

  @Column({ name: 'last_retry_at', type: 'datetime', precision: 6, nullable: true })
  lastRetryAt!: Date | null;

  @Column({ name: 'last_retry_outcome', type: 'varchar', length: 255, nullable: true })
  lastRetryOutcome!: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
