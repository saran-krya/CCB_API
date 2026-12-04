import { Column, Entity, Index, JoinColumn, ManyToOne, OneToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { StatusSource } from '../../../common/entities/status-source.enum';
import { Property } from '../../property/entities/property.entity';
import { SubMeter } from '../../meter/entities/sub-meter.entity';
import { LIVE_UNIT_KEY_EXPRESSION, LIVE_UNIT_KEY_INDEX } from '../unit.constants';

export enum UnitType {
  APARTMENT = 'apartment',
  STUDIO = 'studio',
  OFFICE = 'office',
  SHOP = 'shop',
  GARAGE = 'garage',
}

/**
 * Who is in a unit, as far as CCB KNOWS. `unknown` is the honest starting state of a unit that arrived from a source: nobody has confirmed whether anyone lives there, and CCB must not guess (a customer being
 * registered, or mapped to the unit, is NOT a move-in). Only an authorised, confirmed move-in makes a unit `occupied` and only a confirmed move-out makes it `vacant`; nothing else changes it (a sync never does).
 * The screens call `unknown` "Unknown / Not Registered".
 */
export enum OccupancyStatus {
  OCCUPIED = 'occupied',
  VACANT = 'vacant',
  /** Declared LAST on purpose: appending a value to a MySQL ENUM is an instant, in-place change that cannot disturb the labels already stored. */
  UNKNOWN = 'unknown',
}

export enum UnitStatus {
  ACTIVE = 'active',
  INACTIVE = 'inactive',
  ARCHIVED = 'archived',
}

@Entity('units')
@Index(LIVE_UNIT_KEY_INDEX, ['liveUnitKey'], { unique: true })
@Index('UQ_units_unit_code', ['unitCode'], { unique: true })
export class Unit extends BaseEntity {
  @ManyToOne(() => Property, (property) => property.units, { nullable: false })
  @JoinColumn({ name: 'property_id' })
  property!: Property;

  @Column({ name: 'unit_number', type: 'varchar', length: 50 })
  unitNumber!: string;

  @Column({ name: 'floor_number', type: 'smallint' })
  floorNumber!: number;

  @Column({
    name: 'unit_type',
    type: 'enum',
    enum: UnitType,
  })
  unitType!: UnitType;

  @Column({ name: 'unit_size', type: 'decimal', precision: 10, scale: 2, nullable: true })
  unitSize?: number | null;

  @Column({
    name: 'occupancy_status',
    type: 'enum',
    enum: OccupancyStatus,
    default: OccupancyStatus.UNKNOWN,
  })
  occupancyStatus!: OccupancyStatus;

  @Column({
    name: 'unit_status',
    type: 'enum',
    enum: UnitStatus,
    default: UnitStatus.ACTIVE,
  })
  status!: UnitStatus;

  @Column({ name: 'status_source', type: 'enum', enum: StatusSource, nullable: true })
  statusSource?: StatusSource | null;

  @Column({ type: 'tinyint', unsigned: true, nullable: true })
  bedrooms?: number | null;

  @Column({ type: 'tinyint', unsigned: true, nullable: true })
  bathrooms?: number | null;

  @Column({ type: 'boolean', default: false })
  balcony!: boolean;

  @Column({ name: 'parking_spaces', type: 'tinyint', unsigned: true, default: 0 })
  parkingSpaces!: number;

  @Column({ name: 'monthly_rent', type: 'decimal', precision: 12, scale: 2, nullable: true })
  monthlyRent?: number | null;

  @Column({ name: 'handover_date', type: 'date', nullable: true })
  handoverDate?: string | null;

  @Column({ name: 'owner_id', type: 'varchar', length: 50, nullable: true })
  ownerId?: string | null;

  @Column({ name: 'tenant_id', type: 'varchar', length: 50, nullable: true })
  tenantId?: string | null;

  
  @OneToOne(() => SubMeter, (subMeter) => subMeter.unit)
  subMeter?: SubMeter | null;

  @Column({ type: 'simple-json', nullable: true })
  amenities?: string[] | null;

  @Column({ type: 'text', nullable: true })
  description?: string | null;


  @Column({ name: 'unit_code', type: 'varchar', length: 50, nullable: true })
  unitCode?: string | null;

  /** `property_id:unit_number` while the unit is live, else NULL — database-computed; its unique index is the guard that a property never holds two live units with the same number (see unit.constants.ts). */
  @Column({
    name: 'live_unit_key',
    type: 'varchar',
    length: 64,
    nullable: true,
    insert: false,
    update: false,
    select: false,
    generatedType: 'VIRTUAL',
    asExpression: LIVE_UNIT_KEY_EXPRESSION,
  })
  liveUnitKey?: string | null;
}
