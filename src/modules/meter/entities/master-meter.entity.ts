import { Column, Entity, Index, JoinColumn, ManyToOne, OneToMany } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { Property } from '../../property/entities/property.entity';
import { User } from '../../user/entities/user.entity';
import { MeterStatus } from './meter-status.enum';
import { SubMeter } from './sub-meter.entity';
import { IntegrationSource } from '../../integration/entities/integration-source.entity';
import { MeterOrigin } from '../meter-origin.constants';
import { SERIAL_KEY_EXPRESSION } from '../meter-serial.util';

@Entity('master_meters')
@Index('UQ_master_meters_property_mbus', ['property', 'mBusAddress'], { unique: true })
@Index('UQ_master_meters_serial_number', ['serialNumber'], { unique: true })
@Index('UQ_master_meters_serial_key', ['serialKey'], { unique: true })
@Index('UQ_master_meters_dtu_id', ['dtuId'], { unique: true })
@Index('UQ_master_meters_property_id', ['property'], { unique: true })
@Index('UQ_master_meters_master_meter_code', ['masterMeterCode'], { unique: true })
@Index('IDX_master_meters_origin', ['origin'])
export class MasterMeter extends BaseEntity {
  /**
   * THE master meter's code — what its source (its meter provider) sends as `fields.masterMeterCode`, kept exactly as sent; the only code a master meter has. What the Meter Asset Register's "Master Meter Code" column is
   * matched against. Provider-owned: only a sync sets or changes it. A master meter registered here, or by a source that sent no code, gets CCB's own generated code (MMT-000123). Never the serial number and never the
   * provider's id. Unique (UQ_master_meters_master_meter_code).
   */
  @Column({ name: 'master_meter_code', type: 'varchar', length: 50, nullable: true })
  masterMeterCode?: string | null;

  @Column({ name: 'serial_number', type: 'varchar', length: 100, nullable: true })
  serialNumber?: string | null;

  /**
   * The comparison key of the serial number (meter-serial.util.ts: whitespace collapsed, upper case; NULL for no serial number), computed by the DATABASE (a VIRTUAL generated column) and never
   * selected, inserted or updated by the application. It carries a UNIQUE index so the database itself refuses two master meters whose serial numbers differ only in case or whitespace, whatever
   * the code path. Registered in `typeorm_metadata` by migration 1799950000000, exactly like `meter_assignments.open_unit_key`.
   */
  @Column({ name: 'serial_key', type: 'varchar', length: 100, nullable: true, insert: false, update: false, select: false, generatedType: 'VIRTUAL', asExpression: SERIAL_KEY_EXPRESSION })
  serialKey?: string | null;

  @Column({ name: 'dtu_id', type: 'varchar', length: 100, nullable: true })
  dtuId?: string | null;

  /**
   * The property this master meter stands at. NULL until a person's mapping places it: a meter provider (Company B) knows nothing about CCB's estate, so a master meter that arrives by sync is created UNPLACED,
   * and its property is set only by Meter Asset Mapping / the Register form — never by a sync. One master meter per property (UQ_master_meters_property_id; MySQL allows many unplaced ones).
   */
  @ManyToOne(() => Property, { nullable: true })
  @JoinColumn({ name: 'property_id' })
  property?: Property | null;

  @Column({ name: 'm_bus_address', type: 'varchar', length: 100, nullable: true })
  mBusAddress?: string | null;

  @Column({ type: 'enum', enum: MeterStatus, default: MeterStatus.ACTIVE })
  status!: MeterStatus;

  @Column({ name: 'meter_make', type: 'varchar', length: 100, nullable: true })
  meterMake?: string | null;

  @Column({ name: 'meter_model', type: 'varchar', length: 100, nullable: true })
  meterModel?: string | null;

  @Column({ name: 'installation_date', type: 'date', nullable: true })
  installationDate?: string | null;

  /** Who created the record: CCB (registered here, or a file import) or EXTERNAL (an integration source's meter master-data sync). Never changes. */
  @Column({ type: 'enum', enum: MeterOrigin, default: MeterOrigin.CCB })
  origin!: MeterOrigin;

  /** The integration source that created an EXTERNAL record (NULL for CCB). */
  @Column({ name: 'origin_source_id', type: 'int', nullable: true })
  originSourceId?: number | null;

  @ManyToOne(() => IntegrationSource, { nullable: true })
  @JoinColumn({ name: 'origin_source_id', foreignKeyConstraintName: 'FK_master_meters_origin_source' })
  originSource?: IntegrationSource | null;

  /** The four values below are LOV codes (meter-origin.constants.ts METER_LOV_FIELDS). */
  @Column({ name: 'meter_type', type: 'varchar', length: 50, nullable: true })
  meterType?: string | null;

  @Column({ name: 'meter_size', type: 'varchar', length: 50, nullable: true })
  meterSize?: string | null;

  @Column({ name: 'communication_type', type: 'varchar', length: 50, nullable: true })
  communicationType?: string | null;

  @Column({ name: 'unit_of_measure', type: 'varchar', length: 30, nullable: true })
  unitOfMeasure?: string | null;

  @Column({ name: 'technical_details', type: 'json', nullable: true })
  technicalDetails?: Record<string, unknown> | null;

  @ManyToOne(() => User, { nullable: true })
  @JoinColumn({ name: 'created_by_id' })
  createdByUser?: User | null;

  @ManyToOne(() => User, { nullable: true })
  @JoinColumn({ name: 'last_modified_by_id' })
  lastModifiedByUser?: User | null;

  @OneToMany(() => SubMeter, (subMeter) => subMeter.masterMeter)
  subMeters!: SubMeter[];
}
