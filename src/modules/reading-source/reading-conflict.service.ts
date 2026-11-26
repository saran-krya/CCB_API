import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AUDIT_MODULE, READING_SOURCE_AUDIT_ACTION } from '../../audit/audit.constants';
import { User } from '../user/entities/user.entity';
import { MeterService } from '../meter/meter.service';
import { ReadingConflict } from '../reading-ingestion/entities/reading-conflict.entity';
import { ConflictStatus } from '../reading-ingestion/reading-source.constants';
import { ListQueryDto, ResolveConflictDto } from './dto/reading-source.dto';
import { applySearch } from '../../common/utils/search-text.util';

/**
 * Review of the values quarantined by decision D8 (same meter and day, DIFFERENT value than the stored reading). A reviewer either keeps the stored reading
 * or has it corrected to the incoming value — through the existing, audited correction path (`MeterService.correctReading`: the value as received is kept and the
 * corrected reading goes back to PENDING for approval). Nothing here ever writes a reading value directly, and the stored reading is never overwritten silently.
 */
@Injectable()
export class ReadingConflictService {
  constructor(
    @InjectRepository(ReadingConflict) private readonly conflicts: Repository<ReadingConflict>,
    private readonly meters: MeterService,
    private readonly audit: AuditService,
  ) {}

  async list(query: ListQueryDto) {
    const qb = this.conflicts
      .createQueryBuilder('c')
      .leftJoinAndSelect('c.source', 's')
      .leftJoinAndSelect('c.existingReading', 'er')
      .leftJoinAndSelect('er.property', 'p')
      .leftJoinAndSelect('er.propertyUnit', 'u')
      .leftJoinAndSelect('c.resolvedBy', 'rb');
    if (query.status) qb.andWhere('c.status = :status', { status: query.status });
    else qb.andWhere('c.status = :open', { open: ConflictStatus.OPEN });
    if (query.sourceId) qb.andWhere('s.id = :sourceId', { sourceId: query.sourceId });
    applySearch(qb, ['c.meter_code'], query.search);
    const [rows, total] = await qb.orderBy('c.createdAt', 'DESC').skip((query.page - 1) * query.limit).take(query.limit).getManyAndCount();
    return {
      items: rows.map((c) => ({
        id: c.id,
        meterCode: c.meterCode,
        readingDate: c.readingDate,
        existingReadingId: c.existingReading?.id ?? null,
        existingValue: c.existingValue,
        existingApprovalStatus: c.existingReading?.approvalStatus ?? null,
        incomingValue: c.incomingValue,
        incomingUnit: c.incomingUnit,
        incomingRowRef: c.incomingRowRef,
        difference: c.existingValue === null ? null : (Number(c.incomingValue) - Number(c.existingValue)).toFixed(4),
        source: c.source ? { id: c.source.id, code: c.source.code, name: c.source.name } : null,
        sourceFileId: c.sourceFileId,
        rawPayloadId: c.rawPayload?.id ?? null,
        property: c.existingReading?.property?.name ?? null,
        unit: c.existingReading?.propertyUnit?.unitNumber ?? null,
        status: c.status,
        resolvedAt: c.resolvedAt,
        resolvedBy: c.resolvedBy ? `${c.resolvedBy.firstName ?? ''} ${c.resolvedBy.lastName ?? ''}`.trim() || c.resolvedBy.email : null,
        resolutionNote: c.resolutionNote,
        createdAt: c.createdAt,
      })),
      total,
      page: query.page,
      limit: query.limit,
    };
  }

  async count(): Promise<{ open: number }> {
    return { open: await this.conflicts.count({ where: { status: ConflictStatus.OPEN } }) };
  }

  async resolve(id: number, dto: ResolveConflictDto, userId?: number) {
    const conflict = await this.conflicts.findOne({ where: { id }, relations: { existingReading: true, subMeter: true } });
    if (!conflict) throw new NotFoundException('Conflict not found.');
    if (conflict.status !== ConflictStatus.OPEN) throw new ConflictException(`This conflict was already resolved (${conflict.status}).`);
    const note = dto.note.trim();

    const useIncoming = dto.decision === 'use_incoming';
    const existing = conflict.existingReading;
    if (useIncoming && !existing) throw new BadRequestException('The stored reading this value conflicts with is no longer available, so it cannot be corrected.');
    const status = useIncoming ? ConflictStatus.USED_INCOMING : ConflictStatus.KEPT_EXISTING;

    // Claim the conflict first, atomically: two reviewers deciding at once cannot both apply their decision.
    const claimed = await this.conflicts.update({ id, status: ConflictStatus.OPEN }, { status, resolvedBy: userId ? ({ id: userId } as User) : null, resolvedAt: new Date(), resolutionNote: note });
    if (!claimed.affected) throw new ConflictException('This conflict was just resolved by someone else.');
    if (useIncoming && existing) {
      try {
        // the correction keeps the value as received, goes back to PENDING and is audited by the existing path
        await this.meters.correctReading(existing.id, { value: Number(conflict.incomingValue), reason: `Conflict #${conflict.id}: ${note}`.slice(0, 500) }, userId);
      } catch (err) {
        // the correction did not happen, so the conflict goes back to waiting for a decision
        await this.conflicts.update({ id }, { status: ConflictStatus.OPEN, resolvedBy: null, resolvedAt: null, resolutionNote: null });
        throw err;
      }
    }
    await this.audit.record({
      moduleName: AUDIT_MODULE.READING_SOURCE,
      entityId: id,
      action: READING_SOURCE_AUDIT_ACTION.CONFLICT_RESOLVE,
      oldValue: { status: ConflictStatus.OPEN, existingValue: conflict.existingValue },
      newValue: { status, incomingValue: conflict.incomingValue, meterCode: conflict.meterCode, readingDate: conflict.readingDate, note },
      performedBy: userId ?? null,
    });
    return { id, status };
  }
}
