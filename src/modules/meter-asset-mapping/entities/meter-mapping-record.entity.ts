import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { IntegrationSource } from '../../integration/entities/integration-source.entity';
import { MasterMeter } from '../../meter/entities/master-meter.entity';
import { SubMeter } from '../../meter/entities/sub-meter.entity';
import { Property } from '../../property/entities/property.entity';
import { Unit } from '../../unit/entities/unit.entity';
import { User } from '../../user/entities/user.entity';
import { MappingMethod, MappingOutcome, MappingStatus } from '../meter-asset-mapping.constants';
import { Finding } from '../meter-asset-mapping.rules';
import { MeterMappingImport } from './meter-mapping-import.entity';

/** The records a person chose for references the engine could not resolve (CCB ids), kept with the mapping: the choice survives the next import of the same row, and is dropped when the row changes. */
export interface MappingOverrides {
  masterMeterId?: number;
  propertyId?: number;
  subMeterId?: number;
  unitId?: number;
}

/**
 * One provider mapping (a row of an asset mapping file) and where it stands: the CURRENT state of (meter provider, record key). It is both the list of mappings and the exception queue — an open
 * record (`pending_review`) IS an exception — so there is no second queue to keep in step. Importing the same row again finds this record (same key) and leaves it alone when nothing changed.
 *
 * What it never holds is a second copy of CCB's mapping: the sub meter → unit mapping is `meter_assignments` (`assignment_id` points at it), the master meter → property mapping is
 * `master_meters.property_id`. A record says what the PROVIDER said, which CCB records it resolved to, what was decided, by whom, and why.
 */
@Entity('meter_mapping_records')
@Index('UQ_mapr_source_key', ['meterSourceId', 'recordKey'], { unique: true })
@Index('IDX_mapr_status_outcome', ['status', 'outcome'])
@Index('IDX_mapr_import', ['importId'])
@Index('IDX_mapr_master_data_source', ['masterDataSourceId'])
export class MeterMappingRecord {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ name: 'meter_source_id', type: 'int' })
  meterSourceId!: number;

  @ManyToOne(() => IntegrationSource, { nullable: false })
  @JoinColumn({ name: 'meter_source_id', foreignKeyConstraintName: 'FK_mapr_meter_source' })
  meterSource?: IntegrationSource;

  @Column({ name: 'master_data_source_id', type: 'int' })
  masterDataSourceId!: number;

  @ManyToOne(() => IntegrationSource, { nullable: false })
  @JoinColumn({ name: 'master_data_source_id', foreignKeyConstraintName: 'FK_mapr_master_data_source' })
  masterDataSource?: IntegrationSource;

  /** The import that last touched this record. */
  @Column({ name: 'import_id', type: 'int' })
  importId!: number;

  @ManyToOne(() => MeterMappingImport, { nullable: false })
  @JoinColumn({ name: 'import_id', foreignKeyConstraintName: 'FK_mapr_import' })
  import?: MeterMappingImport;

  /** SHA-256 identity of the row at its provider (mapping id, else the four references) — see `recordKeyOf`. */
  @Column({ name: 'record_key', type: 'varchar', length: 64 })
  recordKey!: string;

  /** SHA-256 of what the row says: a changed row is evaluated again, an unchanged one is left alone. */
  @Column({ name: 'content_hash', type: 'varchar', length: 64 })
  contentHash!: string;

  @Column({ name: 'row_ref', type: 'varchar', length: 40, nullable: true })
  rowRef!: string | null;

  @Column({ name: 'mapping_reference', type: 'varchar', length: 150, nullable: true })
  mappingReference!: string | null;

  /** The provider's references, exactly as the row gave them (trimmed). */
  @Column({ name: 'master_meter_reference', type: 'varchar', length: 150, nullable: true })
  masterMeterReference!: string | null;

  @Column({ name: 'property_reference', type: 'varchar', length: 150, nullable: true })
  propertyReference!: string | null;

  @Column({ name: 'sub_meter_reference', type: 'varchar', length: 150, nullable: true })
  subMeterReference!: string | null;

  @Column({ name: 'unit_reference', type: 'varchar', length: 150, nullable: true })
  unitReference!: string | null;

  /** The CCB records the references resolved to, as far as resolution got. */
  @Column({ name: 'master_meter_id', type: 'int', nullable: true })
  masterMeterId!: number | null;

  @ManyToOne(() => MasterMeter, { nullable: true })
  @JoinColumn({ name: 'master_meter_id', foreignKeyConstraintName: 'FK_mapr_master_meter' })
  masterMeter?: MasterMeter | null;

  @Column({ name: 'property_id', type: 'int', nullable: true })
  propertyId!: number | null;

  @ManyToOne(() => Property, { nullable: true })
  @JoinColumn({ name: 'property_id', foreignKeyConstraintName: 'FK_mapr_property' })
  property?: Property | null;

  @Column({ name: 'sub_meter_id', type: 'int', nullable: true })
  subMeterId!: number | null;

  @ManyToOne(() => SubMeter, { nullable: true })
  @JoinColumn({ name: 'sub_meter_id', foreignKeyConstraintName: 'FK_mapr_sub_meter' })
  subMeter?: SubMeter | null;

  @Column({ name: 'unit_id', type: 'int', nullable: true })
  unitId!: number | null;

  @ManyToOne(() => Unit, { nullable: true })
  @JoinColumn({ name: 'unit_id', foreignKeyConstraintName: 'FK_mapr_unit' })
  unit?: Unit | null;

  @Column({ type: 'varchar', length: 20 })
  outcome!: MappingOutcome;

  @Column({ type: 'varchar', length: 20 })
  status!: MappingStatus;

  /** How the mapping came to hold (NULL while it does not). */
  @Column({ type: 'varchar', length: 30, nullable: true })
  method!: MappingMethod | null;

  /** The reasons the row is not (or not yet) a mapping: stable codes with a sentence each. */
  @Column({ type: 'json', nullable: true })
  findings!: Finding[] | null;

  @Column({ type: 'json', nullable: true })
  overrides!: MappingOverrides | null;

  /** Which of the row's relationships CCB holds and the file confirms (master meter → property, sub meter → unit, sub meter → master meter). */
  @Column({ type: 'json', nullable: true })
  verified!: { masterProperty: boolean; subUnit: boolean; subMaster: boolean } | null;

  /** The meter assignment this record made or found (a plain audit pointer; the assignment's own history is never touched by the record). */
  @Column({ name: 'assignment_id', type: 'int', nullable: true })
  assignmentId!: number | null;

  /** The last decision a person took (resolve, approve, reject) — who, when and why. NULL for a record nobody has decided. */
  @ManyToOne(() => User, { nullable: true })
  @JoinColumn({ name: 'decided_by_id', foreignKeyConstraintName: 'FK_mapr_decided_by' })
  decidedBy?: User | null;

  @Column({ name: 'decided_by_id', type: 'int', nullable: true })
  decidedById!: number | null;

  @Column({ name: 'decided_at', type: 'datetime', precision: 6, nullable: true })
  decidedAt!: Date | null;

  @Column({ name: 'decision_reason', type: 'varchar', length: 500, nullable: true })
  decisionReason!: string | null;

  /** When the mapping was verified: made, or found already in place and confirmed by the provider's file. */
  @Column({ name: 'verified_at', type: 'datetime', precision: 6, nullable: true })
  verifiedAt!: Date | null;

  @Column({ name: 'first_seen_at', type: 'datetime', precision: 6 })
  firstSeenAt!: Date;

  @Column({ name: 'last_seen_at', type: 'datetime', precision: 6 })
  lastSeenAt!: Date;

  @CreateDateColumn({ name: 'created_at', precision: 6 })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', precision: 6 })
  updatedAt!: Date;
}
