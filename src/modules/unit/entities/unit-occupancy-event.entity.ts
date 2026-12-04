import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { Customer } from '../../customer/entities/customer.entity';
import { User } from '../../user/entities/user.entity';
import { OccupancyStatus, Unit } from './unit.entity';

export enum OccupancyEventType {
  MOVE_IN = 'move_in',
  MOVE_OUT = 'move_out',
}

/**
 * One CONFIRMED move-in or move-out of one unit — the only thing, besides a data migration after an evidence audit, that ever changes `units.occupancy_status` to `occupied` or `vacant`.
 *
 * The rule it carries: registering a customer is not a move-in, mapping a customer to a unit is not a move-in, and a master-data sync never decides who lives where. A person with the right to do so states
 * that someone moved in (or out) on a date, confirms it, and this row records who confirmed it, when, which customer it concerned (optional) and what the unit's occupancy was before and became. Rows are never
 * edited or deleted: a mistake is corrected by a later, opposite event, so the history stays an honest account of what was confirmed.
 */
@Entity('unit_occupancy_events')
@Index('IDX_uoe_unit_effective', ['unit', 'effectiveDate'])
export class UnitOccupancyEvent extends BaseEntity {
  @ManyToOne(() => Unit, { nullable: false })
  @JoinColumn({ name: 'unit_id', foreignKeyConstraintName: 'FK_uoe_unit' })
  unit!: Unit;

  @Column({ name: 'event_type', type: 'enum', enum: OccupancyEventType })
  eventType!: OccupancyEventType;

  /** The day the move happened (not the day it was recorded — that is `confirmedAt`). */
  @Column({ name: 'effective_date', type: 'date' })
  effectiveDate!: string;

  /** The customer the move concerns, when the person named one. Never required, never inferred. */
  @ManyToOne(() => Customer, { nullable: true })
  @JoinColumn({ name: 'customer_id', foreignKeyConstraintName: 'FK_uoe_customer' })
  customer?: Customer | null;

  @Column({ name: 'previous_status', type: 'enum', enum: OccupancyStatus })
  previousStatus!: OccupancyStatus;

  @Column({ name: 'new_status', type: 'enum', enum: OccupancyStatus })
  newStatus!: OccupancyStatus;

  @Column({ type: 'varchar', length: 500, nullable: true })
  notes?: string | null;

  @ManyToOne(() => User, { nullable: true })
  @JoinColumn({ name: 'confirmed_by_id', foreignKeyConstraintName: 'FK_uoe_confirmed_by' })
  confirmedByUser?: User | null;

  @Column({ name: 'confirmed_at', type: 'datetime', precision: 6 })
  confirmedAt!: Date;
}
