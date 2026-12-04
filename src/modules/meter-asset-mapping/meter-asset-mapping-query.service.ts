import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AUDIT_MODULE } from '../../audit/audit.constants';
import { SORT_ORDER } from '../../common/constants/sort.constants';
import { paginate } from '../../common/utils/pagination.util';
import { applySearch } from '../../common/utils/search-text.util';
import { applySort, resolveSortDirection } from '../../common/utils/sort.util';
import { IntegrationSource } from '../integration/entities/integration-source.entity';
import { MasterMeter } from '../meter/entities/master-meter.entity';
import { SubMeter } from '../meter/entities/sub-meter.entity';
import { Property } from '../property/entities/property.entity';
import { Unit } from '../unit/entities/unit.entity';
import { User } from '../user/entities/user.entity';
import { CandidateQueryDto, ImportListQueryDto, MappingRecordQueryDto } from './dto/meter-asset-mapping.dto';
import { MappingImportSummary, MeterMappingImport } from './entities/meter-mapping-import.entity';
import { MeterMappingRecord } from './entities/meter-mapping-record.entity';
import { MAPPING_AUDIT_ACTION, MAPPING_METHOD, MAPPING_OUTCOME, MAPPING_STATUS, MappingMethod, MappingOutcome, MappingStatus } from './meter-asset-mapping.constants';
import { Finding } from './meter-asset-mapping.rules';

const SEARCH_COLUMNS = ['r.masterMeterReference', 'r.propertyReference', 'r.subMeterReference', 'r.unitReference', 'r.mappingReference', 'sm.subMeterCode', 'sm.serialNumber', 'mm.masterMeterCode', 'mm.serialNumber', 'u.unitNumber', 'u.unitCode', 'p.name', 'p.propertyCode'] as const;
const SORTABLE = {
  lastSeenAt: 'r.lastSeenAt',
  outcome: 'r.outcome',
  status: 'r.status',
  verifiedAt: 'r.verifiedAt',
  rowRef: 'r.rowRef',
} as const;

/** The most records a candidate search returns. */
export const CANDIDATE_LIMIT = 20;

/** The audit verbs written about ONE mapping record (everything under the module except IMPORT, whose entity is the import). */
export const RECORD_AUDIT_ACTIONS: string[] = [MAPPING_AUDIT_ACTION.AUTO_MAP, MAPPING_AUDIT_ACTION.CONFIRM, MAPPING_AUDIT_ACTION.RESOLVE, MAPPING_AUDIT_ACTION.APPROVE, MAPPING_AUDIT_ACTION.REJECT, MAPPING_AUDIT_ACTION.RETRY];

export interface MappingCandidate {
  id: number;
  label: string;
  detail: string;
}

export interface MappingSummary {
  total: number;
  /** Made by the workflow from a provider's file or posted records. */
  automaticallyMatched: number;
  /** Made after a person resolved or approved them. */
  manuallyMapped: number;
  /** Every open record: the exception queue plus the valid mappings waiting for approval. */
  pendingReview: number;
  openByOutcome: Record<MappingOutcome, number>;
  /** invalid + duplicate: records that contradict what CCB holds or each other. */
  invalidOrConflicting: number;
  rejected: number;
}

export interface MappingRecordView {
  id: number;
  rowRef: string | null;
  outcome: MappingOutcome;
  status: MappingStatus;
  method: MappingMethod | null;
  mappingReference: string | null;
  masterMeter: { reference: string | null; id: number | null; code: string | null };
  property: { reference: string | null; id: number | null; name: string | null };
  subMeter: { reference: string | null; id: number | null; code: string | null };
  unit: { reference: string | null; id: number | null; unitNumber: string | null };
  findings: Finding[];
  verified: { masterProperty: boolean; subUnit: boolean; subMaster: boolean } | null;
  verifiedAt: string | null;
  meterSource: { id: number; name: string };
  masterDataSource: { id: number; name: string };
  importId: number;
  assignmentId: number | null;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionReason: string | null;
  lastSeenAt: string;
  /** The references a person chose by hand, by CCB id. */
  overrides: MeterMappingRecord['overrides'];
}

export interface MappingHistoryEntry {
  id: number;
  action: string;
  at: string;
  performedBy: string | null;
  oldValue: unknown;
  newValue: unknown;
}

const iso = (value: Date | null | undefined): string | null => (value ? value.toISOString() : null);
const parse = (text: string | null | undefined): unknown => {
  if (text === null || text === undefined) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};
const fullName = (user: Pick<User, 'firstName' | 'lastName'> | null | undefined): string | null => (user ? `${user.firstName} ${user.lastName}`.trim() : null);
const meterCode = (m?: { masterMeterCode?: string | null; subMeterCode?: string | null; serialNumber?: string | null; id: number } | null): string | null => (m ? (m.masterMeterCode ?? m.subMeterCode ?? m.serialNumber ?? `#${m.id}`) : null);

/** Reads for the screens: the overview counts, the mapping records and exceptions, one record with its history, the imports, and the providers an import can name. */
@Injectable()
export class MeterAssetMappingQueryService {
  constructor(
    @InjectRepository(MeterMappingRecord) private readonly records: Repository<MeterMappingRecord>,
    @InjectRepository(MeterMappingImport) private readonly imports: Repository<MeterMappingImport>,
    @InjectRepository(IntegrationSource) private readonly sources: Repository<IntegrationSource>,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(Property) private readonly properties: Repository<Property>,
    @InjectRepository(Unit) private readonly units: Repository<Unit>,
    @InjectRepository(MasterMeter) private readonly masterMeters: Repository<MasterMeter>,
    @InjectRepository(SubMeter) private readonly subMeters: Repository<SubMeter>,
    private readonly audit: AuditService,
  ) {}

  async summary(meterSourceId?: number): Promise<MappingSummary> {
    const qb = this.records.createQueryBuilder('r').select('r.status', 'status').addSelect('r.outcome', 'outcome').addSelect('r.method', 'method').addSelect('COUNT(*)', 'count').groupBy('r.status').addGroupBy('r.outcome').addGroupBy('r.method');
    if (meterSourceId) qb.where('r.meterSourceId = :meterSourceId', { meterSourceId });
    const rows = await qb.getRawMany<{ status: MappingStatus; outcome: MappingOutcome; method: MappingMethod | null; count: string }>();
    const summary: MappingSummary = {
      total: 0,
      automaticallyMatched: 0,
      manuallyMapped: 0,
      pendingReview: 0,
      openByOutcome: { matched: 0, unmatched: 0, ambiguous: 0, invalid: 0, duplicate: 0, already_mapped: 0, review_required: 0 },
      invalidOrConflicting: 0,
      rejected: 0,
    };
    for (const row of rows) {
      const n = Number(row.count);
      summary.total += n;
      if (row.status === MAPPING_STATUS.MAPPED) {
        if (row.method === MAPPING_METHOD.MANUAL_RESOLUTION) summary.manuallyMapped += n;
        else summary.automaticallyMatched += n;
      } else if (row.status === MAPPING_STATUS.PENDING_REVIEW) {
        summary.pendingReview += n;
        summary.openByOutcome[row.outcome] += n;
        if (row.outcome === MAPPING_OUTCOME.INVALID || row.outcome === MAPPING_OUTCOME.DUPLICATE) summary.invalidOrConflicting += n;
      } else if (row.status === MAPPING_STATUS.REJECTED) {
        summary.rejected += n;
      }
    }
    return summary;
  }

  private baseQuery() {
    return this.records
      .createQueryBuilder('r')
      .leftJoinAndSelect('r.masterMeter', 'mm')
      .leftJoinAndSelect('r.subMeter', 'sm')
      .leftJoinAndSelect('r.property', 'p')
      .leftJoinAndSelect('r.unit', 'u')
      .leftJoinAndSelect('r.meterSource', 'ms')
      .leftJoinAndSelect('r.masterDataSource', 'ds')
      .leftJoinAndSelect('r.decidedBy', 'db');
  }

  private toView(r: MeterMappingRecord): MappingRecordView {
    return {
      id: r.id,
      rowRef: r.rowRef,
      outcome: r.outcome,
      status: r.status,
      method: r.method,
      mappingReference: r.mappingReference,
      masterMeter: { reference: r.masterMeterReference, id: r.masterMeterId, code: meterCode(r.masterMeter) },
      property: { reference: r.propertyReference, id: r.propertyId, name: r.property?.name ?? null },
      subMeter: { reference: r.subMeterReference, id: r.subMeterId, code: meterCode(r.subMeter) },
      unit: { reference: r.unitReference, id: r.unitId, unitNumber: r.unit?.unitNumber ?? null },
      findings: r.findings ?? [],
      verified: r.verified,
      verifiedAt: iso(r.verifiedAt),
      meterSource: { id: r.meterSourceId, name: r.meterSource?.name ?? '' },
      masterDataSource: { id: r.masterDataSourceId, name: r.masterDataSource?.name ?? '' },
      importId: r.importId,
      assignmentId: r.assignmentId,
      decidedBy: fullName(r.decidedBy),
      decidedAt: iso(r.decidedAt),
      decisionReason: r.decisionReason,
      lastSeenAt: r.lastSeenAt.toISOString(),
      overrides: r.overrides,
    };
  }

  async listRecords(query: MappingRecordQueryDto) {
    const qb = this.baseQuery();
    if (query.outcome) qb.andWhere('r.outcome = :outcome', { outcome: query.outcome });
    if (query.status) qb.andWhere('r.status = :status', { status: query.status });
    if (query.meterSourceId) qb.andWhere('r.meterSourceId = :meterSourceId', { meterSourceId: query.meterSourceId });
    if (query.masterDataSourceId) qb.andWhere('r.masterDataSourceId = :masterDataSourceId', { masterDataSourceId: query.masterDataSourceId });
    if (query.importId) qb.andWhere('r.importId = :importId', { importId: query.importId });
    // a row is "about" a relationship when it names both of its ends (the same rule the engine uses to decide what a row defines)
    if (query.relationship === 'master_property') qb.andWhere('r.masterMeterReference IS NOT NULL AND r.propertyReference IS NOT NULL');
    if (query.relationship === 'sub_unit') qb.andWhere('r.subMeterReference IS NOT NULL AND r.unitReference IS NOT NULL');
    if (query.relationship === 'sub_master') qb.andWhere('r.subMeterReference IS NOT NULL AND r.masterMeterReference IS NOT NULL');
    applySearch(qb, SEARCH_COLUMNS, query.search);
    applySort(qb, SORTABLE, query, { key: 'lastSeenAt' });
    qb.addOrderBy('r.id', resolveSortDirection(query.sortOrder, SORT_ORDER.DESC));
    const page = await paginate(qb, query);
    return { ...page, items: page.items.map((r) => this.toView(r)) };
  }

  async getRecord(id: number): Promise<MappingRecordView & { history: MappingHistoryEntry[] }> {
    const record = await this.baseQuery().where('r.id = :id', { id }).getOne();
    if (!record) throw new NotFoundException('Mapping record not found.');
    // under this audit module `entityId` is the RECORD for the record's own verbs and the IMPORT for IMPORT: a record's history is only the former, or an import that happens to have the same number would appear in it
    const entries = await this.audit.findByModuleAndEntity(AUDIT_MODULE.METER_ASSET_MAPPING, id, RECORD_AUDIT_ACTIONS, 100);
    const ids = [...new Set(entries.map((e) => e.performedBy).filter((v): v is number => typeof v === 'number'))];
    const people = new Map((ids.length > 0 ? await this.users.find({ where: { id: In(ids) } }) : []).map((u) => [u.id, fullName(u)]));
    return {
      ...this.toView(record),
      history: entries.map((e) => ({
        id: e.id,
        action: e.action,
        at: e.createdAt.toISOString(),
        performedBy: e.performedBy === null || e.performedBy === undefined ? null : (people.get(e.performedBy) ?? `user #${e.performedBy}`),
        oldValue: parse(e.oldValue),
        newValue: parse(e.newValue),
      })),
    };
  }

  // ── imports ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  private importView(i: MeterMappingImport) {
    return {
      id: i.id,
      meterSource: { id: i.meterSource?.id, name: i.meterSource?.name ?? '' },
      masterDataSource: { id: i.masterDataSource?.id, name: i.masterDataSource?.name ?? '' },
      channel: i.channel,
      fileName: i.fileName,
      applyMode: i.applyMode,
      repeatOfImportId: i.repeatOfImportId,
      summary: i.summary as MappingImportSummary | null,
      performedBy: fullName(i.performedBy),
      createdAt: i.createdAt.toISOString(),
      completedAt: iso(i.completedAt),
    };
  }

  async listImports(query: ImportListQueryDto) {
    const qb = this.imports.createQueryBuilder('i').leftJoinAndSelect('i.meterSource', 'ms').leftJoinAndSelect('i.masterDataSource', 'ds').leftJoinAndSelect('i.performedBy', 'pb');
    if (query.meterSourceId) qb.andWhere('ms.id = :meterSourceId', { meterSourceId: query.meterSourceId });
    applySearch(qb, ['i.fileName', 'ms.name', 'ds.name'], query.search);
    applySort(qb, { createdAt: 'i.createdAt' }, query, { key: 'createdAt' });
    qb.addOrderBy('i.id', resolveSortDirection(query.sortOrder, SORT_ORDER.DESC));
    const page = await paginate(qb, query);
    return { ...page, items: page.items.map((i) => this.importView(i)) };
  }

  async getImport(id: number) {
    const run = await this.imports.createQueryBuilder('i').leftJoinAndSelect('i.meterSource', 'ms').leftJoinAndSelect('i.masterDataSource', 'ds').leftJoinAndSelect('i.performedBy', 'pb').where('i.id = :id', { id }).getOne();
    if (!run) throw new NotFoundException('Import not found.');
    return this.importView(run);
  }

  /** The field mapping (and providers) the meter provider was last imported with — where the next import's mapping step starts. */
  async lastFieldMapping(meterSourceId: number) {
    const run = await this.imports.findOne({ where: { meterSource: { id: meterSourceId } }, order: { id: 'DESC' }, relations: ['masterDataSource'] });
    return run ? { fieldMapping: run.fieldMapping ?? {}, masterDataSourceId: run.masterDataSource?.id ?? null } : { fieldMapping: {}, masterDataSourceId: null };
  }

  /**
   * Existing CCB records a person can choose for a reference they are resolving: at most CANDIDATE_LIMIT, by name / code / serial number / unit number. Served here — from this feature's own permission —
   * so that resolving a mapping never needs the right to browse properties, units or meters on their own screens.
   */
  async candidates(query: CandidateQueryDto): Promise<MappingCandidate[]> {
    const { reference, search, propertyId } = query;
    if (reference === 'property') {
      const qb = this.properties.createQueryBuilder('p').orderBy('p.name', 'ASC').take(CANDIDATE_LIMIT);
      applySearch(qb, ['p.name', 'p.propertyCode'], search);
      return (await qb.getMany()).map((p) => ({ id: p.id, label: p.name, detail: p.propertyCode }));
    }
    if (reference === 'unit') {
      const qb = this.units.createQueryBuilder('u').innerJoinAndSelect('u.property', 'p').orderBy('p.name', 'ASC').addOrderBy('u.unitNumber', 'ASC').take(CANDIDATE_LIMIT);
      if (propertyId) qb.andWhere('p.id = :propertyId', { propertyId });
      applySearch(qb, ['u.unitNumber', 'u.unitCode', 'p.name'], search);
      return (await qb.getMany()).map((u) => ({ id: u.id, label: `Unit ${u.unitNumber}`, detail: u.unitCode ? `${u.unitCode} · ${u.property.name}` : u.property.name }));
    }
    if (reference === 'masterMeter') {
      const qb = this.masterMeters.createQueryBuilder('m').leftJoinAndSelect('m.property', 'p').orderBy('m.id', 'ASC').take(CANDIDATE_LIMIT);
      if (propertyId) qb.andWhere('p.id = :propertyId', { propertyId });
      applySearch(qb, ['m.masterMeterCode', 'm.serialNumber', 'p.name'], search);
      return (await qb.getMany()).map((m) => ({ id: m.id, label: meterCode(m) ?? `#${m.id}`, detail: `${m.serialNumber ? `serial ${m.serialNumber} · ` : ''}${m.property?.name ?? 'not placed at a property'}` }));
    }
    const qb = this.subMeters.createQueryBuilder('s').leftJoinAndSelect('s.property', 'p').leftJoinAndSelect('s.unit', 'u').orderBy('s.id', 'ASC').take(CANDIDATE_LIMIT);
    if (propertyId) qb.andWhere('p.id = :propertyId', { propertyId });
    applySearch(qb, ['s.subMeterCode', 's.serialNumber', 'u.unitNumber', 'p.name'], search);
    return (await qb.getMany()).map((s) => ({
      id: s.id,
      label: meterCode(s) ?? `#${s.id}`,
      detail: `${s.serialNumber ? `serial ${s.serialNumber} · ` : ''}${s.property?.name ?? 'not placed at a property'} · ${s.unit ? `unit ${s.unit.unitNumber}` : 'not installed'}`,
    }));
  }

  /** The providers an import can name: meters on one side (master / sub meters), master data on the other (properties / units). */
  async providers() {
    const all = await this.sources.find({ order: { name: 'ASC' }, select: { id: true, name: true, enabled: true, supportedEntities: true } });
    const view = (s: IntegrationSource) => ({ id: s.id, name: s.name, enabled: s.enabled });
    const supports = (s: IntegrationSource, ...entities: string[]) => (s.supportedEntities ?? []).some((e) => entities.includes(e));
    return {
      meterProviders: all.filter((s) => supports(s, 'master_meters', 'sub_meters')).map(view),
      masterDataProviders: all.filter((s) => supports(s, 'properties', 'units')).map(view),
    };
  }
}
