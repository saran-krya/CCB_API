import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { SubMeter } from '../../meter/entities/sub-meter.entity';
import { ReadingSource } from '../../reading-ingestion/entities/reading-source.entity';
import { MeterMasterImport } from './meter-master-import.entity';

/** A CCB meter a record may be about (kept on the record so the exception queue shows the candidates without recomputing them). */
export interface MatchCandidate {
  subMeterId: number;
  /** The sub meter's code. (Candidates stored before the generic business code was removed carry it as `businessCode`; the query service reads either.) */
  subMeterCode: string | null;
  serialNumber: string | null;
  status: string;
  unit: string | null;
  property: string | null;
  /** Why it is a candidate (or why it is not enough). */
  note?: string;
}

/**
 * One provider meter as last imported: the record is the CURRENT state of (source, provider identifier), so importing the same master data again updates it
 * instead of adding a second one — that, with the unique key, is what makes an import idempotent. `raw_json` keeps the row exactly as the provider sent it; the
 * normalised fields are what matching used. A record that could not be used at all (no identifier) is kept too, under a key made from its content, so the
 * counts of an import add up and the same bad row is not stored twice.
 *
 * The record is where the OUTCOME lives — mapped (to which CCB meter, on what evidence, automatically or by whom), waiting for a decision (and why), or rejected —
 * while the mapping itself lives in `meter_external_ids` and the physical installation in `meter_assignments` (Engine 2), which this module only reads.
 */
@Entity('meter_master_records')
@Index('UQ_mmr_source_key', ['source', 'recordKey'], { unique: true })
@Index('IDX_mmr_status', ['status', 'exceptionType'])
@Index('IDX_mmr_import', ['lastImport'])
export class MeterMasterRecord {
  @PrimaryGeneratedColumn()
  id!: number;

  @ManyToOne(() => ReadingSource, { nullable: false })
  @JoinColumn({ name: 'source_id', foreignKeyConstraintName: 'FK_mmr_source' })
  source!: ReadingSource;

  @ManyToOne(() => MeterMasterImport, { nullable: true })
  @JoinColumn({ name: 'last_import_id', foreignKeyConstraintName: 'FK_mmr_import' })
  lastImport!: MeterMasterImport | null;

  /** The provider's identifier, or `invalid:<hash of the row>` for a row that has none. */
  @Column({ name: 'record_key', type: 'varchar', length: 190 })
  recordKey!: string;

  @Column({ name: 'external_meter_id', type: 'varchar', length: 100, nullable: true })
  externalMeterId!: string | null;

  @Column({ name: 'serial_number', type: 'varchar', length: 100, nullable: true })
  serialNumber!: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  manufacturer!: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  model!: string | null;

  @Column({ name: 'property_ref', type: 'varchar', length: 160, nullable: true })
  propertyRef!: string | null;

  @Column({ name: 'unit_ref', type: 'varchar', length: 100, nullable: true })
  unitRef!: string | null;

  @Column({ name: 'installed_at', type: 'date', nullable: true })
  installedAt!: string | null;

  @Column({ name: 'additional_identifier', type: 'varchar', length: 100, nullable: true })
  additionalIdentifier!: string | null;

  /** Where the row was in the file (`row 12`). */
  @Column({ name: 'row_ref', type: 'varchar', length: 60, nullable: true })
  rowRef!: string | null;

  /** The row exactly as the provider sent it. */
  @Column({ name: 'raw_json', type: 'json', nullable: true })
  raw!: Record<string, unknown> | null;

  /** SHA-256 of the normalised fields: the same details again = nothing changed. */
  @Column({ name: 'content_hash', type: 'varchar', length: 64 })
  contentHash!: string;

  /** `mapped`, `pending_review` or `rejected`. */
  @Column({ type: 'varchar', length: 20 })
  status!: string;

  @Column({ name: 'exception_type', type: 'varchar', length: 30, nullable: true })
  exceptionType!: string | null;

  @Column({ name: 'exception_detail', type: 'varchar', length: 500, nullable: true })
  exceptionDetail!: string | null;

  @Column({ name: 'candidates_json', type: 'json', nullable: true })
  candidates!: MatchCandidate[] | null;

  /** The CCB meter the identifier is mapped to (status `mapped`). */
  @ManyToOne(() => SubMeter, { nullable: true })
  @JoinColumn({ name: 'matched_sub_meter_id', foreignKeyConstraintName: 'FK_mmr_sub_meter' })
  matchedSubMeter!: SubMeter | null;

  /** What the match rests on (`existing_mapping`, `serial_number`, `property_unit`, `additional_identifier`, `manual`). */
  @Column({ type: 'varchar', length: 30, nullable: true })
  evidence!: string | null;

  /** `auto`, `existing` or `manual`. */
  @Column({ type: 'varchar', length: 10, nullable: true })
  resolution!: string | null;

  @Column({ name: 'resolved_by', type: 'int', nullable: true })
  resolvedBy!: number | null;

  @Column({ name: 'resolved_at', type: 'datetime', precision: 6, nullable: true })
  resolvedAt!: Date | null;

  /** The reason an administrator gave for deciding by hand. */
  @Column({ name: 'resolution_note', type: 'varchar', length: 500, nullable: true })
  resolutionNote!: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
