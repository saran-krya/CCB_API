import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, IsNull, Not, Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AUDIT_MODULE, METER_AUDIT_ACTION } from '../../audit/audit.constants';
import { MYSQL_ERROR_CODE } from '../../common/constants/database.constants';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { SORT_ORDER } from '../../common/constants/sort.constants';
import { isValidIsoDate, todayInBusinessZone } from '../../common/utils/business-date.util';
import { paginate } from '../../common/utils/pagination.util';
import { applySearch } from '../../common/utils/search-text.util';
import { aliasColumns, applySort, resolveSortDirection } from '../../common/utils/sort.util';
import { Unit } from '../unit/entities/unit.entity';
import {
  ASSIGNMENT_SORT_COLUMNS,
  AssignMeterDto,
  CommissionMeterDto,
  MeterAssignmentQueryDto,
  MeterAssignmentResponseDto,
  RECORDED_READING_REASON_MIN_LENGTH,
  RecordAssignmentReadingDto,
  ReplaceMeterDto,
  ReplaceMeterResponseDto,
  ReplacementSuccessorDto,
  UnassignMeterDto,
} from './dto/meter-assignment.dto';
import { MasterMeter } from './entities/master-meter.entity';
import { MeterAssignment } from './entities/meter-assignment.entity';
import { MeterStatus } from './entities/meter-status.enum';
import { SubMeter } from './entities/sub-meter.entity';
import { ASSIGNMENT_END_REASON, AssignmentEndReason, ASSIGNMENT_NOTE_MAX_LENGTH } from './meter-assignment.constants';
import { assertSameProperty } from './meter-mapping.rules';
import { AliasSyncResult, syncAliasesOnReplacement } from './meter-alias-sync';

/** What the sub meter screens need to know about the assignment that is open right now. */
export interface CurrentAssignmentSummary {
  assignmentId: number;
  effectiveFrom: string;
  commissionedOn: string | null;
  initialReading: number | null;
}

const SORTABLE = aliasColumns('a', ASSIGNMENT_SORT_COLUMNS);
const SEARCH_COLUMNS = ['sm.subMeterCode', 'sm.serialNumber', 'u.unitNumber', 'p.name'] as const;

const toNumber = (value: string | number | null | undefined): number | null => (value === null || value === undefined ? null : Number(value));
const formatReading = (value: number | null | undefined): string | null => (value === null || value === undefined ? null : value.toFixed(4));
const clampNote = (value: string | null | undefined): string | null => {
  const text = (value ?? '').trim();
  return text ? text.slice(0, ASSIGNMENT_NOTE_MAX_LENGTH) : null;
};
const later = (a: string, b: string): string => (a >= b ? a : b);
const meterLabel = (meter: Pick<SubMeter, 'id' | 'subMeterCode'>): string => meter.subMeterCode ?? `#${meter.id}`;

/**
 * The life of a sub meter on a unit: mapped, commissioned, taken off, replaced.
 *
 * `sub_meters.unit_id` is the "current" pointer every existing reader uses; `meter_assignments` is the history. THIS service is the only
 * writer of both, and it writes them in ONE transaction, so the pointer always equals the open assignment's unit. Two unique indexes on
 * generated columns (see the entity) make a second open assignment for the same unit — or the same meter — impossible even if two
 * requests race; the service additionally looks first so the refusal names the meter that holds the unit.
 *
 * The timeline of a unit (and of a meter) only moves FORWARD: a new assignment cannot start before the previous one ended, so closed
 * windows can never overlap. Nothing is ever deleted: a replacement closes one row and opens another, an unmap closes the row.
 */
@Injectable()
export class MeterAssignmentService {
  constructor(
    @InjectRepository(MeterAssignment) private readonly assignments: Repository<MeterAssignment>,
    @InjectRepository(SubMeter) private readonly subMeters: Repository<SubMeter>,
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
  ) {}

  // ───────────────────────────────────────── reads ─────────────────────────────────────────

  async list(query: MeterAssignmentQueryDto) {
    const qb = this.assignments
      .createQueryBuilder('a')
      .innerJoinAndSelect('a.subMeter', 'sm')
      .innerJoinAndSelect('a.unit', 'u')
      .innerJoinAndSelect('u.property', 'p')
      .leftJoinAndSelect('a.assignedByUser', 'ab')
      .leftJoinAndSelect('a.endedByUser', 'eb');
    if (query.subMeterId) qb.andWhere('sm.id = :subMeterId', { subMeterId: query.subMeterId });
    if (query.unitId) qb.andWhere('u.id = :unitId', { unitId: query.unitId });
    if (query.propertyId) qb.andWhere('p.id = :propertyId', { propertyId: query.propertyId });
    if (query.active === true) qb.andWhere('a.effectiveTo IS NULL');
    if (query.active === false) qb.andWhere('a.effectiveTo IS NOT NULL');
    if (query.endReason) qb.andWhere('a.endReason = :endReason', { endReason: query.endReason });
    if (query.commissioned === true) qb.andWhere('a.commissionedOn IS NOT NULL');
    if (query.commissioned === false) qb.andWhere('a.commissionedOn IS NULL');
    // a row is found by what an operator has in hand: the meter's code or serial number, the unit, the property
    applySearch(qb, SEARCH_COLUMNS, query.search);
    // ORDER BY only ever from the allowlist; the assignment id keeps pages stable, in the direction of the sort.
    applySort(qb, SORTABLE, query, { key: 'effectiveFrom' });
    qb.addOrderBy('a.id', resolveSortDirection(query.sortOrder, SORT_ORDER.DESC));
    const result = await paginate(qb, query);
    const successors = await this.successorsOf(result.items);
    return { ...result, items: result.items.map((a) => this.toResponse(a, successors)) };
  }

  /** Every period one meter measured a unit, newest first. */
  async listForSubMeter(subMeterId: number): Promise<MeterAssignmentResponseDto[]> {
    if (!(await this.subMeters.exist({ where: { id: subMeterId } }))) throw new NotFoundException(ERROR_MESSAGES.SUB_METER_NOT_FOUND);
    const rows = await this.baseQuery()
      .where('sm.id = :subMeterId', { subMeterId })
      .orderBy('a.effectiveFrom', SORT_ORDER.DESC)
      .addOrderBy('a.id', SORT_ORDER.DESC)
      .getMany();
    return rows.map((a) => this.toResponse(a));
  }

  async findOne(id: number): Promise<MeterAssignmentResponseDto> {
    const row = await this.baseQuery().where('a.id = :id', { id }).getOne();
    if (!row) throw new NotFoundException('Meter assignment not found');
    return this.toResponse(row);
  }

  /** The assignment that is open right now for each of these meters (a stock meter has none). */
  async currentBySubMeterIds(subMeterIds: number[]): Promise<Map<number, CurrentAssignmentSummary>> {
    const result = new Map<number, CurrentAssignmentSummary>();
    if (subMeterIds.length === 0) return result;
    const rows = await this.assignments
      .createQueryBuilder('a')
      .innerJoin('a.subMeter', 'sm')
      .select('a.id', 'id')
      .addSelect('sm.id', 'subMeterId')
      .addSelect("DATE_FORMAT(a.effective_from, '%Y-%m-%d')", 'effectiveFrom')
      .addSelect("DATE_FORMAT(a.commissioned_on, '%Y-%m-%d')", 'commissionedOn')
      .addSelect('a.initial_reading', 'initialReading')
      .where('sm.id IN (:...ids)', { ids: subMeterIds })
      .andWhere('a.effectiveTo IS NULL')
      .getRawMany<{ id: number; subMeterId: number; effectiveFrom: string; commissionedOn: string | null; initialReading: string | null }>();
    for (const r of rows) {
      result.set(Number(r.subMeterId), {
        assignmentId: Number(r.id),
        effectiveFrom: r.effectiveFrom,
        commissionedOn: r.commissionedOn ?? null,
        initialReading: toNumber(r.initialReading),
      });
    }
    return result;
  }

  // ───────────────────────────────────────── operator actions (each owns its transaction) ─────────────────────────────────────────

  /** Maps a meter that has no unit to a unit, from `effectiveFrom` (default today). Optionally records the install reading — which commissions it. */
  async assign(subMeterId: number, dto: AssignMeterDto, actorId?: number): Promise<MeterAssignmentResponseDto> {
    const id = await this.dataSource.transaction((m) => this.assignWithin(m, subMeterId, dto, actorId));
    return this.findOne(id);
  }

  /**
   * `assign` inside the CALLER's transaction — every check and the write are exactly the ones `assign` makes (the meter is locked, must be active under an active master meter, must be unmapped, the unit must be of its
   * own property and free), so a caller that has to commit something else atomically with the assignment (the meter asset mapping records what it made, and audits it, in the same transaction) goes through the same
   * rules and cannot make an assignment `assign` would refuse. Returns the new assignment's id.
   */
  async assignWithin(m: EntityManager, subMeterId: number, dto: AssignMeterDto, actorId?: number): Promise<number> {
    const meter = await this.lockMeter(m, subMeterId);
    this.assertActive(meter, 'be mapped to a unit');
    await this.requireActiveMasterMeter(m, meter, 'be mapped to a unit');
    await this.assertNotMapped(m, meter);
    const unit = await this.loadUnit(m, dto.unitId);
    this.assertPlaced(meter, 'be mapped to a unit');
    assertSameProperty(meter.property, null, unit);
    await this.assertUnitIsFree(m, unit, meter.id);
    const from = this.cleanDate(dto.effectiveFrom, 'effectiveFrom', todayInBusinessZone());
    const saved = await this.openAssignment(m, {
      meter,
      unit,
      effectiveFrom: from,
      initialReading: dto.initialReading,
      commissionedOn: dto.initialReading !== undefined ? from : null,
      notes: dto.notes,
      actorId,
    });
    return saved.id;
  }

  /** Takes a meter off its unit and returns it to stock. The assignment is closed, never deleted. */
  async unassign(subMeterId: number, dto: UnassignMeterDto, actorId?: number): Promise<MeterAssignmentResponseDto> {
    const id = await this.dataSource.transaction(async (m) => {
      const meter = await this.lockMeter(m, subMeterId);
      const open = await this.requireOpenAssignment(m, meter, 'there is nothing to unmap');
      await this.closeAssignment(m, open, {
        effectiveTo: this.cleanDate(dto.effectiveTo, 'effectiveTo', later(todayInBusinessZone(), open.effectiveFrom)),
        finalReading: dto.finalReading,
        endReason: ASSIGNMENT_END_REASON.UNMAPPED,
        endNotes: dto.reason,
        actorId,
      });
      return open.id;
    });
    return this.findOne(id);
  }

  /**
   * Replaces the meter measuring a unit with another one, atomically: the outgoing meter's assignment ends (its last reading is kept),
   * the outgoing meter is retired (inactive — its readings and history stay), and the replacement starts on the same unit the same day.
   */
  async replace(oldSubMeterId: number, dto: ReplaceMeterDto, actorId?: number): Promise<ReplaceMeterResponseDto> {
    if (dto.replacementSubMeterId === oldSubMeterId) throw new BadRequestException('A meter cannot replace itself');
    const ids = await this.dataSource.transaction(async (m) => {
      // lock both meters in id order, so two people working on the same pair cannot deadlock
      const [low, high] = [oldSubMeterId, dto.replacementSubMeterId].sort((x, y) => x - y);
      const first = await this.lockMeter(m, low);
      const second = await this.lockMeter(m, high);
      const oldMeter = first.id === oldSubMeterId ? first : second;
      const newMeter = first.id === oldSubMeterId ? second : first;

      const open = await this.requireOpenAssignment(m, oldMeter, 'there is nothing to replace');
      this.assertPlaced(newMeter, 'take over a unit');
      this.assertPlaced(oldMeter, 'be replaced');
      if (newMeter.property!.id !== oldMeter.property!.id) {
        throw new BadRequestException(
          `Replacement meter ${meterLabel(newMeter)} belongs to property "${newMeter.property!.name}", not "${oldMeter.property!.name}" — a unit can only be served by a meter of its own property`,
        );
      }
      this.assertActive(newMeter, 'take over a unit');
      // the replacement starts a NEW assignment, so its master meter must be active; refused here, before the outgoing meter's assignment is touched
      await this.requireActiveMasterMeter(m, newMeter, 'take over a unit');
      await this.assertNotMapped(m, newMeter);

      const date = this.cleanDate(dto.effectiveDate, 'effectiveDate', later(todayInBusinessZone(), open.effectiveFrom));
      await this.closeAssignment(m, open, {
        effectiveTo: date,
        finalReading: dto.oldMeterFinalReading,
        endReason: ASSIGNMENT_END_REASON.REPLACED,
        endNotes: dto.reason,
        actorId,
        auditAction: METER_AUDIT_ACTION.REPLACE,
      });
      // the outgoing meter is retired: it stays in inventory with its history, and cannot be mapped again until someone reactivates it
      await m.query('UPDATE sub_meters SET status = ?, last_modified_by_id = ? WHERE id = ?', [MeterStatus.INACTIVE, actorId ?? null, oldMeter.id]);

      const unit = await this.loadUnit(m, open.unit.id);
      const started = await this.openAssignment(m, {
        meter: newMeter,
        unit,
        effectiveFrom: date,
        initialReading: dto.newMeterInitialReading,
        commissionedOn: dto.newMeterInitialReading !== undefined ? date : null,
        notes: `Replaces ${meterLabel(oldMeter)}: ${dto.reason}`,
        actorId,
        auditAction: METER_AUDIT_ACTION.REPLACE,
      });
      // the identifiers the reading sources use for the two meters follow the replacement, in this same transaction
      const aliasSync: AliasSyncResult = await syncAliasesOnReplacement(m, this.audit, {
        oldMeterId: oldMeter.id,
        newMeterId: newMeter.id,
        replacementDate: date,
        newIdentifiers: dto.newMeterExternalIds,
        actorId,
      });
      return { endedId: open.id, startedId: started.id, aliasSync };
    });
    const [ended, started] = await Promise.all([this.findOne(ids.endedId), this.findOne(ids.startedId)]);
    return { ended, started, aliasSync: ids.aliasSync };
  }

  /** Records the commissioning of the meter on the unit it is mapped to: the date and the baseline reading. Can be corrected later (audited). */
  async commission(subMeterId: number, dto: CommissionMeterDto, actorId?: number): Promise<MeterAssignmentResponseDto> {
    const id = await this.dataSource.transaction(async (m) => {
      const meter = await this.lockMeter(m, subMeterId);
      const open = await this.requireOpenAssignment(m, meter, 'map it to a unit before commissioning it');
      const on = this.cleanDate(dto.commissionedOn, 'commissionedOn', todayInBusinessZone());
      this.assertNotFuture(on, 'commissionedOn');
      if (on < open.effectiveFrom) {
        throw new BadRequestException(`commissionedOn cannot be before the meter was mapped to the unit (${open.effectiveFrom})`);
      }
      const before = this.snapshot(open);
      await m.query('UPDATE meter_assignments SET commissioned_on = ?, initial_reading = ? WHERE id = ?', [on, formatReading(dto.initialReading), open.id]);
      await this.audit.record(
        {
          moduleName: AUDIT_MODULE.METER,
          entityId: meter.id,
          action: METER_AUDIT_ACTION.COMMISSION,
          oldValue: before,
          newValue: { ...before, commissionedOn: on, initialReading: dto.initialReading },
          performedBy: actorId,
        },
        m,
      );
      return open.id;
    });
    return this.findOne(id);
  }

  // ───────────────────────────────────────── used by MeterService, inside ITS transaction ─────────────────────────────────────────

  /**
   * Fills in a reading that was NOT recorded when a meter took a unit over or came off it: the final reading of the assignment of a meter that was replaced / taken
   * off, the opening reading of the assignment of the meter that took over. Bill generation measures a replaced unit by exactly these two figures, so a blank one
   * blocks the unit (and its property is NOT READY) until somebody supplies it.
   *
   * What makes it safe to hand to an administrator:
   *   - it only FILLS A BLANK. A reading that is already recorded is refused (409) and never changed; correcting a recorded reading is a different, riskier action
   *     that this one deliberately cannot do;
   *   - the value must agree with what the meter itself already read: a final reading cannot be below the opening reading or below anything the meter read while it
   *     measured the unit, nor above the first reading it gave afterwards; an opening reading cannot be above the final reading or the first reading the meter gave
   *     on the unit (rejected and blank readings never count);
   *   - a reason (at least 10 characters) is required, and the whole thing is audited with who, when, the assignment, the figure and the reason;
   *   - the assignment row is locked for the transaction and the UPDATE itself only matches a row whose reading is still blank, so two administrators filling the
   *     same blank cannot both win: the second gets a 409 naming what the first recorded.
   * It touches nothing else: no reading, no other assignment, no bill — a bill already issued keeps the consumption it was generated with.
   */
  async recordMissingReading(id: number, dto: RecordAssignmentReadingDto, actorId?: number): Promise<MeterAssignmentResponseDto> {
    const wantFinal = dto.finalReading !== undefined;
    const wantInitial = dto.initialReading !== undefined;
    if (!wantFinal && !wantInitial) throw new BadRequestException('Give the final reading, the opening reading, or both — there is nothing to record');
    const reason = (dto.reason ?? '').trim();
    if (reason.length < RECORDED_READING_REASON_MIN_LENGTH) {
      throw new BadRequestException(`Give a reason of at least ${RECORDED_READING_REASON_MIN_LENGTH} characters: where the figure comes from and why it is recorded now`);
    }

    await this.dataSource.transaction(async (m) => {
      // two administrators filling the same blank queue up here; the second one then finds it filled
      await m.createQueryBuilder(MeterAssignment, 'a').setLock('pessimistic_write').where('a.id = :id', { id }).getOne();
      const row = await m.findOne(MeterAssignment, { where: { id }, relations: ['subMeter', 'unit'] });
      if (!row) throw new NotFoundException('Meter assignment not found');
      const meter = meterLabel(row.subMeter);
      const unitNumber = row.unit.unitNumber ?? `#${row.unit.id}`;
      const storedFinal = toNumber(row.finalReading);
      const storedInitial = toNumber(row.initialReading);
      const before = this.snapshot(row); // taken BEFORE anything is written: the audit entry's "old value"

      if (wantFinal) {
        if (!row.effectiveTo) {
          throw new ConflictException(`Meter ${meter} is still measuring unit ${unitNumber}: its final reading is recorded when it comes off the unit (Replace or Take off).`);
        }
        if (storedFinal !== null) {
          throw new ConflictException(`Meter ${meter} already has a final reading recorded for unit ${unitNumber} (${storedFinal}). This action only fills a blank and never overwrites a recorded reading.`);
        }
      }
      if (wantInitial && storedInitial !== null) {
        throw new ConflictException(`Meter ${meter} already has an opening reading recorded for unit ${unitNumber} (${storedInitial}). This action only fills a blank and never overwrites a recorded reading.`);
      }

      // the figure has to agree with what the meter itself read (rejected and blank readings never count)
      const facts = await this.meterReadingFacts(m, row.subMeter.id, row.effectiveFrom, row.effectiveTo ?? null);
      const finalNow = wantFinal ? (dto.finalReading as number) : storedFinal;
      const initialNow = wantInitial ? (dto.initialReading as number) : storedInitial;
      if (wantFinal) {
        const final = dto.finalReading as number;
        if (initialNow !== null && final < initialNow) {
          throw new BadRequestException(`The final reading (${final}) cannot be lower than the opening reading of meter ${meter} on this unit (${initialNow}).`);
        }
        if (facts.highestInWindow !== null && final < facts.highestInWindow) {
          throw new BadRequestException(`Meter ${meter} already read ${facts.highestInWindow} while it measured unit ${unitNumber}: its final reading (${final}) cannot be lower than that.`);
        }
        if (facts.lowestAfter !== null && final > facts.lowestAfter) {
          throw new BadRequestException(`Meter ${meter} read ${facts.lowestAfter} after it came off unit ${unitNumber}: its final reading (${final}) cannot be higher than that.`);
        }
      }
      if (wantInitial) {
        const initial = dto.initialReading as number;
        if (finalNow !== null && initial > finalNow) {
          throw new BadRequestException(`The opening reading (${initial}) cannot be higher than the final reading of meter ${meter} on this unit (${finalNow}).`);
        }
        if (facts.lowestInWindow !== null && initial > facts.lowestInWindow) {
          throw new BadRequestException(`Meter ${meter} already read ${facts.lowestInWindow} on unit ${unitNumber}: its opening reading (${initial}) cannot be higher than that.`);
        }
      }

      const sets: string[] = [];
      const params: unknown[] = [];
      const stillBlank: string[] = [];
      if (wantFinal) {
        sets.push('final_reading = ?');
        params.push(formatReading(dto.finalReading));
        stillBlank.push('final_reading IS NULL');
      }
      if (wantInitial) {
        // like Replace, an opening reading also commissions the meter on the day the assignment started (when it has no commissioning date yet)
        sets.push('initial_reading = ?', 'commissioned_on = COALESCE(commissioned_on, effective_from)');
        params.push(formatReading(dto.initialReading));
        stillBlank.push('initial_reading IS NULL');
      }
      // the WHERE only matches a row whose reading is still blank: even without the lock, an overwrite cannot happen
      const outcome = await m.query(`UPDATE meter_assignments SET ${sets.join(', ')} WHERE id = ? AND ${stillBlank.join(' AND ')}`, [...params, id]);
      if (!outcome?.affectedRows) {
        throw new ConflictException(`Someone else recorded this reading for meter ${meter} on unit ${unitNumber} first — reload the history and check what was recorded.`);
      }

      await this.audit.record(
        {
          moduleName: AUDIT_MODULE.METER,
          entityId: row.subMeter.id,
          action: METER_AUDIT_ACTION.RECORD_READING,
          oldValue: before,
          newValue: {
            ...before,
            finalReading: finalNow,
            initialReading: initialNow,
            commissionedOn: wantInitial ? (row.commissionedOn ?? row.effectiveFrom) : before.commissionedOn,
            recorded: { finalReading: wantFinal ? dto.finalReading : undefined, initialReading: wantInitial ? dto.initialReading : undefined },
            reason,
          },
          performedBy: actorId,
        },
        m,
      );
    });
    return this.findOne(id);
  }

  /**
   * What the meter's own readings say about a figure to be recorded for the assignment [from, to): the lowest and highest value it gave inside the window, and the
   * lowest it gave on or after `to` (any unit). Rejected readings and rows with no value never count.
   */
  private async meterReadingFacts(
    m: EntityManager,
    subMeterId: number,
    from: string,
    to: string | null,
  ): Promise<{ lowestInWindow: number | null; highestInWindow: number | null; lowestAfter: number | null }> {
    const rows: Array<{ lowest_in: string | null; highest_in: string | null; lowest_after: string | null }> = await m.query(
      `SELECT MIN(CASE WHEN reading_date >= ? AND (? IS NULL OR reading_date < ?) THEN reading_value END) AS lowest_in,
              MAX(CASE WHEN reading_date >= ? AND (? IS NULL OR reading_date < ?) THEN reading_value END) AS highest_in,
              MIN(CASE WHEN ? IS NOT NULL AND reading_date >= ? THEN reading_value END) AS lowest_after
         FROM meter_readings
        WHERE sub_meter_id = ? AND deleted_at IS NULL AND reading_value IS NOT NULL AND approval_status <> 'rejected'`,
      [from, to, to, from, to, to, to, to, subMeterId],
    );
    const r = rows[0];
    return { lowestInWindow: toNumber(r?.lowest_in), highestInWindow: toNumber(r?.highest_in), lowestAfter: toNumber(r?.lowest_after) };
  }

  /** A brand-new meter that is created already mapped (register meter, bulk import). The meter row exists in `m`. */
  async openForNewMeter(
    m: EntityManager,
    meter: SubMeter,
    unit: Unit,
    opts: { effectiveFrom?: string | null; actorId?: number } = {},
  ): Promise<MeterAssignment> {
    // a new assignment like any other: its master meter must be active (locked in this transaction, see requireActiveMasterMeter)
    await this.requireActiveMasterMeter(m, meter, 'be mapped to a unit');
    const today = todayInBusinessZone();
    const wanted = opts.effectiveFrom && isValidIsoDate(opts.effectiveFrom) ? opts.effectiveFrom : today;
    return this.openAssignment(m, { meter, unit, effectiveFrom: wanted > today ? today : wanted, actorId: opts.actorId });
  }

  /** The unit must be free before a new meter row that points at it is saved (the pointer's unique index would otherwise answer 409 with no names). */
  assertFreeForNewMeter(m: EntityManager, unit: Unit): Promise<void> {
    return this.assertUnitIsFree(m, unit);
  }

  /**
   * The existing "change the unit of this meter" edit (PATCH sub-meters/:id { unitId }), now recorded in the history: `unit` is the new unit,
   * null unmaps. Same unit = nothing to do. Dates are today; the explicit assign / unassign / replace actions are the way to record real dates.
   */
  async remap(m: EntityManager, meter: SubMeter, unit: Unit | null, actorId?: number): Promise<void> {
    await m.createQueryBuilder(SubMeter, 's').setLock('pessimistic_write').where('s.id = :id', { id: meter.id }).getOne();
    const open = await this.openAssignmentOf(m, meter.id);
    const currentUnitId = open?.unit.id ?? meter.unit?.id ?? null;
    if ((unit?.id ?? null) === currentUnitId) return;

    // putting the meter on a unit (a first mapping or a move) starts a NEW assignment: refused while its master meter is inactive, before the old assignment is closed.
    // Taking it off a unit (unit = null) only ends one and is always allowed.
    if (unit) await this.requireActiveMasterMeter(m, meter, 'be mapped to a unit');

    const today = todayInBusinessZone();
    let boundary = today;
    if (open) {
      boundary = later(today, open.effectiveFrom);
      await this.closeAssignment(m, open, {
        effectiveTo: boundary,
        endReason: unit ? ASSIGNMENT_END_REASON.REMAPPED : ASSIGNMENT_END_REASON.UNMAPPED,
        endNotes: 'Changed from the sub meter edit screen',
        actorId,
      });
    } else if (meter.unit) {
      // a pointer with no history behind it (should not exist once the back-fill ran): just release it
      await m.query('UPDATE sub_meters SET unit_id = NULL, last_modified_by_id = ? WHERE id = ?', [actorId ?? null, meter.id]);
    }
    if (unit) {
      this.assertPlaced(meter, 'be mapped to a unit');
      assertSameProperty(meter.property, null, unit);
      await this.assertUnitIsFree(m, unit, meter.id);
      await this.openAssignment(m, { meter, unit, effectiveFrom: boundary, notes: 'Changed from the sub meter edit screen', actorId });
    }
  }

  // ───────────────────────────────────────── internals ─────────────────────────────────────────

  /**
   * For the assignments that ended because their meter was REPLACED: the assignment that took the same unit over on that very day (the replacement meter's), so the Replacement
   * screen can show the outgoing meter's final reading beside the incoming meter's opening reading. Keyed by the ended assignment's id; an assignment that was not replaced has none.
   * Read-only: the pairing is only a lookup of the unit's own next assignment.
   */
  private async successorsOf(rows: MeterAssignment[]): Promise<Map<number, ReplacementSuccessorDto>> {
    const result = new Map<number, ReplacementSuccessorDto>();
    const replaced = rows.filter((a) => a.endReason === ASSIGNMENT_END_REASON.REPLACED && !!a.effectiveTo);
    if (replaced.length === 0) return result;
    const qb = this.assignments.createQueryBuilder('n').innerJoinAndSelect('n.subMeter', 'nsm').innerJoinAndSelect('n.unit', 'nu');
    replaced.forEach((a, i) => {
      qb.orWhere(`(nu.id = :unit${i} AND n.effectiveFrom = :from${i} AND n.id <> :self${i})`, { [`unit${i}`]: a.unit.id, [`from${i}`]: a.effectiveTo, [`self${i}`]: a.id });
    });
    const successors = await qb.orderBy('n.id', SORT_ORDER.ASC).getMany();
    for (const a of replaced) {
      const next = successors.filter((n) => n.unit.id === a.unit.id && n.effectiveFrom === a.effectiveTo).pop();
      if (!next) continue;
      result.set(a.id, {
        assignmentId: next.id,
        subMeterId: next.subMeter.id,
        subMeterCode: next.subMeter.subMeterCode ?? null,
        subMeterSerialNumber: next.subMeter.serialNumber ?? null,
        commissionedOn: next.commissionedOn ?? null,
        initialReading: toNumber(next.initialReading),
      });
    }
    return result;
  }

  private baseQuery() {
    return this.assignments
      .createQueryBuilder('a')
      .innerJoinAndSelect('a.subMeter', 'sm')
      .innerJoinAndSelect('a.unit', 'u')
      .innerJoinAndSelect('u.property', 'p')
      .leftJoinAndSelect('a.assignedByUser', 'ab')
      .leftJoinAndSelect('a.endedByUser', 'eb');
  }

  /** Locks the meter's row for the rest of the transaction (two people mapping the same meter queue up), then loads it with what the rules need. */
  private async lockMeter(m: EntityManager, id: number): Promise<SubMeter> {
    await m.createQueryBuilder(SubMeter, 's').setLock('pessimistic_write').where('s.id = :id', { id }).getOne();
    const meter = await m.findOne(SubMeter, { where: { id }, relations: ['property', 'unit', 'masterMeter'] });
    if (!meter) throw new NotFoundException(ERROR_MESSAGES.SUB_METER_NOT_FOUND);
    return meter;
  }

  /**
   * A sub meter is in the property its master meter stands at, and a master meter stands at a property only once Meter Asset Mapping (or the Register form) placed it. A meter that arrived by sync under an
   * unplaced master meter has no property, so it cannot be put on a unit — the rule `assertSameProperty` enforces has nothing to compare against and would otherwise let it through.
   */
  private assertPlaced(meter: SubMeter, action: string): void {
    if (!meter.property) {
      throw new BadRequestException(`Sub meter ${meterLabel(meter)} cannot ${action}: its master meter has not been placed at a property yet. Map the master meter to its property first.`);
    }
  }

  private async loadUnit(m: EntityManager, id: number): Promise<Unit> {
    const unit = await m.findOne(Unit, { where: { id }, relations: ['property', 'property.community'] });
    if (!unit) throw new BadRequestException(`Unit ${id} not found`);
    return unit;
  }

  private openAssignmentOf(m: EntityManager, subMeterId: number): Promise<MeterAssignment | null> {
    return m.findOne(MeterAssignment, {
      where: { subMeter: { id: subMeterId }, effectiveTo: IsNull() },
      relations: ['unit', 'unit.property', 'subMeter'],
    });
  }

  private async requireOpenAssignment(m: EntityManager, meter: SubMeter, consequence: string): Promise<MeterAssignment> {
    const open = await this.openAssignmentOf(m, meter.id);
    if (!open) throw new ConflictException(`Meter ${meterLabel(meter)} is not mapped to a unit — ${consequence}.`);
    return open;
  }

  private assertActive(meter: SubMeter, what: string): void {
    if (meter.status !== MeterStatus.ACTIVE) {
      throw new ConflictException(`Meter ${meterLabel(meter)} is inactive — activate it before it can ${what}.`);
    }
  }

  /**
   * A NEW assignment (map, replacement, unit change) needs an ACTIVE parent master meter: a deactivated master meter takes no further part in the property's metering
   * (MeterService.setMasterMeterStatus), so no sub meter may be installed under it until it is activated again. Ending an assignment (take off, the outgoing side of a
   * replacement) is never refused here, and no existing assignment, reading or history is touched.
   *
   * Race with a deactivation: the master meter's row is locked FOR UPDATE inside the caller's transaction and its status is read through THAT locking read — the latest committed
   * value, never the snapshot an earlier read of this transaction may hold. setMasterMeterStatus takes the same lock before it counts the installed sub meters, so the two
   * serialise: a deactivation that gets the lock first is seen here (refused); one that waits for this transaction counts the assignment it commits (and is refused with a 409).
   * Lock order is always sub meter row → master meter row here, and a deactivation holds the master row while only READING sub meters and assignments, so neither waits on
   * the other in a cycle. Call it after lockMeter, and before the first write.
   */
  private async requireActiveMasterMeter(m: EntityManager, meter: SubMeter, what: string): Promise<void> {
    const masterId = meter.masterMeter?.id;
    const master = masterId ? await m.createQueryBuilder(MasterMeter, 'mm').setLock('pessimistic_write').where('mm.id = :id', { id: masterId }).getOne() : null;
    if (!master) throw new ConflictException(`Meter ${meterLabel(meter)} has no master meter on file — it cannot ${what}.`);
    if (master.status !== MeterStatus.ACTIVE) {
      throw new ConflictException(`Master meter ${master.masterMeterCode ?? `#${master.id}`} is inactive — activate it before meter ${meterLabel(meter)} can ${what}.`);
    }
  }

  private async assertNotMapped(m: EntityManager, meter: SubMeter): Promise<void> {
    const open = await this.openAssignmentOf(m, meter.id);
    const unitNumber = open?.unit.unitNumber ?? meter.unit?.unitNumber;
    if (open || meter.unit) {
      throw new ConflictException(`Meter ${meterLabel(meter)} is already mapped to unit ${unitNumber} — take it off that unit first, or use Replace.`);
    }
  }

  /** One meter per unit. Names the meter that holds it (the unique indexes would only say "duplicate"). `exceptSubMeterId` is the meter being worked on. */
  private async assertUnitIsFree(m: EntityManager, unit: Unit, exceptSubMeterId?: number): Promise<void> {
    const pointer = m.createQueryBuilder(SubMeter, 's').where('s.unit_id = :unitId', { unitId: unit.id });
    if (exceptSubMeterId) pointer.andWhere('s.id <> :except', { except: exceptSubMeterId });
    const byPointer = await pointer.getOne();
    const holder =
      byPointer ??
      (
        await m.findOne(MeterAssignment, {
          where: { unit: { id: unit.id }, effectiveTo: IsNull(), ...(exceptSubMeterId ? { subMeter: { id: Not(exceptSubMeterId) } } : {}) },
          relations: ['subMeter'],
        })
      )?.subMeter;
    if (holder) {
      throw new ConflictException(`Unit ${unit.unitNumber} already has meter ${meterLabel(holder)} mapped to it — unmap that meter first, or choose another unit.`);
    }
  }

  private cleanDate(value: string | undefined, field: string, fallback: string): string {
    const date = value ?? fallback;
    if (!isValidIsoDate(date)) throw new BadRequestException(`${field} is not a valid date (YYYY-MM-DD)`);
    return date;
  }

  private assertNotFuture(date: string, field: string): void {
    if (date > todayInBusinessZone()) throw new BadRequestException(`${field} cannot be in the future`);
  }

  /** The day the unit's (or meter's) last assignment ended — the earliest day a new one may start. */
  private async lastEnd(m: EntityManager, by: 'unit_id' | 'sub_meter_id', id: number): Promise<string | null> {
    const rows: Array<{ last_end: string | null }> = await m.query(
      `SELECT DATE_FORMAT(MAX(effective_to), '%Y-%m-%d') AS last_end FROM meter_assignments WHERE ${by} = ? AND deleted_at IS NULL`,
      [id],
    );
    return rows[0]?.last_end ?? null;
  }

  /** Opens a NEW assignment. Every caller (assign, replace, remap, openForNewMeter) has already called requireActiveMasterMeter in the same transaction. */
  private async openAssignment(
    m: EntityManager,
    input: {
      meter: SubMeter;
      unit: Unit;
      effectiveFrom: string;
      initialReading?: number | null;
      commissionedOn?: string | null;
      notes?: string | null;
      actorId?: number;
      auditAction?: string;
    },
  ): Promise<MeterAssignment> {
    const { meter, unit, effectiveFrom, actorId } = input;
    this.assertNotFuture(effectiveFrom, 'effectiveFrom');

    // the timeline only moves forward: closed windows can never overlap
    const unitEnd = await this.lastEnd(m, 'unit_id', unit.id);
    if (unitEnd && unitEnd > effectiveFrom) {
      throw new ConflictException(`Unit ${unit.unitNumber} was measured by another meter until ${unitEnd} — a meter cannot start measuring it before that date.`);
    }
    const meterEnd = await this.lastEnd(m, 'sub_meter_id', meter.id);
    if (meterEnd && meterEnd > effectiveFrom) {
      throw new ConflictException(`Meter ${meterLabel(meter)} stopped measuring its previous unit on ${meterEnd} — it cannot start on another unit before that date.`);
    }

    const row = m.create(MeterAssignment, {
      subMeter: { id: meter.id } as SubMeter,
      unit: { id: unit.id } as Unit,
      effectiveFrom,
      effectiveTo: null,
      endReason: null,
      commissionedOn: input.commissionedOn ?? null,
      initialReading: formatReading(input.initialReading),
      finalReading: null,
      notes: clampNote(input.notes),
      assignedByUser: actorId ? ({ id: actorId } as never) : null,
    });
    let saved: MeterAssignment;
    try {
      saved = await m.save(MeterAssignment, row);
    } catch (err) {
      throw this.toConflict(err);
    }

    // the "current" pointer every existing reader uses
    await m.query('UPDATE sub_meters SET unit_id = ?, last_modified_by_id = COALESCE(?, last_modified_by_id) WHERE id = ?', [unit.id, actorId ?? null, meter.id]);

    // readings that arrived while the meter was not mapped were stored without a unit; now that it is, they belong to this unit
    await m.query(
      `UPDATE meter_readings
          SET unit_id = ?, property_id = COALESCE(property_id, ?), community_id = COALESCE(community_id, ?)
        WHERE sub_meter_id = ? AND unit_id IS NULL AND deleted_at IS NULL AND reading_date >= ?`,
      [unit.id, unit.property?.id ?? null, unit.property?.community?.id ?? null, meter.id, effectiveFrom],
    );

    const snapshot = { ...this.snapshot({ ...saved, subMeter: { id: meter.id } as SubMeter, unit: { id: unit.id } as Unit }) };
    await this.audit.record(
      {
        moduleName: AUDIT_MODULE.METER,
        entityId: meter.id,
        action: input.auditAction ?? METER_AUDIT_ACTION.MAP,
        oldValue: null,
        newValue: snapshot,
        performedBy: actorId,
      },
      m,
    );
    return saved;
  }

  private async closeAssignment(
    m: EntityManager,
    open: MeterAssignment,
    input: {
      effectiveTo: string;
      finalReading?: number | null;
      endReason: AssignmentEndReason;
      endNotes?: string | null;
      actorId?: number;
      auditAction?: string;
    },
  ): Promise<void> {
    this.assertNotFuture(input.effectiveTo, 'effectiveTo');
    if (input.effectiveTo < open.effectiveFrom) {
      throw new BadRequestException(`effectiveTo (${input.effectiveTo}) cannot be before the assignment started (${open.effectiveFrom})`);
    }
    const before = this.snapshot(open);
    await m.query(
      `UPDATE meter_assignments
          SET effective_to = ?, end_reason = ?, final_reading = ?, end_notes = ?, ended_by_id = ?
        WHERE id = ?`,
      [input.effectiveTo, input.endReason, formatReading(input.finalReading), clampNote(input.endNotes), input.actorId ?? null, open.id],
    );
    // release the pointer BEFORE anything else can claim the unit (its unique index allows one meter per unit)
    await m.query('UPDATE sub_meters SET unit_id = NULL, last_modified_by_id = COALESCE(?, last_modified_by_id) WHERE id = ? AND unit_id = ?', [
      input.actorId ?? null,
      open.subMeter.id,
      open.unit.id,
    ]);
    await this.audit.record(
      {
        moduleName: AUDIT_MODULE.METER,
        entityId: open.subMeter.id,
        action: input.auditAction ?? METER_AUDIT_ACTION.UNMAP,
        oldValue: before,
        newValue: { ...before, effectiveTo: input.effectiveTo, endReason: input.endReason, finalReading: input.finalReading ?? null },
        performedBy: input.actorId,
      },
      m,
    );
  }

  /** Dup-key on the open-assignment indexes = someone else got there first. */
  private toConflict(err: unknown): Error {
    const message = err instanceof Error ? err.message : String(err);
    const isDuplicate = /duplicate entry/i.test(message) || (err as { code?: string })?.code === MYSQL_ERROR_CODE.DUP_ENTRY;
    if (!isDuplicate) return err instanceof Error ? err : new Error(message);
    if (message.includes('UQ_ma_open_sub_meter')) return new ConflictException('That meter was just mapped to a unit by someone else — reload and check its current mapping.');
    if (message.includes('UQ_ma_open_unit')) return new ConflictException('That unit just got a meter from someone else — reload and check its current mapping.');
    return new ConflictException('This mapping conflicts with an existing one — reload and try again.');
  }

  private snapshot(a: Pick<MeterAssignment, 'id' | 'subMeter' | 'unit' | 'effectiveFrom' | 'effectiveTo' | 'endReason' | 'commissionedOn' | 'initialReading' | 'finalReading'>) {
    return {
      assignmentId: a.id,
      subMeterId: a.subMeter.id,
      unitId: a.unit.id,
      effectiveFrom: a.effectiveFrom,
      effectiveTo: a.effectiveTo ?? null,
      endReason: a.endReason ?? null,
      commissionedOn: a.commissionedOn ?? null,
      initialReading: toNumber(a.initialReading),
      finalReading: toNumber(a.finalReading),
    };
  }

  /** `successors` is given only by the list: it adds `replacedBy` (null when the assignment was not replaced). */
  private toResponse(a: MeterAssignment, successors?: Map<number, ReplacementSuccessorDto>): MeterAssignmentResponseDto {
    const person = (u?: { firstName?: string; lastName?: string } | null) => [u?.firstName, u?.lastName].filter(Boolean).join(' ') || null;
    return {
      id: a.id,
      subMeterId: a.subMeter.id,
      subMeterCode: a.subMeter.subMeterCode ?? null,
      subMeterSerialNumber: a.subMeter.serialNumber ?? null,
      unitId: a.unit.id,
      unitNumber: a.unit.unitNumber ?? null,
      propertyId: a.unit.property?.id ?? null,
      propertyName: a.unit.property?.name ?? null,
      effectiveFrom: a.effectiveFrom,
      effectiveTo: a.effectiveTo ?? null,
      isActive: !a.effectiveTo,
      endReason: a.endReason ?? null,
      commissioned: !!a.commissionedOn,
      commissionedOn: a.commissionedOn ?? null,
      initialReading: toNumber(a.initialReading),
      finalReading: toNumber(a.finalReading),
      notes: a.notes ?? null,
      endNotes: a.endNotes ?? null,
      assignedByName: person(a.assignedByUser),
      endedByName: person(a.endedByUser),
      createdAt: a.createdAt,
      ...(successors ? { replacedBy: successors.get(a.id) ?? null } : {}),
    };
  }
}
