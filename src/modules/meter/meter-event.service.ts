import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { AUDIT_MODULE, METER_AUDIT_ACTION, READING_RECOVERY_AUDIT_ACTION } from '../../audit/audit.constants';
import { AuditService } from '../../audit/audit.service';
import { MYSQL_ERROR_CODE } from '../../common/constants/database.constants';
import { isValidIsoDate, todayInBusinessZone } from '../../common/utils/business-date.util';
import { paginate } from '../../common/utils/pagination.util';
import { aliasColumns, applySort } from '../../common/utils/sort.util';
import { ReadingReevaluationService } from '../reading-source/reading-reevaluation.service';
import { MeterReading } from '../sftp/entities/meter-reading.entity';
import { User } from '../user/entities/user.entity';
import { MeterEventQueryDto, MeterEventResponse, METER_EVENT_SORT_COLUMNS, ProposeMeterEventDto, RejectMeterEventDto, VerifyMeterEventDto } from './dto/meter-event.dto';
import { MeterEvent, MeterEventStatus, MeterEventType } from './entities/meter-event.entity';
import { SubMeter } from './entities/sub-meter.entity';

/** The most readings one verification re-evaluates (the readings of one meter after one event: a handful in practice). */
const MAX_REEVALUATED = 500;

const SORTABLE = aliasColumns('e', METER_EVENT_SORT_COLUMNS);

const num = (value: string | number | null | undefined): number | null => (value === null || value === undefined ? null : Number(value));
const fmt = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(4).replace(/0+$/, '').replace(/\.$/, ''));

/**
 * Meter events: a legitimate reset, register roll-over or baseline correction of a sub meter's register, kept as history and explained to the checks and to the bill.
 *
 * Two people: one PROPOSES (METER_EVENT_RECORD), another VERIFIES (METER_EVENT_VERIFY) — never the same person — and only a verified event changes anything: the readings after it are no
 * longer flagged "counter went backwards" (VAL-008) and the bill measures the stretch around it as two registers instead of closing − opening. Verifying also re-evaluates the pending
 * readings the event explains, in the same transaction. A verified event is history: it is never edited or deleted — a wrong one is answered by a new event.
 *
 * The figures are checked against what the meter has actually read, so an event cannot contradict the readings it is meant to explain: the register cannot have been LOWER before the
 * event than the last accepted reading before it, nor restart ABOVE the first accepted reading after it.
 */
@Injectable()
export class MeterEventService {
  constructor(
    @InjectRepository(MeterEvent) private readonly events: Repository<MeterEvent>,
    @InjectRepository(SubMeter) private readonly subMeters: Repository<SubMeter>,
    @InjectRepository(MeterReading) private readonly readings: Repository<MeterReading>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
    private readonly reevaluation: ReadingReevaluationService,
  ) {}

  // ───────────────────────────────────────── reads ─────────────────────────────────────────

  async list(query: MeterEventQueryDto) {
    const qb = this.events.createQueryBuilder('e').innerJoinAndSelect('e.subMeter', 'sm').leftJoinAndSelect('sm.unit', 'u').leftJoinAndSelect('e.sourceReading', 'sr');
    if (query.subMeterId) qb.andWhere('sm.id = :subMeterId', { subMeterId: query.subMeterId });
    if (query.status) qb.andWhere('e.status = :status', { status: query.status });
    if (query.eventType) qb.andWhere('e.eventType = :eventType', { eventType: query.eventType });
    applySort(qb, SORTABLE, query, { key: 'eventDate' });
    qb.addOrderBy('e.id', 'DESC');
    const result = await paginate(qb, query);
    const names = await this.userNames(result.items.flatMap((e) => [e.recordedById, e.verifiedById]));
    return { ...result, items: result.items.map((e) => this.toResponse(e, names)) };
  }

  async listForSubMeter(subMeterId: number): Promise<MeterEventResponse[]> {
    if (!(await this.subMeters.exist({ where: { id: subMeterId } }))) throw new NotFoundException('Sub meter not found');
    const rows = await this.events.createQueryBuilder('e').innerJoinAndSelect('e.subMeter', 'sm').leftJoinAndSelect('sm.unit', 'u').leftJoinAndSelect('e.sourceReading', 'sr').where('sm.id = :subMeterId', { subMeterId }).orderBy('e.eventDate', 'DESC').addOrderBy('e.id', 'DESC').getMany();
    const names = await this.userNames(rows.flatMap((e) => [e.recordedById, e.verifiedById]));
    return rows.map((e) => this.toResponse(e, names));
  }

  async findOne(id: number): Promise<MeterEventResponse> {
    const row = await this.load(id);
    return this.toResponse(row, await this.userNames([row.recordedById, row.verifiedById]));
  }

  // ───────────────────────────────────────── actions ─────────────────────────────────────────

  /** Proposes an event. It changes nothing until it is verified. */
  async propose(dto: ProposeMeterEventDto, actorId?: number): Promise<MeterEventResponse> {
    let subMeterId = dto.subMeterId;
    let eventDate = dto.eventDate;
    let sourceReadingId: number | null = null;
    let suggestedBefore: number | null = null;

    if (dto.sourceReadingId) {
      const reading = await this.readings.findOne({ where: { id: dto.sourceReadingId }, relations: { subMeter: true } });
      if (!reading) throw new NotFoundException('The reading this event is proposed from was not found');
      if (!reading.subMeter) throw new BadRequestException('That reading is not linked to a meter, so a register event cannot be proposed from it. Link it first.');
      if (subMeterId && subMeterId !== reading.subMeter.id) throw new BadRequestException('The reading belongs to another meter than the one named');
      subMeterId = reading.subMeter.id;
      eventDate = eventDate ?? reading.readingDate;
      sourceReadingId = reading.id;
    }
    if (!subMeterId) throw new BadRequestException('Name the sub meter (or the reading) the event is about');
    if (!eventDate || !isValidIsoDate(eventDate)) throw new BadRequestException('eventDate must be a real date written YYYY-MM-DD');
    if (eventDate > todayInBusinessZone()) throw new BadRequestException('eventDate cannot be in the future');

    const meter = await this.subMeters.findOne({ where: { id: subMeterId }, select: { id: true, subMeterCode: true } });
    if (!meter) throw new NotFoundException('Sub meter not found');

    const before = await this.acceptedBefore(subMeterId, eventDate);
    const after = await this.acceptedFrom(subMeterId, eventDate);
    if (sourceReadingId !== null && before) suggestedBefore = before.value;

    const readingBefore = dto.readingBefore ?? suggestedBefore;
    if (readingBefore === null || readingBefore === undefined) {
      throw new BadRequestException('Give the last register value before the event (`readingBefore`; for a roll-over, the value the register wraps at)');
    }
    const baselineAfter = dto.baselineAfter ?? 0;
    if (dto.eventType === MeterEventType.BASELINE_CORRECTION && dto.baselineAfter === undefined) {
      throw new BadRequestException('A baseline correction needs the value the register was corrected to (`baselineAfter`)');
    }
    if (dto.eventType === MeterEventType.ROLLOVER && !(readingBefore > baselineAfter)) {
      throw new BadRequestException('A roll-over wraps from a high value (`readingBefore`) to a lower one (`baselineAfter`)');
    }
    // the figures must agree with what the meter itself read
    if (before && readingBefore < before.value) {
      throw new BadRequestException(`The meter read ${fmt(before.value)} on ${before.date}, before the event: the register cannot have been lower (${fmt(readingBefore)}) just before it.`);
    }
    if (after && after.value < baselineAfter) {
      throw new BadRequestException(`The meter read ${fmt(after.value)} on ${after.date}, after the event: the register cannot have restarted above that (${fmt(baselineAfter)}).`);
    }

    const saved = await this.events.save(
      this.events.create({
        subMeter: { id: subMeterId } as SubMeter,
        eventType: dto.eventType,
        eventDate,
        readingBefore: readingBefore.toFixed(4),
        baselineAfter: baselineAfter.toFixed(4),
        status: MeterEventStatus.PENDING,
        reason: dto.reason.trim(),
        sourceReading: sourceReadingId ? ({ id: sourceReadingId } as MeterReading) : null,
        recordedById: actorId ?? null,
      }),
    ).catch((err: unknown) => {
      if (err instanceof Error && (/duplicate entry/i.test(err.message) || (err as { code?: string }).code === MYSQL_ERROR_CODE.DUP_ENTRY)) {
        throw new ConflictException(`A ${dto.eventType.replace('_', ' ')} of meter ${meter.subMeterCode ?? `#${meter.id}`} on ${eventDate} already exists.`);
      }
      throw err;
    });
    await this.audit.record({
      moduleName: AUDIT_MODULE.METER,
      entityId: subMeterId,
      action: METER_AUDIT_ACTION.EVENT_PROPOSE,
      newValue: { eventId: saved.id, eventType: dto.eventType, eventDate, readingBefore, baselineAfter, sourceReadingId, reason: dto.reason.trim() },
      performedBy: actorId,
    });
    return this.findOne(saved.id);
  }

  /** A second person confirms the event. In the SAME transaction the pending readings it explains are re-evaluated. */
  async verify(id: number, dto: VerifyMeterEventDto, actorId?: number): Promise<MeterEventResponse> {
    let reevaluated = 0;
    await this.dataSource.transaction(async (manager) => {
      const event = await this.lock(manager, id);
      if (event.status !== MeterEventStatus.PENDING) throw new ConflictException(`This event is already ${event.status}.`);
      if (actorId !== undefined && event.recordedById === actorId) {
        throw new ForbiddenException('The person who proposed an event cannot verify it: another authorised person has to.');
      }
      const note = dto.note?.trim() || null;
      await manager.update(MeterEvent, id, { status: MeterEventStatus.VERIFIED, verifiedById: actorId ?? null, verifiedAt: new Date(), verificationNote: note });

      // the pending readings this event explains (flagged "counter went backwards", the worst finding or not)
      const rows: Array<{ id: number }> = await manager.query(
        `SELECT DISTINCT r.id AS id FROM meter_readings r LEFT JOIN meter_reading_findings f ON f.reading_id = r.id
          WHERE r.sub_meter_id = ? AND r.reading_date >= ? AND r.approval_status = 'pending' AND r.deleted_at IS NULL AND (r.anomaly_code = 'VAL-008' OR f.code = 'VAL-008')
          ORDER BY r.id LIMIT ${MAX_REEVALUATED}`,
        [event.subMeter.id, event.eventDate],
      );
      const outcomes = await this.reevaluation.reevaluateInside(manager, rows.map((r) => Number(r.id)), {
        reason: `${event.eventType.replace('_', ' ')} event #${id} verified`,
        actorId,
        relink: false,
        auditAction: READING_RECOVERY_AUDIT_ACTION.EVENT_REEVALUATE,
      });
      reevaluated = outcomes.filter((o) => o.action === 'reevaluated' || o.action === 'relinked').length;
      await this.audit.record(
        {
          moduleName: AUDIT_MODULE.METER,
          entityId: event.subMeter.id,
          action: METER_AUDIT_ACTION.EVENT_VERIFY,
          oldValue: { status: MeterEventStatus.PENDING },
          newValue: { eventId: id, status: MeterEventStatus.VERIFIED, note, reevaluatedReadings: reevaluated, examinedReadings: rows.length },
          performedBy: actorId,
        },
        manager,
      );
    });
    return { ...(await this.findOne(id)), reevaluatedReadings: reevaluated };
  }

  /** Not accepted (by a verifier, or withdrawn by its author): the event stays on file as rejected and changes nothing. */
  async reject(id: number, dto: RejectMeterEventDto, actorId?: number): Promise<MeterEventResponse> {
    await this.dataSource.transaction(async (manager) => {
      const event = await this.lock(manager, id);
      if (event.status !== MeterEventStatus.PENDING) throw new ConflictException(`This event is already ${event.status}.`);
      await manager.update(MeterEvent, id, { status: MeterEventStatus.REJECTED, verifiedById: actorId ?? null, verifiedAt: new Date(), verificationNote: dto.reason.trim() });
      await this.audit.record(
        { moduleName: AUDIT_MODULE.METER, entityId: event.subMeter.id, action: METER_AUDIT_ACTION.EVENT_REJECT, oldValue: { status: MeterEventStatus.PENDING }, newValue: { eventId: id, status: MeterEventStatus.REJECTED, reason: dto.reason.trim() }, performedBy: actorId },
        manager,
      );
    });
    return this.findOne(id);
  }

  // ───────────────────────────────────────── internals ─────────────────────────────────────────

  private async load(id: number): Promise<MeterEvent> {
    const row = await this.events.createQueryBuilder('e').innerJoinAndSelect('e.subMeter', 'sm').leftJoinAndSelect('sm.unit', 'u').leftJoinAndSelect('e.sourceReading', 'sr').where('e.id = :id', { id }).getOne();
    if (!row) throw new NotFoundException('Meter event not found');
    return row;
  }

  /** The event row locked for the rest of the transaction (two verifiers queue up), with its meter. */
  private async lock(manager: EntityManager, id: number): Promise<MeterEvent> {
    await manager.createQueryBuilder(MeterEvent, 'e').setLock('pessimistic_write').where('e.id = :id', { id }).getOne();
    const row = await manager.findOne(MeterEvent, { where: { id }, relations: { subMeter: true } });
    if (!row) throw new NotFoundException('Meter event not found');
    return row;
  }

  /** The last ACCEPTED reading (approved, with a value) dated before `date`. */
  private async acceptedBefore(subMeterId: number, date: string): Promise<{ date: string; value: number } | null> {
    const rows: Array<{ d: string; v: string }> = await this.dataSource.query(
      "SELECT DATE_FORMAT(reading_date, '%Y-%m-%d') AS d, reading_value AS v FROM meter_readings WHERE sub_meter_id = ? AND reading_date < ? AND approval_status = 'approved' AND reading_value IS NOT NULL AND deleted_at IS NULL ORDER BY reading_date DESC LIMIT 1",
      [subMeterId, date],
    );
    return rows[0] ? { date: rows[0].d, value: Number(rows[0].v) } : null;
  }

  /** The first ACCEPTED reading dated on or after `date`. */
  private async acceptedFrom(subMeterId: number, date: string): Promise<{ date: string; value: number } | null> {
    const rows: Array<{ d: string; v: string }> = await this.dataSource.query(
      "SELECT DATE_FORMAT(reading_date, '%Y-%m-%d') AS d, reading_value AS v FROM meter_readings WHERE sub_meter_id = ? AND reading_date >= ? AND approval_status = 'approved' AND reading_value IS NOT NULL AND deleted_at IS NULL ORDER BY reading_date ASC LIMIT 1",
      [subMeterId, date],
    );
    return rows[0] ? { date: rows[0].d, value: Number(rows[0].v) } : null;
  }

  private async userNames(ids: Array<number | null | undefined>): Promise<Map<number, string>> {
    const distinct = [...new Set(ids.filter((i): i is number => typeof i === 'number'))];
    const map = new Map<number, string>();
    if (distinct.length === 0) return map;
    for (const u of await this.users.find({ where: { id: In(distinct) }, select: ['id', 'firstName', 'lastName', 'email'] })) {
      map.set(u.id, `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() || u.email);
    }
    return map;
  }

  private toResponse(e: MeterEvent, names: Map<number, string>): MeterEventResponse {
    return {
      id: e.id,
      subMeterId: e.subMeter.id,
      subMeterCode: e.subMeter.subMeterCode ?? null,
      serialNumber: e.subMeter.serialNumber ?? null,
      unitNumber: e.subMeter.unit?.unitNumber ?? null,
      eventType: e.eventType,
      eventDate: String(e.eventDate).slice(0, 10),
      readingBefore: num(e.readingBefore),
      baselineAfter: Number(e.baselineAfter),
      status: e.status,
      reason: e.reason,
      sourceReadingId: e.sourceReading?.id ?? null,
      recordedById: e.recordedById,
      recordedByName: e.recordedById !== null ? (names.get(e.recordedById) ?? null) : null,
      recordedAt: e.createdAt,
      verifiedById: e.verifiedById,
      verifiedByName: e.verifiedById !== null ? (names.get(e.verifiedById) ?? null) : null,
      verifiedAt: e.verifiedAt,
      verificationNote: e.verificationNote,
    };
  }
}

