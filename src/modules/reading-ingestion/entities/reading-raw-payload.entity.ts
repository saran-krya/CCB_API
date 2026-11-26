import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { BatchStatus } from '../reading-source.constants';
import { ReadingSource } from './reading-source.entity';
import { ReadingSourceRun } from './reading-source-run.entity';

/**
 * One received BATCH of a source (a file, an API page, a webhook delivery, a group of MQTT messages) — the raw bytes live in durable file storage
 * (decision D4) and this row holds their metadata and reference, plus what became of them. It is the traceability anchor: every reading carries
 * `raw_payload_id`, so any stored value can be traced back to the exact bytes it came from.
 *
 * Idempotency: `UNIQUE(source_id, content_hash)` — the same bytes are never stored or processed twice (a FAILED batch re-delivered with the same bytes is
 * re-processed on this same row) — and `UNIQUE(source_id, external_event_id)` for a push whose sender names its events.
 */
@Entity('reading_raw_payloads')
@Index('UQ_rrp_source_hash', ['source', 'contentHash'], { unique: true })
@Index('UQ_rrp_source_event', ['source', 'externalEventId'], { unique: true })
@Index('IDX_rrp_source_received', ['source', 'receivedAt'])
@Index('IDX_rrp_retention', ['retentionUntil'])
export class ReadingRawPayload {
  @PrimaryGeneratedColumn()
  id!: number;

  @ManyToOne(() => ReadingSource, { nullable: false })
  @JoinColumn({ name: 'source_id', foreignKeyConstraintName: 'FK_rrp_source' })
  source!: ReadingSource;

  @ManyToOne(() => ReadingSourceRun, { nullable: true })
  @JoinColumn({ name: 'run_id', foreignKeyConstraintName: 'FK_rrp_run' })
  run!: ReadingSourceRun | null;

  /** The source's own name for it: the file name, `page 3`, an event id … */
  @Column({ name: 'batch_key', type: 'varchar', length: 500 })
  batchKey!: string;

  @Column({ name: 'external_event_id', type: 'varchar', length: 190, nullable: true })
  externalEventId!: string | null;

  @Column({ name: 'file_name', type: 'varchar', length: 255, nullable: true })
  fileName!: string | null;

  @Column({ name: 'content_hash', type: 'char', length: 64 })
  contentHash!: string;

  @Column({ name: 'content_type', type: 'varchar', length: 100, nullable: true })
  contentType!: string | null;

  @Column({ name: 'size_bytes', type: 'bigint', unsigned: true, default: 0 })
  sizeBytes!: number;

  /** `filesystem` today; the storage contract allows an object store behind the same reference. */
  @Column({ name: 'storage_kind', type: 'varchar', length: 20, default: 'filesystem' })
  storageKind!: string;

  /** Relative to the storage root — never an absolute path. */
  @Column({ name: 'storage_ref', type: 'varchar', length: 500, nullable: true })
  storageRef!: string | null;

  @Column({ name: 'source_refs_json', type: 'json', nullable: true })
  sourceRefs!: Record<string, string> | null;

  @Column({ name: 'received_at', type: 'datetime', precision: 6 })
  receivedAt!: Date;

  @Column({ name: 'processed_at', type: 'datetime', precision: 6, nullable: true })
  processedAt!: Date | null;

  @Column({ type: 'varchar', length: 20, default: BatchStatus.RECEIVED })
  status!: BatchStatus;

  @Column({ name: 'error_message', type: 'varchar', length: 1000, nullable: true })
  errorMessage!: string | null;

  @Column({ name: 'retry_count', type: 'int', unsigned: true, default: 0 })
  retryCount!: number;

  @Column({ name: 'rows_received', type: 'int', unsigned: true, default: 0 })
  rowsReceived!: number;

  @Column({ name: 'readings_inserted', type: 'int', unsigned: true, default: 0 })
  readingsInserted!: number;

  @Column({ name: 'readings_duplicate', type: 'int', unsigned: true, default: 0 })
  readingsDuplicate!: number;

  @Column({ name: 'readings_conflict', type: 'int', unsigned: true, default: 0 })
  readingsConflict!: number;

  @Column({ name: 'readings_anomaly', type: 'int', unsigned: true, default: 0 })
  readingsAnomaly!: number;

  @Column({ name: 'rows_rejected', type: 'int', unsigned: true, default: 0 })
  rowsRejected!: number;

  /** The first rejected rows with their reasons (a unit that could not be converted …), for the batch detail. */
  @Column({ name: 'rejected_json', type: 'json', nullable: true })
  rejected!: Array<{ rowRef: string; reason: string }> | null;

  /** Set only when the source has a retention policy; the file is deleted after this moment, never before, and never when this is null. */
  @Column({ name: 'retention_until', type: 'datetime', precision: 6, nullable: true })
  retentionUntil!: Date | null;

  @Column({ name: 'purged_at', type: 'datetime', precision: 6, nullable: true })
  purgedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;
}
