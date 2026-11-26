import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AUDIT_MODULE, READING_SOURCE_AUDIT_ACTION } from '../../audit/audit.constants';
import { AuditService } from '../../audit/audit.service';
import { SubMeter } from '../meter/entities/sub-meter.entity';
import { MeterMasterRecord } from './entities/meter-master-record.entity';
import { EVIDENCE, MAPPING_METHOD, RECORD_STATUS, RESOLUTION } from './meter-master.constants';
import { DEFAULT_MASTER_MATCHING, MasterMatchingConfig, validateMasterMapping } from './meter-master-mapping';
import { MeterMasterImportService } from './meter-master-import.service';
import { MeterMappingService } from './meter-mapping.service';
import { MeterMatchingService } from './meter-matching.service';

export interface ResolveRequest {
  action: 'map' | 'reject';
  /** map: the CCB meter the provider's identifier belongs to. */
  subMeterId?: number;
  /** map: replace the identifier's current mapping to another meter (the old row is CLOSED, never deleted). */
  supersede?: boolean;
  /** Required: why an administrator decided this by hand. It is kept on the record and in the audit trail. */
  reason: string;
}

const MAX_REMATCH = 2000;

/**
 * What an authorised administrator does with the exception queue: decide a record by hand (map it to a chosen CCB meter, or reject it), or re-run matching after
 * fixing something in CCB (a meter installed, a replacement recorded). Every decision carries a reason and is audited.
 *
 * Deciding a record maps an IDENTIFIER to a METER — it never installs, moves or replaces a meter: that stays in Unit-Meter Assignment (Engine 2), whose own
 * replacement workflow keeps the old meter's final reading and the new meter's initial reading. A mapping the engine or an earlier decision made is replaced only
 * when the administrator says so (`supersede`), and then the old mapping is closed, not overwritten.
 */
@Injectable()
export class MeterMasterResolutionService {
  private readonly logger = new Logger(MeterMasterResolutionService.name);

  constructor(
    @InjectRepository(MeterMasterRecord) private readonly records: Repository<MeterMasterRecord>,
    private readonly matching: MeterMatchingService,
    private readonly mappings: MeterMappingService,
    private readonly importer: MeterMasterImportService,
    private readonly audit: AuditService,
  ) {}

  private async load(id: number): Promise<MeterMasterRecord> {
    const record = await this.records.findOne({ where: { id }, relations: { source: true, matchedSubMeter: true, lastImport: true } });
    if (!record) throw new NotFoundException('Record not found.');
    return record;
  }

  private cleanReason(reason: string | undefined): string {
    const text = (reason ?? '').trim();
    if (text.length < 5) throw new BadRequestException('Give a reason of at least 5 characters: it is kept with the decision.');
    return text.slice(0, 500);
  }

  async resolve(recordId: number, request: ResolveRequest, userId: number | null): Promise<{ id: number; status: string }> {
    const record = await this.load(recordId);
    const reason = this.cleanReason(request.reason);
    if (record.status === RECORD_STATUS.MAPPED) throw new ConflictException('This record is already mapped.');

    if (request.action === 'reject') {
      record.status = RECORD_STATUS.REJECTED;
      record.resolution = null;
      record.evidence = null;
      record.matchedSubMeter = null;
      record.resolvedBy = userId;
      record.resolvedAt = new Date();
      record.resolutionNote = reason;
      await this.records.save(record);
      await this.audit.record({ moduleName: AUDIT_MODULE.READING_SOURCE, entityId: record.id, action: READING_SOURCE_AUDIT_ACTION.METER_MAP_REJECT, oldValue: { status: RECORD_STATUS.PENDING, exceptionType: record.exceptionType }, newValue: { sourceId: record.source.id, externalMeterId: record.externalMeterId, reason }, performedBy: userId });
      return { id: record.id, status: record.status };
    }

    if (!record.externalMeterId) throw new BadRequestException('This row has no provider meter identifier, so there is nothing to map. Reject it, or correct the file and import it again.');
    if (!request.subMeterId) throw new BadRequestException('Choose the CCB meter this identifier belongs to.');
    const meter = (await this.matching.metersById(record.source.id, [request.subMeterId])).get(request.subMeterId);
    if (!meter) throw new NotFoundException('That CCB meter does not exist.');
    if (meter.status !== 'active') throw new BadRequestException(`${meter.businessCode ?? `Meter #${meter.id}`} is ${meter.status}: an inactive meter cannot take a mapping.`);

    const result = await this.mappings.map({
      sourceId: record.source.id,
      subMeterId: meter.id,
      externalId: record.externalMeterId,
      validFrom: meter.assignment?.effectiveFrom ?? null,
      method: MAPPING_METHOD.MANUAL_RESOLUTION,
      importId: record.lastImport?.id ?? null,
      recordId: record.id,
      userId,
      note: reason,
      supersede: request.supersede ? {} : undefined,
    });

    record.status = RECORD_STATUS.MAPPED;
    record.resolution = RESOLUTION.MANUAL;
    record.evidence = EVIDENCE.MANUAL;
    record.matchedSubMeter = { id: meter.id } as SubMeter;
    record.exceptionType = null;
    record.exceptionDetail = null;
    record.candidates = null;
    record.resolvedBy = userId;
    record.resolvedAt = new Date();
    record.resolutionNote = reason;
    await this.records.save(record);
    await this.audit.record({
      moduleName: AUDIT_MODULE.READING_SOURCE,
      entityId: record.id,
      action: READING_SOURCE_AUDIT_ACTION.METER_MAP_MANUAL,
      oldValue: { status: RECORD_STATUS.PENDING, exceptionType: record.exceptionType },
      newValue: {
        sourceId: record.source.id,
        externalMeterId: record.externalMeterId,
        subMeterId: meter.id,
        meter: meter.businessCode,
        mappingId: result.mapping.id,
        created: result.created,
        replacedMappingIds: result.closed.map((c) => c.id),
        validFrom: result.mapping.validFrom,
        reason,
      },
      performedBy: userId,
    });
    return { id: record.id, status: record.status };
  }

  /** Re-runs matching for the records waiting for a decision — after something was fixed in CCB (a meter installed, a replacement recorded). Decides nothing by hand. */
  async rematch(request: { sourceId?: number; importId?: number; recordIds?: number[] }, userId: number | null): Promise<{ evaluated: number; autoMapped: number; alreadyMapped: number; stillPending: number }> {
    const qb = this.records.createQueryBuilder('r').innerJoinAndSelect('r.source', 's').leftJoinAndSelect('r.lastImport', 'li').where('r.status = :status', { status: RECORD_STATUS.PENDING });
    if (request.sourceId !== undefined) qb.andWhere('s.id = :sourceId', { sourceId: request.sourceId });
    if (request.importId !== undefined) qb.andWhere('li.id = :importId', { importId: request.importId });
    if (request.recordIds?.length) qb.andWhere('r.id IN (:...ids)', { ids: request.recordIds });
    const pending = await qb.orderBy('r.id', 'ASC').take(MAX_REMATCH).getMany();

    const totals = { evaluated: 0, autoMapped: 0, alreadyMapped: 0, stillPending: 0 };
    const bySource = new Map<number, MeterMasterRecord[]>();
    for (const r of pending) bySource.set(r.source.id, [...(bySource.get(r.source.id) ?? []), r]);

    for (const [sourceId, group] of bySource) {
      // the rules the records were last imported with
      const validated = group[0].lastImport?.mapping ? validateMasterMapping(group[0].lastImport.mapping) : null;
      const matching: MasterMatchingConfig = validated?.config?.matching ?? { ...DEFAULT_MASTER_MATCHING };
      const ctx = await this.matching.buildContext(sourceId, group, matching);
      for (const record of group) {
        const decision = this.matching.decide(record, ctx);
        const result = await this.importer.apply(
          record.source,
          record.lastImport,
          record,
          { externalMeterId: record.externalMeterId, serialNumber: record.serialNumber, propertyRef: record.propertyRef, unitRef: record.unitRef, additionalIdentifier: record.additionalIdentifier, installedAt: record.installedAt, manufacturer: record.manufacturer, model: record.model, rowRef: record.rowRef ?? '', raw: record.raw ?? {}, recordKey: record.recordKey, contentHash: record.contentHash },
          decision,
          ctx,
          userId,
        );
        totals.evaluated += 1;
        if (result === 'autoMapped') totals.autoMapped += 1;
        else if (result === 'alreadyMapped') totals.alreadyMapped += 1;
        else totals.stillPending += 1;
      }
      await this.mappings.closeEndedMappings(sourceId);
      await this.audit
        .record({ moduleName: AUDIT_MODULE.READING_SOURCE, entityId: sourceId, action: READING_SOURCE_AUDIT_ACTION.METER_MAP_REMATCH, oldValue: null, newValue: { records: group.length }, performedBy: userId })
        .catch((err: unknown) => this.logger.warn(`Could not audit the re-run for source ${sourceId}: ${err instanceof Error ? err.message : String(err)}`));
    }
    return totals;
  }
}
