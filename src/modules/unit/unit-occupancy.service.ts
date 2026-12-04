import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AUDIT_MODULE, MASTER_DATA_AUDIT_ACTION } from '../../audit/audit.constants';
import { Actor } from '../../common/security/actor';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { ConfirmOccupancyDto, UnitOccupancyEventDto } from './dto/unit-occupancy.dto';
import { OccupancyEventType, UnitOccupancyEvent } from './entities/unit-occupancy-event.entity';
import { OccupancyStatus, Unit, UnitStatus } from './entities/unit.entity';

/** Today as YYYY-MM-DD in the server's calendar — what "not in the future" is judged against. */
function today(now: Date): string {
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

/**
 * Who is in a unit — the ONLY writer of `units.occupancy_status` to `occupied` or `vacant`.
 *
 * The rules (the business's, written down once):
 *  - Registering a customer does not change occupancy. Mapping a customer to a unit does not change occupancy. A master-data sync never writes occupancy (it is not a field a source may own) and never infers it
 *    from customer records. A unit that arrived from a source starts `unknown` — "Unknown / Not Registered".
 *  - A person with the right to (UNIT_MOVE_IN / UNIT_MOVE_OUT) CONFIRMS that someone moved in or out, on a date, explicitly. Only then does the unit become `occupied` / `vacant`.
 *  - Each confirmation is a row in `unit_occupancy_events` and an audit entry, written in the same transaction as the change; neither is ever edited or deleted. A mistake is corrected by a later, opposite event.
 *  - A move-in needs a live, ACTIVE unit that is not already occupied; a move-out needs one that is not already vacant (an `unknown` unit may be confirmed vacant — somebody checked). A named customer must already be linked
 *    to the unit; naming one is optional and never creates the link.
 */
@Injectable()
export class UnitOccupancyService {
  constructor(
    @InjectRepository(UnitOccupancyEvent) private readonly events: Repository<UnitOccupancyEvent>,
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
  ) {}

  moveIn(unitId: number, dto: ConfirmOccupancyDto, actor: Actor, now: Date = new Date()): Promise<UnitOccupancyEventDto> {
    return this.confirm(unitId, OccupancyEventType.MOVE_IN, dto, actor, now);
  }

  moveOut(unitId: number, dto: ConfirmOccupancyDto, actor: Actor, now: Date = new Date()): Promise<UnitOccupancyEventDto> {
    return this.confirm(unitId, OccupancyEventType.MOVE_OUT, dto, actor, now);
  }

  private async confirm(unitId: number, eventType: OccupancyEventType, dto: ConfirmOccupancyDto, actor: Actor, now: Date): Promise<UnitOccupancyEventDto> {
    if (dto.confirmed !== true) throw new BadRequestException('Confirm the move to continue.');
    if (dto.effectiveDate > today(now)) throw new BadRequestException('The date of a confirmed move cannot be in the future.');
    const userId = actor.kind === 'user' ? actor.id : null;

    const savedId = await this.dataSource.transaction(async (manager) => {
      // The unit row is locked for the length of the confirmation: two people confirming at once cannot both read "unknown" and both write.
      const unit = await manager.getRepository(Unit).findOne({ where: { id: unitId }, lock: { mode: 'pessimistic_write' } });
      if (!unit) throw new NotFoundException(ERROR_MESSAGES.UNIT_NOT_FOUND);

      const previous = unit.occupancyStatus;
      let next: OccupancyStatus;
      if (eventType === OccupancyEventType.MOVE_IN) {
        if (unit.status !== UnitStatus.ACTIVE) throw new ConflictException(`A ${unit.status} unit cannot be moved into. Only an active unit can be occupied.`);
        if (previous === OccupancyStatus.OCCUPIED) throw new ConflictException('This unit is already occupied. Confirm the move-out of the current occupants first.');
        next = OccupancyStatus.OCCUPIED;
      } else {
        if (previous === OccupancyStatus.VACANT) throw new ConflictException('This unit is already vacant.');
        next = OccupancyStatus.VACANT;
      }

      let customerId: number | null = null;
      if (dto.customerId !== undefined) {
        const [row] = await manager.query(
          `SELECT c.id FROM customers c
            WHERE c.id = ? AND c.deleted_at IS NULL
              AND (c.unit_id = ? OR EXISTS (SELECT 1 FROM customer_additional_units cau WHERE cau.customer_id = c.id AND cau.unit_id = ?))`,
          [dto.customerId, unitId, unitId],
        );
        if (!row) throw new BadRequestException('That customer is not linked to this unit. Link the customer to the unit first; linking alone does not change occupancy.');
        customerId = dto.customerId;
      }

      await manager.getRepository(Unit).update({ id: unitId }, { occupancyStatus: next });
      const event = await manager.getRepository(UnitOccupancyEvent).save(
        manager.getRepository(UnitOccupancyEvent).create({
          unit: { id: unitId } as Unit,
          eventType,
          effectiveDate: dto.effectiveDate,
          customer: customerId !== null ? ({ id: customerId } as never) : null,
          previousStatus: previous,
          newStatus: next,
          notes: dto.notes?.trim() ? dto.notes.trim() : null,
          confirmedByUser: userId !== null ? ({ id: userId } as never) : null,
          confirmedAt: now,
        }),
      );
      await this.audit.record(
        {
          moduleName: AUDIT_MODULE.UNITS,
          entityId: unitId,
          action: eventType === OccupancyEventType.MOVE_IN ? MASTER_DATA_AUDIT_ACTION.MOVE_IN : MASTER_DATA_AUDIT_ACTION.MOVE_OUT,
          oldValue: { occupancyStatus: previous },
          newValue: { occupancyStatus: next, effectiveDate: dto.effectiveDate, customerId, eventId: event.id },
          performedBy: userId ?? undefined,
        },
        manager,
        actor,
      );
      return event.id;
    });

    const [created] = await this.history(unitId, savedId);
    return created;
  }

  /** The confirmed moves of one unit, newest first (or just one of them, by id). */
  async history(unitId: number, onlyEventId?: number): Promise<UnitOccupancyEventDto[]> {
    const rows: Array<{
      id: number; unit_id: number; event_type: OccupancyEventType; effective_date: string; customer_id: number | null; customer_name: string | null;
      previous_status: OccupancyStatus; new_status: OccupancyStatus; notes: string | null; confirmed_by_id: number | null; first_name: string | null; last_name: string | null; confirmed_at: Date | string;
    }> = await this.dataSource.query(
      `SELECT e.id, e.unit_id, e.event_type, DATE_FORMAT(e.effective_date, '%Y-%m-%d') AS effective_date, e.customer_id, c.full_name AS customer_name,
              e.previous_status, e.new_status, e.notes, e.confirmed_by_id, u.first_name, u.last_name, e.confirmed_at
         FROM unit_occupancy_events e
         LEFT JOIN customers c ON c.id = e.customer_id
         LEFT JOIN users u ON u.id = e.confirmed_by_id
        WHERE e.unit_id = ? AND e.deleted_at IS NULL ${onlyEventId !== undefined ? 'AND e.id = ?' : ''}
        ORDER BY e.effective_date DESC, e.id DESC`,
      onlyEventId !== undefined ? [unitId, onlyEventId] : [unitId],
    );
    return rows.map((row) => ({
      id: row.id,
      unitId: row.unit_id,
      eventType: row.event_type,
      effectiveDate: row.effective_date,
      customerId: row.customer_id,
      customerName: row.customer_name,
      previousStatus: row.previous_status,
      newStatus: row.new_status,
      notes: row.notes,
      confirmedById: row.confirmed_by_id,
      confirmedByName: [row.first_name, row.last_name].filter(Boolean).join(' ') || null,
      confirmedAt: new Date(row.confirmed_at).toISOString(),
    }));
  }
}
