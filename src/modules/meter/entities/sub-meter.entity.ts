import { Column, Entity, Index, JoinColumn, ManyToOne, OneToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { Property } from '../../property/entities/property.entity';
import { Unit } from '../../unit/entities/unit.entity';
import { User } from '../../user/entities/user.entity';
import { MasterMeter } from './master-meter.entity';
import { MeterStatus } from './meter-status.enum';
import { IntegrationSource } from '../../integration/entities/integration-source.entity';
import { MeterOrigin } from '../meter-origin.constants';
import { SERIAL_KEY_EXPRESSION } from '../meter-serial.util';

@Entity('sub_meters')
@Index('UQ_sub_meters_master_meter_mbus', ['masterMeter', 'mBusAddress'], { unique: true })
@Index('UQ_sub_meters_serial_number', ['serialNumber'], { unique: true })
@Index('UQ_sub_meters_serial_key', ['serialKey'], { unique: true })
@Index('UQ_sub_meters_sub_meter_code', ['subMeterCode'], { unique: true })
@Index('IDX_sub_meters_origin', ['origin'])
export class SubMeter extends BaseEntity {
  /**
   * THE sub meter's code — what its source (its meter provider) sends as `fields.subMeterCode`, kept exactly as sent; the only code a sub meter has. What the Meter Asset Register's "Sub Meter Code" column is matched
   * against, and the key its readings are stored under (`meter_readings.meter_id`). Provider-owned: only a sync sets or changes it. A sub meter registered here, or by a source that sent no code, gets CCB's own generated
   * code (SMT-000123). Never the serial number and never the provider's id. Unique (UQ_sub_meters_sub_meter_code).
   */
  @Column({ name: 'sub_meter_code', type: 'varchar', length: 50, nullable: true })
  subMeterCode?: string | null;

  @Column({ name: 'serial_number', type: 'varchar', length: 100, nullable: true })
  serialNumber?: string | null;

  /** The comparison key of the serial number — see MasterMeter.serialKey. A VIRTUAL generated column with a UNIQUE index, computed by the database; migration 1799950000000. */
  @Column({ name: 'serial_key', type: 'varchar', length: 100, nullable: true, insert: false, update: false, select: false, generatedType: 'VIRTUAL', asExpression: SERIAL_KEY_EXPRESSION })
  serialKey?: string | null;

  @ManyToOne(() => MasterMeter, (masterMeter) => masterMeter.subMeters, { nullable: false })
  @JoinColumn({ name: 'master_meter_id' })
  masterMeter!: MasterMeter;

  /** The property this sub meter is in: always its master meter's. NULL while its master meter is unplaced; set (with the master meter's) when a mapping places the master meter, never by a sync. */
  @ManyToOne(() => Property, { nullable: true })
  @JoinColumn({ name: 'property_id' })
  property?: Property | null;

  @OneToOne(() => Unit, { nullable: true })
  @JoinColumn({ name: 'unit_id' })
  unit?: Unit | null;

  @Column({ name: 'm_bus_address', type: 'varchar', length: 100, nullable: true })
  mBusAddress?: string | null;

  @Column({ type: 'enum', enum: MeterStatus, default: MeterStatus.ACTIVE })
  status!: MeterStatus;

  @Column({ type: 'smallint', nullable: true })
  floor?: number | null;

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
  @JoinColumn({ name: 'origin_source_id', foreignKeyConstraintName: 'FK_sub_meters_origin_source' })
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

  @Column({ name: 'customer_account_number', type: 'varchar', length: 100, nullable: true })
  customerAccountNumber?: string | null;

  @ManyToOne(() => User, { nullable: true })
  @JoinColumn({ name: 'created_by_id' })
  createdByUser?: User | null;

  @ManyToOne(() => User, { nullable: true })
  @JoinColumn({ name: 'last_modified_by_id' })
  lastModifiedByUser?: User | null;
}
