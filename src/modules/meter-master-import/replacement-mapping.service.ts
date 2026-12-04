import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { AUDIT_MODULE, READING_SOURCE_AUDIT_ACTION } from '../../audit/audit.constants';
import { AuditService } from '../../audit/audit.service';
import { paginate } from '../../common/utils/pagination.util';
import { MeterReplacementMapping, ReplacementMappingStatus } from '../reading-ingestion/entities/meter-replacement-mapping.entity';
import { ReadingReevaluationService } from '../reading-source/reading-reevaluation.service';
import { RecoverySummary, summarise } from '../reading-source/reading-recovery.service';
import { User } from '../user/entities/user.entity';
import { MapReplacementDto, NotRequiredReplacementDto, ReplacementMappingQueryDto } from './dto/replacement-mapping.dto';
import { MeterMappingService } from './meter-mapping.service';
import { MAPPING_METHOD } from './meter-master.constants';
import { applySearch } from '../../common/utils/search-text.util';

export interface ReplacementMappingView {
  id: number;
  sourceId: number;
  sourceName: string;
  oldSubMeterId: number;
  oldMeterCode: string | null;
  newSubMeterId: number;
  newMeterCode: string | null;
  oldExternalId: string;
  newExternalId: string | null;
  replacementDate: string;
  status: ReplacementMappingStatus;
  note: string | null;
  createdAt: Date;
  resolvedAt: Date | null;
  resolvedByName: string | null;
  /** Readings that were re-evaluated when the new device was mapped (only on the map response). */
  recovery?: RecoverySummary;
}

/** The most unlinked readings one new-device mapping re-evaluates at once. */
const MAX_RECOVERED = 2000;

/**
 * What a meter replacement left to do at a reading source: the NEW device's identifier. When a replacement is recorded (MeterAssignmentService.replace) the old identifier is closed and a
 * pending task per source is created; THIS is where somebody maps the new device's identifier (valid from the replacement date, through the same mapping rules every identifier follows —
 * an identifier another meter holds is refused, a meter takes one identifier per source), or says none is needed.
 *
 * Mapping the new device also RECOVERS what arrived before it was mapped: the readings stored under that identifier without a meter are re-evaluated against the mapping and the
 * assignment history as they are now (ReadingReevaluationService) — linked, flagged or set aside as duplicates, never overwritten, never guessed. Ambiguous identifiers are never resolved
 * automatically: the mapping rules refuse them and a person decides.
 */
@Injectable()
export class ReplacementMappingService {
  constructor(
    @InjectRepository(MeterReplacementMapping) private readonly rows: Repository<MeterReplacementMapping>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly mappings: MeterMappingService,
    private readonly reevaluation: ReadingReevaluationService,
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
  ) {}

  async list(query: ReplacementMappingQueryDto) {
    const qb = this.rows
      .createQueryBuilder('r')
      .innerJoinAndSelect('r.source', 's')
      .innerJoinAndSelect('r.oldSubMeter', 'om')
      .innerJoinAndSelect('r.newSubMeter', 'nm');
    if (query.status) qb.andWhere('r.status = :status', { status: query.status });
    if (query.sourceId) qb.andWhere('s.id = :sourceId', { sourceId: query.sourceId });
    if (query.subMeterId) qb.andWhere('(om.id = :subMeterId OR nm.id = :subMeterId)', { subMeterId: query.subMeterId });
    applySearch(qb, ['om.subMeterCode', 'nm.subMeterCode', 'r.oldExternalId', 'r.newExternalId'], query.search);
    qb.orderBy('r.replacementDate', 'DESC').addOrderBy('r.id', 'DESC');
    const result = await paginate(qb, query);
    const names = await this.userNames(result.items.map((r) => r.resolvedById));
    return { ...result, items: result.items.map((r) => this.toView(r, names)) };
  }

  /** How many replacements still wait for a new device identifier (the badge on the screens that show it). */
  pendingCount(sourceId?: number): Promise<number> {
    return this.rows.count({ where: { status: ReplacementMappingStatus.PENDING, ...(sourceId ? { source: { id: sourceId } } : {}) } });
  }

  async map(id: number, dto: MapReplacementDto, actorId?: number): Promise<ReplacementMappingView> {
    const row = await this.load(id);
    if (row.status !== ReplacementMappingStatus.PENDING) throw new ConflictException(`This replacement is already ${row.status.replace('_', ' ')}.`);
    const externalId = dto.externalId.trim();
    if (!externalId || externalId.length > 100) throw new BadRequestException('The identifier must be 1 to 100 characters.');

    const result = await this.mappings.map({
      sourceId: row.source.id,
      subMeterId: row.newSubMeter.id,
      externalId,
      validFrom: String(row.replacementDate).slice(0, 10),
      method: MAPPING_METHOD.REPLACEMENT,
      importId: null,
      recordId: null,
      userId: actorId ?? null,
      note: (dto.note?.trim() || `Replaces sub meter ${row.oldSubMeter.subMeterCode ?? row.oldSubMeter.id} on ${String(row.replacementDate).slice(0, 10)}`).slice(0, 255),
    });

    const claimed = await this.rows.update({ id, status: ReplacementMappingStatus.PENDING }, { status: ReplacementMappingStatus.MAPPED, newExternalId: externalId, newMappingId: result.mapping.id, resolvedById: actorId ?? null, resolvedAt: new Date() });
    if (!claimed.affected) throw new ConflictException('Somebody else resolved this replacement first — reload it.');
    await this.audit.record({
      moduleName: AUDIT_MODULE.READING_SOURCE,
      entityId: row.source.id,
      action: READING_SOURCE_AUDIT_ACTION.REPLACEMENT_MAP,
      newValue: { replacementMappingId: id, externalId, subMeterId: row.newSubMeter.id, replacesSubMeterId: row.oldSubMeter.id, validFrom: row.replacementDate, mappingId: result.mapping.id, created: result.created },
      performedBy: actorId,
    });

    // recover what arrived before the new device was mapped
    const recovery = await this.recoverReadings(row.source.id, externalId, `new device ${externalId} mapped to ${row.newSubMeter.subMeterCode ?? row.newSubMeter.id} (replacement #${id})`, actorId);
    return { ...(await this.view(id)), recovery };
  }

  /** The source needs no identifier for the new meter (it identifies meters by their CCB code or serial number, or the new device keeps the old identifier). */
  async markNotRequired(id: number, dto: NotRequiredReplacementDto, actorId?: number): Promise<ReplacementMappingView> {
    const row = await this.load(id);
    if (row.status !== ReplacementMappingStatus.PENDING) throw new ConflictException(`This replacement is already ${row.status.replace('_', ' ')}.`);
    const claimed = await this.rows.update({ id, status: ReplacementMappingStatus.PENDING }, { status: ReplacementMappingStatus.NOT_REQUIRED, note: dto.reason.trim().slice(0, 255), resolvedById: actorId ?? null, resolvedAt: new Date() });
    if (!claimed.affected) throw new ConflictException('Somebody else resolved this replacement first — reload it.');
    await this.audit.record({
      moduleName: AUDIT_MODULE.READING_SOURCE,
      entityId: row.source.id,
      action: READING_SOURCE_AUDIT_ACTION.REPLACEMENT_NOT_REQUIRED,
      newValue: { replacementMappingId: id, subMeterId: row.newSubMeter.id, reason: dto.reason.trim() },
      performedBy: actorId,
    });
    return this.view(id);
  }

  /** Re-evaluates the readings of one source that are stored under `externalId` without a meter. Safe to repeat: a second run finds nothing to change. */
  async recoverReadings(sourceId: number, externalId: string, reason: string, actorId?: number): Promise<RecoverySummary> {
    const ids: Array<{ id: number }> = await this.dataSource.query(
      "SELECT id FROM meter_readings WHERE source_id = ? AND meter_id = ? AND sub_meter_id IS NULL AND approval_status = 'pending' AND deleted_at IS NULL ORDER BY id LIMIT ?",
      [sourceId, externalId, MAX_RECOVERED],
    );
    if (ids.length === 0) return summarise([]);
    return summarise(await this.reevaluation.reevaluate(ids.map((r) => Number(r.id)), { reason, actorId, relink: true }));
  }

  // ───────────────────────────────────────── internals ─────────────────────────────────────────

  private async load(id: number): Promise<MeterReplacementMapping> {
    const row = await this.rows.findOne({ where: { id }, relations: { source: true, oldSubMeter: true, newSubMeter: true } });
    if (!row) throw new NotFoundException('Replacement mapping not found');
    return row;
  }

  private async view(id: number): Promise<ReplacementMappingView> {
    const row = await this.load(id);
    return this.toView(row, await this.userNames([row.resolvedById]));
  }

  private async userNames(ids: Array<number | null>): Promise<Map<number, string>> {
    const distinct = [...new Set(ids.filter((i): i is number => typeof i === 'number'))];
    const map = new Map<number, string>();
    if (distinct.length === 0) return map;
    for (const u of await this.users.find({ where: { id: In(distinct) }, select: ['id', 'firstName', 'lastName', 'email'] })) {
      map.set(u.id, `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() || u.email);
    }
    return map;
  }

  private toView(r: MeterReplacementMapping, names: Map<number, string>): ReplacementMappingView {
    return {
      id: r.id,
      sourceId: r.source.id,
      sourceName: r.source.name,
      oldSubMeterId: r.oldSubMeter.id,
      oldMeterCode: r.oldSubMeter.subMeterCode ?? null,
      newSubMeterId: r.newSubMeter.id,
      newMeterCode: r.newSubMeter.subMeterCode ?? null,
      oldExternalId: r.oldExternalId,
      newExternalId: r.newExternalId,
      replacementDate: String(r.replacementDate).slice(0, 10),
      status: r.status,
      note: r.note,
      createdAt: r.createdAt,
      resolvedAt: r.resolvedAt,
      resolvedByName: r.resolvedById !== null ? (names.get(r.resolvedById) ?? null) : null,
    };
  }
}
