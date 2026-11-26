import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { Unit } from '../../unit/entities/unit.entity';
import { User } from '../../user/entities/user.entity';
import { SubMeter } from './sub-meter.entity';
import {
  AssignmentEndReason,
  OPEN_SUB_METER_KEY_EXPRESSION,
  OPEN_UNIT_KEY_EXPRESSION,
} from '../meter-assignment.constants';

/**
 * One period during which ONE sub meter measured ONE unit.
 *
 * `effective_from` is the first day the meter measures the unit; `effective_to` is the day it STOPPED (exclusive): readings dated on
 * or after it belong to whatever came next, and NULL means the assignment is still open. Half-open on purpose: when a meter is
 * replaced or moved on day D, the old window ends on D and the next one starts on D, so a reading dated D belongs to exactly one of them.
 *
 * History is never edited away: a replacement closes the old row and opens a new one, an unmap closes the row, nothing is deleted.
 * At most one OPEN row exists per unit and per meter, enforced by the database through the two generated columns below; that is the
 * "no overlapping active assignments" rule. Overlaps between CLOSED rows are prevented by the service, which only ever moves a unit's
 * (and a meter's) timeline forward.
 *
 * `commissioned_on` / `initial_reading` record the commissioning of the meter on this unit (the baseline the first consumption is
 * measured from); `final_reading` is the meter's last reading when the assignment ended (the other half of a replacement's
 * continuity).
 *
 * The generated columns ARE mapped here although the application never reads or writes them: with schema sync ON on a developer
 * machine an unmapped generated column would be dropped together with its unique index, silently removing the guard (see
 * CoolingServiceAgreement, which hit exactly this). The foreign keys are mapped the way the migration made them for the same reason.
 */
@Entity('meter_assignments')
@Index('UQ_ma_open_unit', ['openUnitKey'], { unique: true })
@Index('UQ_ma_open_sub_meter', ['openSubMeterKey'], { unique: true })
@Index('IDX_ma_unit_from', ['unit', 'effectiveFrom'])
@Index('IDX_ma_sub_meter_from', ['subMeter', 'effectiveFrom'])
export class MeterAssignment extends BaseEntity {
  @ManyToOne(() => SubMeter, { nullable: false })
  @JoinColumn({ name: 'sub_meter_id', foreignKeyConstraintName: 'FK_ma_sub_meter' })
  subMeter!: SubMeter;

  @ManyToOne(() => Unit, { nullable: false })
  @JoinColumn({ name: 'unit_id', foreignKeyConstraintName: 'FK_ma_unit' })
  unit!: Unit;

  @Column({ name: 'effective_from', type: 'date' })
  effectiveFrom!: string;

  @Column({ name: 'effective_to', type: 'date', nullable: true })
  effectiveTo?: string | null;

  @Column({ name: 'end_reason', type: 'varchar', length: 20, nullable: true })
  endReason?: AssignmentEndReason | null;

  @Column({ name: 'commissioned_on', type: 'date', nullable: true })
  commissionedOn?: string | null;

  @Column({ name: 'initial_reading', type: 'decimal', precision: 14, scale: 4, nullable: true })
  initialReading?: string | null;

  @Column({ name: 'final_reading', type: 'decimal', precision: 14, scale: 4, nullable: true })
  finalReading?: string | null;

  /** Why the meter was mapped, in the operator's words. */
  @Column({ name: 'notes', type: 'varchar', length: 500, nullable: true })
  notes?: string | null;

  /** Why the assignment ended (taken off the unit, replaced, moved), in the operator's words. */
  @Column({ name: 'end_notes', type: 'varchar', length: 500, nullable: true })
  endNotes?: string | null;

  @ManyToOne(() => User, { nullable: true })
  @JoinColumn({ name: 'assigned_by_id', foreignKeyConstraintName: 'FK_ma_assigned_by' })
  assignedByUser?: User | null;

  @ManyToOne(() => User, { nullable: true })
  @JoinColumn({ name: 'ended_by_id', foreignKeyConstraintName: 'FK_ma_ended_by' })
  endedByUser?: User | null;

  /** `unit_id` while the assignment is open, else NULL; the unique index on it allows one open assignment per unit. Database-computed. */
  @Column({
    name: 'open_unit_key',
    type: 'int',
    nullable: true,
    insert: false,
    update: false,
    select: false,
    generatedType: 'VIRTUAL',
    asExpression: OPEN_UNIT_KEY_EXPRESSION,
  })
  openUnitKey?: number | null;

  /** `sub_meter_id` while the assignment is open, else NULL; the unique index on it allows one open assignment per meter. Database-computed. */
  @Column({
    name: 'open_sub_meter_key',
    type: 'int',
    nullable: true,
    insert: false,
    update: false,
    select: false,
    generatedType: 'VIRTUAL',
    asExpression: OPEN_SUB_METER_KEY_EXPRESSION,
  })
  openSubMeterKey?: number | null;
}
