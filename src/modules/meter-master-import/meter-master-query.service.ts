import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository, SelectQueryBuilder } from 'typeorm';
import { MeterExternalId } from '../reading-ingestion/entities/meter-external-id.entity';
import { MeterMasterImport } from './entities/meter-master-import.entity';
import { MatchCandidate, MeterMasterRecord } from './entities/meter-master-record.entity';
import { MAPPING_STATUS, RECORD_STATUS, RESOLUTION } from './meter-master.constants';
import { DEFAULT_MASTER_MAPPING } from './meter-master-mapping';
import { CcbMeter } from './meter-match';
import { MeterMatchingService } from './meter-matching.service';
import { applySearch } from '../../common/utils/search-text.util';

export interface RecordListQuery {
  page: number;
  limit: number;
  sourceId?: number;
  importId?: number;
  /** Comma-separated record statuses. */
  status?: string;
  /** Comma-separated exception types. */
  exceptionType?: string;
  resolution?: string;
  search?: string;
}

export interface MasterSummary {
  total: number;
  /** Mapped by the engine, plus identifiers found already mapped and consistent. */
  autoMapped: number;
  manuallyMapped: number;
  pendingReview: number;
  rejected: number;
  byException: Record<string, number>;
  imports: number;
  lastImportAt: Date | null;
}

const csv = (value?: string): string[] => (value ? value.split(',').map((v) => v.trim()).filter(Boolean) : []);

/** The read side of the master import: summary counts, import history, and the record lists the screens show. Reads only. */
@Injectable()
export class MeterMasterQueryService {
  constructor(
    @InjectRepository(MeterMasterImport) private readonly imports: Repository<MeterMasterImport>,
    @InjectRepository(MeterMasterRecord) private readonly records: Repository<MeterMasterRecord>,
    @InjectRepository(MeterExternalId) private readonly mappingRows: Repository<MeterExternalId>,
    private readonly matching: MeterMatchingService,
  ) {}

  async summary(sourceId?: number): Promise<MasterSummary> {
    const qb = this.records
      .createQueryBuilder('r')
      .select('r.status', 'status')
      .addSelect('r.resolution', 'resolution')
      .addSelect('r.exception_type', 'exceptionType')
      .addSelect('COUNT(*)', 'n');
    if (sourceId !== undefined) qb.where('r.source_id = :sourceId', { sourceId });
    const rows = await qb.groupBy('r.status').addGroupBy('r.resolution').addGroupBy('r.exception_type').getRawMany<{ status: string; resolution: string | null; exceptionType: string | null; n: string }>();
    const summary: MasterSummary = { total: 0, autoMapped: 0, manuallyMapped: 0, pendingReview: 0, rejected: 0, byException: {}, imports: 0, lastImportAt: null };
    for (const row of rows) {
      const n = Number(row.n);
      summary.total += n;
      if (row.status === RECORD_STATUS.MAPPED) {
        if (row.resolution === RESOLUTION.MANUAL) summary.manuallyMapped += n;
        else summary.autoMapped += n;
      } else if (row.status === RECORD_STATUS.PENDING) {
        summary.pendingReview += n;
        if (row.exceptionType) summary.byException[row.exceptionType] = (summary.byException[row.exceptionType] ?? 0) + n;
      } else if (row.status === RECORD_STATUS.REJECTED) summary.rejected += n;
    }
    const where = sourceId !== undefined ? { source: { id: sourceId } } : {};
    summary.imports = await this.imports.count({ where });
    summary.lastImportAt = (await this.imports.findOne({ where, order: { createdAt: 'DESC' }, select: { id: true, createdAt: true } }))?.createdAt ?? null;
    return summary;
  }

  /** The mapping the source was last imported with (so the form starts from it), or the empty skeleton. */
  async lastMapping(sourceId: number): Promise<{ mapping: Record<string, unknown>; fromImportId: number | null }> {
    const last = await this.imports.findOne({ where: { source: { id: sourceId } }, order: { createdAt: 'DESC' }, select: { id: true, mapping: true, createdAt: true } });
    return last?.mapping ? { mapping: last.mapping, fromImportId: last.id } : { mapping: DEFAULT_MASTER_MAPPING as unknown as Record<string, unknown>, fromImportId: null };
  }

  private importItem(i: MeterMasterImport) {
    return {
      id: i.id,
      source: { id: i.source.id, code: i.source.code, name: i.source.name },
      channel: i.channel,
      format: i.format,
      fileName: i.fileName,
      status: i.status,
      rowsTotal: i.rowsTotal,
      autoMapped: i.autoMapped,
      alreadyMapped: i.alreadyMapped,
      pendingReview: i.pendingReview,
      rejected: i.rejected,
      duplicateRows: i.duplicateRows,
      errorMessage: i.errorMessage,
      importedBy: i.importedBy,
      startedAt: i.startedAt,
      finishedAt: i.finishedAt,
      hasRaw: !!i.rawRef,
    };
  }

  async listImports(query: { page: number; limit: number; sourceId?: number }) {
    const qb = this.imports.createQueryBuilder('i').innerJoinAndSelect('i.source', 's').orderBy('i.createdAt', 'DESC').addOrderBy('i.id', 'DESC');
    if (query.sourceId !== undefined) qb.where('s.id = :sourceId', { sourceId: query.sourceId });
    const [rows, total] = await qb.skip((query.page - 1) * query.limit).take(query.limit).getManyAndCount();
    return { items: rows.map((r) => this.importItem(r)), total, page: query.page, limit: query.limit };
  }

  async getImport(id: number) {
    const row = await this.imports.findOne({ where: { id }, relations: { source: true } });
    if (!row) throw new NotFoundException('Import not found.');
    return { ...this.importItem(row), mapping: row.mapping, contentHash: row.contentHash };
  }

  /** The stored original payload of an import (for the audited download). */
  async rawOf(id: number): Promise<{ ref: string; fileName: string | null; format: string; sourceId: number; contentHash: string }> {
    const row = await this.imports.findOne({ where: { id }, relations: { source: true } });
    if (!row?.rawRef) throw new NotFoundException('This import has no stored payload.');
    return { ref: row.rawRef, fileName: row.fileName, format: row.format, sourceId: row.source.id, contentHash: row.contentHash };
  }

  private filtered(query: RecordListQuery): SelectQueryBuilder<MeterMasterRecord> {
    const qb = this.records.createQueryBuilder('r').innerJoinAndSelect('r.source', 's').leftJoinAndSelect('r.matchedSubMeter', 'm').leftJoinAndSelect('r.lastImport', 'li');
    if (query.sourceId !== undefined) qb.andWhere('s.id = :sourceId', { sourceId: query.sourceId });
    if (query.importId !== undefined) qb.andWhere('li.id = :importId', { importId: query.importId });
    const statuses = csv(query.status);
    if (statuses.length > 0) qb.andWhere('r.status IN (:...statuses)', { statuses });
    const exceptions = csv(query.exceptionType);
    if (exceptions.length > 0) qb.andWhere('r.exception_type IN (:...exceptions)', { exceptions });
    if (query.resolution) qb.andWhere('r.resolution = :resolution', { resolution: query.resolution });
    applySearch(qb, ['r.external_meter_id', 'r.serial_number', 'r.property_ref', 'r.unit_ref', 'm.sub_meter_code'], query.search);
    return qb;
  }

  /** The records, each with the CCB meter it is mapped to (and where that meter is installed) and its mapping's validity. */
  private async decorate(rows: MeterMasterRecord[], withRaw: boolean) {
    const bySource = new Map<number, MeterMasterRecord[]>();
    for (const r of rows) bySource.set(r.source.id, [...(bySource.get(r.source.id) ?? []), r]);
    const meters = new Map<string, CcbMeter>();
    const mappings = new Map<string, MeterExternalId>();
    for (const [sourceId, group] of bySource) {
      const loaded = await this.matching.metersById(sourceId, [...new Set(group.map((r) => r.matchedSubMeter?.id).filter((v): v is number => v !== undefined))]);
      for (const [id, meter] of loaded) meters.set(`${sourceId}:${id}`, meter);
      const ids = [...new Set(group.map((r) => r.externalMeterId).filter((v): v is string => !!v))];
      if (ids.length > 0) {
        const found = await this.mappingRows.find({ where: { source: { id: sourceId }, externalId: In(ids), status: MAPPING_STATUS.VERIFIED }, order: { validFrom: 'DESC' } });
        for (const row of found) {
          const key = `${sourceId}:${row.externalId}`;
          const current = mappings.get(key);
          if (!current || (row.validTo === null && current.validTo !== null)) mappings.set(key, row);
        }
      }
    }
    return rows.map((r) => {
      const meter = r.matchedSubMeter ? meters.get(`${r.source.id}:${r.matchedSubMeter.id}`) : undefined;
      const mapping = r.externalMeterId ? mappings.get(`${r.source.id}:${r.externalMeterId}`) : undefined;
      return {
        id: r.id,
        source: { id: r.source.id, code: r.source.code, name: r.source.name },
        importId: r.lastImport?.id ?? null,
        rowRef: r.rowRef,
        externalMeterId: r.externalMeterId,
        serialNumber: r.serialNumber,
        manufacturer: r.manufacturer,
        model: r.model,
        propertyRef: r.propertyRef,
        unitRef: r.unitRef,
        installedAt: r.installedAt,
        additionalIdentifier: r.additionalIdentifier,
        status: r.status,
        exceptionType: r.exceptionType,
        exceptionDetail: r.exceptionDetail,
        // candidates stored before the generic business code was removed carry the sub meter's code as `businessCode`
        candidates: ((r.candidates ?? []) as Array<MatchCandidate & { businessCode?: string | null }>).map(({ businessCode, ...candidate }) => ({ ...candidate, subMeterCode: candidate.subMeterCode ?? businessCode ?? null })) as MatchCandidate[],
        evidence: r.evidence,
        resolution: r.resolution,
        resolvedBy: r.resolvedBy,
        resolvedAt: r.resolvedAt,
        resolutionNote: r.resolutionNote,
        updatedAt: r.updatedAt,
        meter: r.matchedSubMeter
          ? { id: r.matchedSubMeter.id, subMeterCode: r.matchedSubMeter.subMeterCode ?? null, serialNumber: r.matchedSubMeter.serialNumber ?? null, unit: meter?.assignment?.unitNumber ?? null, property: meter?.assignment?.propertyName ?? null }
          : null,
        mapping: mapping ? { id: mapping.id, status: mapping.status, method: mapping.method, validFrom: mapping.validFrom, validTo: mapping.validTo, verifiedAt: mapping.verifiedAt } : null,
        ...(withRaw ? { raw: r.raw } : {}),
      };
    });
  }

  async listRecords(query: RecordListQuery) {
    const qb = this.filtered(query).orderBy('r.updatedAt', 'DESC').addOrderBy('r.id', 'DESC');
    const [rows, total] = await qb.skip((query.page - 1) * query.limit).take(query.limit).getManyAndCount();
    return { items: await this.decorate(rows, false), total, page: query.page, limit: query.limit };
  }

  async getRecord(id: number) {
    const row = await this.records.findOne({ where: { id }, relations: { source: true, matchedSubMeter: true, lastImport: true } });
    if (!row) throw new NotFoundException('Record not found.');
    return (await this.decorate([row], true))[0];
  }
}
