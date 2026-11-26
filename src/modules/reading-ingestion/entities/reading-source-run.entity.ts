import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { RunStatus, RunTrigger } from '../reading-source.constants';
import { ReadingSource } from './reading-source.entity';

/** One execution of a source — the per-source history ("Run now", a scheduled poll, a push, a stream session). Counters are filled as batches finish. */
@Entity('reading_source_runs')
@Index('IDX_reading_source_runs_source_started', ['source', 'startedAt'])
@Index('IDX_reading_source_runs_status', ['status'])
export class ReadingSourceRun {
  @PrimaryGeneratedColumn()
  id!: number;

  @ManyToOne(() => ReadingSource, { nullable: false })
  @JoinColumn({ name: 'source_id', foreignKeyConstraintName: 'FK_rsr_source' })
  source!: ReadingSource;

  @Column({ type: 'varchar', length: 20 })
  trigger!: RunTrigger;

  @Column({ type: 'varchar', length: 20, default: RunStatus.RUNNING })
  status!: RunStatus;

  @Column({ name: 'started_at', type: 'datetime', precision: 6 })
  startedAt!: Date;

  @Column({ name: 'finished_at', type: 'datetime', precision: 6, nullable: true })
  finishedAt!: Date | null;

  /** Connection attempts made in this run (1 = the first try worked). */
  @Column({ type: 'int', unsigned: true, default: 1 })
  attempts!: number;

  @Column({ name: 'batches_received', type: 'int', unsigned: true, default: 0 })
  batchesReceived!: number;

  @Column({ name: 'batches_duplicate', type: 'int', unsigned: true, default: 0 })
  batchesDuplicate!: number;

  @Column({ name: 'batches_failed', type: 'int', unsigned: true, default: 0 })
  batchesFailed!: number;

  @Column({ name: 'readings_received', type: 'int', unsigned: true, default: 0 })
  readingsReceived!: number;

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

  @Column({ name: 'error_kind', type: 'varchar', length: 20, nullable: true })
  errorKind!: string | null;

  @Column({ name: 'error_summary', type: 'varchar', length: 500, nullable: true })
  errorSummary!: string | null;

  @Column({ name: 'checkpoint_json', type: 'json', nullable: true })
  checkpoint!: Record<string, unknown> | null;

  @Column({ name: 'triggered_by', type: 'int', nullable: true })
  triggeredBy!: number | null;

  @Column({ name: 'processing_node', type: 'varchar', length: 100, nullable: true })
  processingNode!: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;
}
