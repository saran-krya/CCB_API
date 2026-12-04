import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { IntegrationSource } from '../../integration/entities/integration-source.entity';
import { User } from '../../user/entities/user.entity';
import { ApplyMode, ImportChannel } from '../meter-asset-mapping.constants';

/** What one import found, row by row — counted over the mappings (a row repeated in the file counts once as a mapping and once in `repeatedRows`). */
export interface MappingImportSummary {
  /** Rows of the file (after the header). */
  totalRows: number;
  /** Rows that repeat an earlier row exactly: reported, never a record of their own. */
  repeatedRows: number;
  /** Distinct mappings the file holds. */
  mappings: number;
  matched: number;
  alreadyMapped: number;
  unmatched: number;
  ambiguous: number;
  invalid: number;
  duplicate: number;
  reviewRequired: number;
  /** Sub meter → unit assignments this import made. */
  applied: number;
  /** Mappings whose row is the same as the last import's and that were left alone (made, or refused by a person). */
  unchanged: number;
  /** Mappings whose write failed and rolled back; they stay exceptions. */
  failed: number;
  /** Columns of the file that the field mapping does not use. */
  ignoredColumns: string[];
}

/**
 * One run of the meter asset mapping import: who imported which provider file, with which field mapping, and what it found. A dry run (preview) writes nothing, so every row here is a real run.
 * The mappings themselves are `meter_mapping_records`; this is the history and the processing summary.
 */
@Entity('meter_mapping_imports')
@Index('IDX_mapi_meter_source', ['meterSource', 'createdAt'])
export class MeterMappingImport {
  @PrimaryGeneratedColumn()
  id!: number;

  /** Company B: the provider whose meters the file talks about. */
  @ManyToOne(() => IntegrationSource, { nullable: false })
  @JoinColumn({ name: 'meter_source_id', foreignKeyConstraintName: 'FK_mapi_meter_source' })
  meterSource!: IntegrationSource;

  /** Company A: the provider whose communities, properties and units the file's references name. */
  @ManyToOne(() => IntegrationSource, { nullable: false })
  @JoinColumn({ name: 'master_data_source_id', foreignKeyConstraintName: 'FK_mapi_master_data_source' })
  masterDataSource!: IntegrationSource;

  @Column({ type: 'varchar', length: 10 })
  channel!: ImportChannel;

  @Column({ name: 'file_name', type: 'varchar', length: 255, nullable: true })
  fileName!: string | null;

  /** SHA-256 of the file (or of the posted records): the same hash twice is a repeated import. */
  @Column({ name: 'file_hash', type: 'varchar', length: 64 })
  fileHash!: string;

  /** The earlier import of this same content for the same provider pair, if any — the run is then a repeat and finds everything unchanged. */
  @Column({ name: 'repeat_of_import_id', type: 'int', nullable: true })
  repeatOfImportId!: number | null;

  /** The provider's column names for the logical fields, exactly as used. */
  @Column({ name: 'field_mapping', type: 'json', nullable: true })
  fieldMapping!: Record<string, string | null> | null;

  @Column({ name: 'apply_mode', type: 'varchar', length: 10 })
  applyMode!: ApplyMode;

  /** What the run found; NULL until the run has processed its rows (a file that cannot be read is refused with an error and leaves no import at all). */
  @Column({ type: 'json', nullable: true })
  summary!: MappingImportSummary | null;

  @ManyToOne(() => User, { nullable: true })
  @JoinColumn({ name: 'performed_by_id', foreignKeyConstraintName: 'FK_mapi_performed_by' })
  performedBy!: User | null;

  @CreateDateColumn({ name: 'created_at', precision: 6 })
  createdAt!: Date;

  /** NULL while the run is processing — and for ever when it was interrupted; a run that finished has it. */
  @Column({ name: 'completed_at', type: 'datetime', precision: 6, nullable: true })
  completedAt!: Date | null;
}
