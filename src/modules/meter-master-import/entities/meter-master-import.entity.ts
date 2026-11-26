import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { ReadingSource } from '../../reading-ingestion/entities/reading-source.entity';

/**
 * One import of a provider's meter master data: who sent what, when, how it was read, and what came of it. The ORIGINAL payload is kept (durable file storage,
 * `raw_ref`, with its SHA-256) and so is the field mapping that was used to read it, so any outcome can be explained from the import alone. Imports are history —
 * they are never edited; re-importing the same data creates another import whose records come out as "already mapped".
 */
@Entity('meter_master_imports')
@Index('IDX_mmi_source_created', ['source', 'createdAt'])
export class MeterMasterImport {
  @PrimaryGeneratedColumn()
  id!: number;

  @ManyToOne(() => ReadingSource, { nullable: false })
  @JoinColumn({ name: 'source_id', foreignKeyConstraintName: 'FK_mmi_source' })
  source!: ReadingSource;

  /** `file` (an uploaded CSV / Excel / JSON / XML file) or `api` (records posted as JSON). */
  @Column({ type: 'varchar', length: 10 })
  channel!: string;

  @Column({ type: 'varchar', length: 10 })
  format!: string;

  @Column({ name: 'file_name', type: 'varchar', length: 255, nullable: true })
  fileName!: string | null;

  @Column({ name: 'content_hash', type: 'varchar', length: 64 })
  contentHash!: string;

  /** Reference to the original bytes in raw payload storage. */
  @Column({ name: 'raw_ref', type: 'varchar', length: 500, nullable: true })
  rawRef!: string | null;

  /** The field mapping and matching rules this import was read with. */
  @Column({ name: 'mapping_json', type: 'json', nullable: true })
  mapping!: Record<string, unknown> | null;

  /** `processing`, `completed` or `failed`. */
  @Column({ type: 'varchar', length: 12, default: 'processing' })
  status!: string;

  @Column({ name: 'rows_total', type: 'int', unsigned: true, default: 0 })
  rowsTotal!: number;

  /** Mapped by the engine in this import. */
  @Column({ name: 'auto_mapped', type: 'int', unsigned: true, default: 0 })
  autoMapped!: number;

  /** Already mapped (an earlier import or a manual decision) and unchanged or consistent: nothing new was written. */
  @Column({ name: 'already_mapped', type: 'int', unsigned: true, default: 0 })
  alreadyMapped!: number;

  @Column({ name: 'pending_review', type: 'int', unsigned: true, default: 0 })
  pendingReview!: number;

  /** Rows that could not be used (no identifier, unreadable date …) or were refused earlier by an administrator. */
  @Column({ type: 'int', unsigned: true, default: 0 })
  rejected!: number;

  /** Rows that repeated an identifier already in the same file, with the same details (counted, not processed twice). */
  @Column({ name: 'duplicate_rows', type: 'int', unsigned: true, default: 0 })
  duplicateRows!: number;

  @Column({ name: 'error_message', type: 'varchar', length: 500, nullable: true })
  errorMessage!: string | null;

  @Column({ name: 'imported_by', type: 'int', nullable: true })
  importedBy!: number | null;

  @Column({ name: 'started_at', type: 'datetime', precision: 6 })
  startedAt!: Date;

  @Column({ name: 'finished_at', type: 'datetime', precision: 6, nullable: true })
  finishedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;
}
