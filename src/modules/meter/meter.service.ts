import { LEGACY_SFTP_SOURCE_CODE, LEGACY_SFTP_SOURCE_NAME } from '../reading-ingestion/reading-source.constants';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import * as ExcelJS from 'exceljs';
import { AttributeService } from '../attribute/attribute.service';
import { CustomerService } from '../customer/customer.service';
import { RolePermissionsService } from '../role-permissions/role-permissions.service';
import { UnitCustomerSummaryDto } from '../customer/dto/customer-response.dto';
import { AuditService } from '../../audit/audit.service';
import { paginate } from '../../common/utils/pagination.util';
import { applySearch } from '../../common/utils/search-text.util';
import { applySort, isSortField, resolveSortDirection } from '../../common/utils/sort.util';
import { BUSINESS_CODE_PREFIXES, generateBusinessCode } from '../../common/utils/business-code.util';
import { Community } from '../community/entities/community.entity';
import { Property } from '../property/entities/property.entity';
import { Unit } from '../unit/entities/unit.entity';
import { User } from '../user/entities/user.entity';
import { MeterReading, ReadingApprovalStatus, ReadingValidationStatus } from '../sftp/entities/meter-reading.entity';
import { formatReadingValue } from '../sftp/reading-values.util';
import {
  CorrectReadingDto,
  CreateMasterMeterDto,
  CreateSubMeterDto,
  DAILY_READING_COMPUTED_SORT_FIELDS,
  DAILY_READING_SEARCH_COLUMNS,
  DAILY_READING_SQL_SORT_COLUMNS,
  DailyMeterReadingQueryDto,
  IMPORT_HISTORY_SORT_FIELDS,
  MASTER_METER_SEARCH_COLUMNS,
  MASTER_METER_SORT_COLUMNS,
  METER_COMMUNITY_OVERVIEW_SORT_COLUMNS,
  METER_PROPERTY_OVERVIEW_SORT_COLUMNS,
  METER_UNIT_OVERVIEW_SORT_COLUMNS,
  MeterCommunitiesOverviewQueryDto,
  MeterPropertiesOverviewQueryDto,
  MeterUnitsOverviewQueryDto,
  MeterQueryDto,
  RejectReadingsDto,
  SetMasterMeterStatusDto,
  SetSubMeterStatusDto,
  SetReadingApprovalDto,
  SUB_METER_SEARCH_COLUMNS,
  SUB_METER_SORT_COLUMNS,
  SubMeterQueryDto,
  UpdateMasterMeterDto,
  UpdateSubMeterDto,
} from './dto/meter.dto';
import { MasterMeter } from './entities/master-meter.entity';
import { MeterImportType } from './entities/meter-import-type.enum';
import { MeterStatus } from './entities/meter-status.enum';
import { SubMeter } from './entities/sub-meter.entity';
import { MeterAssignment } from './entities/meter-assignment.entity';
import { ImportFailedRecord, ImportFailureReason, ImportSummary, ImportWarningRecord } from './entities/import-result.types';
import { ATTRIBUTE_KEY } from '../attribute/attribute.constants';
import { ISO_DATE_LENGTH, UTC_MIDNIGHT_SUFFIX, LOCAL_MIDNIGHT_SUFFIX, MS_PER_DAY } from '../../common/constants/time.constants';
import { SORT_ORDER, SortOrder } from '../../common/constants/sort.constants';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { AUDIT_MODULE, AUDIT_ACTION } from '../../audit/audit.constants';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { LOCK_MODE, MYSQL_ERROR_CODE } from '../../common/constants/database.constants';
import { MAX_IMPORT_FILE_SIZE_BYTES, BYTES_PER_MB, ACCEPTED_IMPORT_MIME_TYPES } from '../../common/constants/file.constants';
import { computeReadingConsumption, historyRowsFor, READING_HISTORY_ROWS } from './reading-consumption.util';
import { BillingOfReading, ReadingReviewBlock, REVIEW_ACTION, decideReview } from './meter-reading-review.rules';
import { findBilledReadings } from './meter-reading-billing';
import { expectedParams, expectedSubMeterCondition, noReadingCondition } from './expected-sub-meters';
import { CurrentAssignmentSummary, MeterAssignmentService } from './meter-assignment.service';
import { assertSameProperty } from './meter-mapping.rules';
import { buildInventorySummary, COMMISSIONED_OPEN_ASSIGNMENT_SQL, MeterInventorySummary, subMeterMappingCondition, unitHasSubMeterCondition } from './meter-inventory.rules';
import { SubMeterInstallation, subMeterDeactivationBlockedMessage, subMeterLifecycle } from './sub-meter-lifecycle.rules';
import { loadExternalMappingSummary } from './meter-external-mapping';
import { INSTALLED_SUB_METER_SQL, deactivationBlockedMessage, masterMeterLifecycle, normaliseDeactivationReason } from './master-meter-lifecycle.rules';
import { MAX_LIMIT, DEFAULT_LIMIT } from '../../common/constants/pagination.constants';

interface ColumnConfig {
  internalField: string;
  displayLabel: string;
  mandatory: boolean;
  locked: boolean;
  enabled: boolean;
}

const MASTER_METER_COLUMNS_KEY = ATTRIBUTE_KEY.MASTER_METER_IMPORT_COLUMNS;
const SUB_METER_COLUMNS_KEY = ATTRIBUTE_KEY.SUB_METER_IMPORT_COLUMNS;

const BUSINESS_CODE_MAX_LENGTH = 20;
const FREE_TEXT_MAX_LENGTH = 100;

type ImportRow = Record<string, any>;

function columnLabel(columns: ColumnConfig[], internalField: string): string {
  return columns.find((c) => c.internalField === internalField)?.displayLabel ?? internalField;
}

function sanitizeForExcel(value: string | null): string | null {
  if (value === null) return null;
  return /^[=+\-@]/.test(value) ? `'${value}` : value;
}

const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30);
function parseExcelDateCell(cellValue: unknown): { ok: true; value: string | null } | { ok: false } {
  if (cellValue === null || cellValue === undefined || cellValue === '') return { ok: true, value: null };
  if (cellValue instanceof Date) {
    if (Number.isNaN(cellValue.getTime())) return { ok: false };
    return { ok: true, value: cellValue.toISOString().slice(0, ISO_DATE_LENGTH) };
  }
  if (typeof cellValue === 'number') {
    const ms = EXCEL_EPOCH_MS + cellValue * MS_PER_DAY;
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return { ok: false };
    return { ok: true, value: date.toISOString().slice(0, ISO_DATE_LENGTH) };
  }
  if (typeof cellValue === 'string') {
    const trimmed = cellValue.trim();
    if (!trimmed) return { ok: true, value: null };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return { ok: false };
    const date = new Date(`${trimmed}${UTC_MIDNIGHT_SUFFIX}`);
    if (Number.isNaN(date.getTime())) return { ok: false };
    return { ok: true, value: trimmed };
  }
  return { ok: false };
}

function generateBatchId(): string {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const random = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `IMP-${stamp}-${random}`;
}

@Injectable()
export class MeterService {
  constructor(
    @InjectRepository(MasterMeter) private readonly masterMeters: Repository<MasterMeter>,
    @InjectRepository(SubMeter) private readonly subMeters: Repository<SubMeter>,
    @InjectRepository(Community) private readonly communities: Repository<Community>,
    @InjectRepository(Property) private readonly properties: Repository<Property>,
    @InjectRepository(Unit) private readonly units: Repository<Unit>,
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(MeterReading) private readonly meterReadings: Repository<MeterReading>,
    private readonly attributeService: AttributeService,
    private readonly auditService: AuditService,
    private readonly customerService: CustomerService,
    private readonly dataSource: DataSource,
    private readonly rolePermissions: RolePermissionsService,
    private readonly meterAssignments: MeterAssignmentService,
  ) {}


  async getStats() {
    const [totalCommunities, totalProperties, totalUnits, totalMasterMeters, totalSubMeters] = await Promise.all([
      this.communities.count(),
      this.properties.count(),
      this.units.count(),
      this.masterMeters.count(),
      this.subMeters.count(),
    ]);
    const [mappedMasterMeters, mappedSubMeters] = await Promise.all([
      this.masterMeters.createQueryBuilder('m').select('COUNT(DISTINCT m.property_id)', 'cnt').getRawOne<{ cnt: string }>(),
      this.subMeters.createQueryBuilder('s').where('s.unit_id IS NOT NULL').select('COUNT(DISTINCT s.unit_id)', 'cnt').getRawOne<{ cnt: string }>(),
    ]);
    const mappedMasterMetersCount = Number(mappedMasterMeters?.cnt ?? 0);
    const mappedSubMetersCount = Number(mappedSubMeters?.cnt ?? 0);
    return {
      totalCommunities,
      totalProperties,
      totalUnits,
      totalMasterMeters,
      totalSubMeters,
      mappedMasterMeters: mappedMasterMetersCount,
      unmappedMasterMeters: totalProperties - mappedMasterMetersCount,
      mappedMeters: mappedSubMetersCount,
      unmappedMeters: totalUnits - mappedSubMetersCount,
    };
  }

  async getCommunitiesOverview(query: MeterCommunitiesOverviewQueryDto = new MeterCommunitiesOverviewQueryDto()) {
    const page = query.page && query.page > 0 ? query.page : 1;
    const limit = query.limit && query.limit > 0 ? Math.min(query.limit, MAX_LIMIT) : DEFAULT_LIMIT;

    // ORDER BY only ever from the allowlist; every search word is a bound, wildcard-escaped LIKE (common/utils/sort.util.ts, search-text.util.ts).
    const qb = this.communities.createQueryBuilder('c');
    applySort(qb, METER_COMMUNITY_OVERVIEW_SORT_COLUMNS, query, { key: 'name', order: SORT_ORDER.ASC });
    applySearch(qb, ['c.name'], query.search);
    if (query.status) qb.andWhere('c.status = :status', { status: query.status });

    const [communities, total] = await qb
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();

    const pagination = { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) };
    if (communities.length === 0) return { items: [], pagination };

    const communityIds = communities.map((c) => c.id);
    const toMap = (rows: Array<{ communityId: string; count: string }>) =>
      new Map(rows.map((r) => [Number(r.communityId), Number(r.count)]));

    const [unitRows, propertyRows, masterRows, subRows, mappedSubRows, mappedMasterRows] = await Promise.all([
      this.units.createQueryBuilder('u').innerJoin('u.property', 'p').where('p.community_id IN (:...ids)', { ids: communityIds }).select('p.community_id', 'communityId').addSelect('COUNT(*)', 'count').groupBy('p.community_id').getRawMany(),
      this.properties.createQueryBuilder('p').where('p.community_id IN (:...ids)', { ids: communityIds }).select('p.community_id', 'communityId').addSelect('COUNT(*)', 'count').groupBy('p.community_id').getRawMany(),
      this.masterMeters.createQueryBuilder('m').innerJoin('m.property', 'p').where('p.community_id IN (:...ids)', { ids: communityIds }).select('p.community_id', 'communityId').addSelect('COUNT(*)', 'count').groupBy('p.community_id').getRawMany(),
      this.subMeters.createQueryBuilder('s').innerJoin('s.property', 'p').where('p.community_id IN (:...ids)', { ids: communityIds }).select('p.community_id', 'communityId').addSelect('COUNT(*)', 'count').groupBy('p.community_id').getRawMany(),
      this.subMeters.createQueryBuilder('s').innerJoin('s.property', 'p').where('p.community_id IN (:...ids)', { ids: communityIds }).andWhere('s.unit_id IS NOT NULL').select('p.community_id', 'communityId').addSelect('COUNT(DISTINCT s.unit_id)', 'count').groupBy('p.community_id').getRawMany(),
      this.masterMeters.createQueryBuilder('m').innerJoin('m.property', 'p').where('p.community_id IN (:...ids)', { ids: communityIds }).select('p.community_id', 'communityId').addSelect('COUNT(DISTINCT m.property_id)', 'count').groupBy('p.community_id').getRawMany(),
    ]);
    const unitsMap = toMap(unitRows), propsMap = toMap(propertyRows), mmMap = toMap(masterRows), smMap = toMap(subRows);
    const mappedSubMap = toMap(mappedSubRows), mappedMasterMap = toMap(mappedMasterRows);

    const items = communities.map((c) => {
      const totalUnits = unitsMap.get(c.id) ?? 0;
      const totalProperties = propsMap.get(c.id) ?? 0;
      const mappedMeters = mappedSubMap.get(c.id) ?? 0;
      const mappedMasterMeters = mappedMasterMap.get(c.id) ?? 0;
      return {
        id: c.id,
        code: c.businessCode ?? c.code,
        name: c.name,
        totalProperties,
        totalUnits,
        totalMasterMeters: mmMap.get(c.id) ?? 0,
        totalSubMeters: smMap.get(c.id) ?? 0,
        mappedMasterMeters,
        unmappedMasterMeters: totalProperties - mappedMasterMeters,
        mappedMeters,
        unmappedMeters: totalUnits - mappedMeters,
        status: c.status,
      };
    });

    return { items, pagination };
  }

  async getCommunityDetail(communityId: number) {
    const community = await this.communities.findOne({ where: { id: communityId } });
    if (!community) throw new NotFoundException(ERROR_MESSAGES.COMMUNITY_NOT_FOUND);

    const [totalUnits, totalProperties, totalMasterMeters, totalSubMeters, mappedMeters, mappedMasterMeters] = await Promise.all([
      this.units.createQueryBuilder('u').innerJoin('u.property', 'p').where('p.community_id = :communityId', { communityId }).getCount(),
      this.properties.count({ where: { community: { id: communityId } } }),
      this.masterMeters.createQueryBuilder('m').innerJoin('m.property', 'p').where('p.community_id = :communityId', { communityId }).getCount(),
      this.subMeters.createQueryBuilder('s').innerJoin('s.property', 'p').where('p.community_id = :communityId', { communityId }).getCount(),
      this.subMeters.createQueryBuilder('s').innerJoin('s.property', 'p').where('p.community_id = :communityId', { communityId }).andWhere('s.unit_id IS NOT NULL').select('COUNT(DISTINCT s.unit_id)', 'cnt').getRawOne<{ cnt: string }>().then((r) => Number(r?.cnt ?? 0)),
      this.masterMeters.createQueryBuilder('m').innerJoin('m.property', 'p').where('p.community_id = :communityId', { communityId }).select('COUNT(DISTINCT m.property_id)', 'cnt').getRawOne<{ cnt: string }>().then((r) => Number(r?.cnt ?? 0)),
    ]);

    const summary = {
      id: community.id,
      code: community.businessCode ?? community.code,
      name: community.name,
      totalProperties,
      totalUnits,
      totalMasterMeters,
      totalSubMeters,
      mappedMasterMeters,
      unmappedMasterMeters: totalProperties - mappedMasterMeters,
      mappedMeters,
      unmappedMeters: totalUnits - mappedMeters,
      status: community.status,
    };

    return { community: { id: community.id, name: community.name, code: community.businessCode ?? community.code, status: community.status }, summary };
  }

  async getPropertiesOverview(communityId: number, query: MeterPropertiesOverviewQueryDto = new MeterPropertiesOverviewQueryDto()) {
    const page = query.page && query.page > 0 ? query.page : 1;
    const limit = query.limit && query.limit > 0 ? Math.min(query.limit, MAX_LIMIT) : DEFAULT_LIMIT;

    const qb = this.properties.createQueryBuilder('p').where('p.community_id = :communityId', { communityId });
    applySort(qb, METER_PROPERTY_OVERVIEW_SORT_COLUMNS, query, { key: 'name', order: SORT_ORDER.ASC });
    applySearch(qb, ['p.name'], query.search);
    if (query.status) qb.andWhere('p.status = :status', { status: query.status });

    const [properties, total] = await qb
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();

    const pagination = { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) };
    if (properties.length === 0) return { items: [], pagination };

    const propertyIds = properties.map((p) => p.id);
    const toMap = (rows: Array<{ propertyId: string; count: string }>) =>
      new Map(rows.map((r) => [Number(r.propertyId), Number(r.count)]));

    const [unitRows, masterRows, subRows, mappedRows] = await Promise.all([
      this.units.createQueryBuilder('u').where('u.property_id IN (:...ids)', { ids: propertyIds }).select('u.property_id', 'propertyId').addSelect('COUNT(*)', 'count').groupBy('u.property_id').getRawMany(),
      this.masterMeters.createQueryBuilder('m').where('m.property_id IN (:...ids)', { ids: propertyIds }).select('m.property_id', 'propertyId').addSelect('COUNT(*)', 'count').groupBy('m.property_id').getRawMany(),
      this.subMeters.createQueryBuilder('s').where('s.property_id IN (:...ids)', { ids: propertyIds }).select('s.property_id', 'propertyId').addSelect('COUNT(*)', 'count').groupBy('s.property_id').getRawMany(),
      this.subMeters.createQueryBuilder('s').where('s.property_id IN (:...ids)', { ids: propertyIds }).andWhere('s.unit_id IS NOT NULL').select('s.property_id', 'propertyId').addSelect('COUNT(DISTINCT s.unit_id)', 'count').groupBy('s.property_id').getRawMany(),
    ]);
    const unitsMap = toMap(unitRows), mmMap = toMap(masterRows), smMap = toMap(subRows), mappedMap = toMap(mappedRows);

    const items = properties.map((p) => {
      const totalUnits = unitsMap.get(p.id) ?? 0;
      const mappedMeters = mappedMap.get(p.id) ?? 0;
      return {
        id: p.id,
        code: p.businessCode ?? p.code,
        name: p.name,
        totalUnits,
        totalMasterMeters: mmMap.get(p.id) ?? 0,
        hasMasterMeter: (mmMap.get(p.id) ?? 0) > 0,
        totalSubMeters: smMap.get(p.id) ?? 0,
        mappedMeters,
        unmappedMeters: totalUnits - mappedMeters,
        status: p.status,
      };
    });

    return { items, pagination };
  }

  async getPropertyDetail(propertyId: number) {
    const property = await this.properties.findOne({ where: { id: propertyId }, relations: ['community'] });
    if (!property) throw new NotFoundException(ERROR_MESSAGES.PROPERTY_NOT_FOUND);

    const [units, masterMeter, subMeters] = await Promise.all([
      this.units.find({ where: { property: { id: propertyId } }, order: { unitNumber: SORT_ORDER.ASC } }),
      this.masterMeters.findOne({ where: { property: { id: propertyId } }, relations: ['property', 'property.community'], order: { id: SORT_ORDER.ASC } }),
      this.subMeters.find({ where: { property: { id: propertyId } }, relations: ['unit', 'masterMeter'] }),
    ]);

    const subMeterByUnitId = new Map(subMeters.filter((s) => s.unit).map((s) => [s.unit!.id, s]));
    const mappedSubMeters = subMeters.filter((s) => s.unit).length;
    const currentAssignments = await this.meterAssignments.currentBySubMeterIds(subMeters.map((s) => s.id));

    return {
      property: {
        id: property.id,
        code: property.businessCode ?? property.code,
        name: property.name,
        status: property.status,
        communityName: property.community?.name ?? null,
      },
      masterMeter: masterMeter ? this.mapMasterMeterResponse(masterMeter) : null,
      stats: {
        totalUnits: units.length,
        mappedSubMeters,
        unmappedSubMeters: units.length - mappedSubMeters,
        occupiedUnits: units.filter((u) => u.occupancyStatus === 'occupied').length,
        vacantUnits: units.filter((u) => u.occupancyStatus === 'vacant').length,
      },
      units: units.map((u) => ({
        id: u.id,
        code: u.businessCode,
        unitNumber: u.unitNumber,
        floorNumber: u.floorNumber,
        unitType: u.unitType,
        unitSize: u.unitSize,
        occupancyStatus: u.occupancyStatus,
        status: u.status,
        bedrooms: u.bedrooms,
        bathrooms: u.bathrooms,
        balcony: u.balcony,
        parkingSpaces: u.parkingSpaces,
        monthlyRent: u.monthlyRent,
        handoverDate: u.handoverDate,
        ownerId: u.ownerId,
        tenantId: u.tenantId,
        amenities: u.amenities,
        description: u.description,
        subMeter: subMeterByUnitId.has(u.id)
          ? this.mapSubMeterResponse(subMeterByUnitId.get(u.id)!, currentAssignments.get(subMeterByUnitId.get(u.id)!.id))
          : null,
      })),
    };
  }

  async getUnitsOverview(propertyId: number, query: MeterUnitsOverviewQueryDto = new MeterUnitsOverviewQueryDto()) {
    const property = await this.properties.findOne({ where: { id: propertyId } });
    if (!property) throw new NotFoundException(ERROR_MESSAGES.PROPERTY_NOT_FOUND);

    const page = query.page && query.page > 0 ? query.page : 1;
    const limit = query.limit && query.limit > 0 ? Math.min(query.limit, MAX_LIMIT) : DEFAULT_LIMIT;

    const qb = this.units
      .createQueryBuilder('u')
      .where('u.property_id = :propertyId', { propertyId });
    applySort(qb, METER_UNIT_OVERVIEW_SORT_COLUMNS, query, { key: 'unitNumber', order: SORT_ORDER.ASC });
    applySearch(qb, ['u.unit_number'], query.search);
    if (query.status) qb.andWhere('u.unit_status = :status', { status: query.status });
    if (query.hasSubMeter !== undefined) qb.andWhere(unitHasSubMeterCondition(query.hasSubMeter));

    const [units, total] = await qb
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();

    const pagination = { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) };
    if (units.length === 0) return { items: [], pagination };

    const unitIds = units.map((u) => u.id);
    const [masterMeter, subMeters] = await Promise.all([
      this.masterMeters.findOne({ where: { property: { id: propertyId } }, order: { id: SORT_ORDER.ASC } }),
      this.subMeters.find({ where: { unit: { id: In(unitIds) } }, relations: ['unit'] }),
    ]);
    const subMeterByUnitId = new Map(subMeters.filter((s) => s.unit).map((s) => [s.unit!.id, s]));

    const items = units.map((u) => {
      const subMeter = subMeterByUnitId.get(u.id) ?? null;
      return {
        id: u.id,
        unitNumber: u.unitNumber,
        floorNumber: u.floorNumber,
        hasMasterMeter: !!masterMeter,
        masterMeterCode: masterMeter?.businessCode ?? null,
        hasSubMeter: !!subMeter,
        subMeterCode: subMeter?.businessCode ?? null,
        status: u.status,
      };
    });

    return { items, pagination };
  }


  async getMeterInventoryFilterMetadata() {
    const [communities, properties] = await Promise.all([
      this.communities.find({ select: ['id', 'name'], order: { name: SORT_ORDER.ASC } }),
      this.properties.find({ select: ['id', 'name'], relations: ['community'], order: { name: SORT_ORDER.ASC } }),
    ]);

    return {
      communities: communities.map((c) => ({ id: c.id, name: c.name })),
      properties: properties.map((p) => ({ id: p.id, name: p.name, communityId: p.community?.id ?? null })),
      statuses: [
        { value: MeterStatus.ACTIVE, label: 'Active' },
        { value: MeterStatus.INACTIVE, label: 'Inactive' },
      ],
    };
  }


  /** The Meter Inventory's summary cards: master and sub meters by status, sub meters by where they stand on their unit. Plain counts — no business rule. */
  async getInventorySummary(): Promise<MeterInventorySummary> {
    const active = `'${MeterStatus.ACTIVE}'`;
    const inactive = `'${MeterStatus.INACTIVE}'`;
    const [master, sub] = await Promise.all([
      this.masterMeters
        .createQueryBuilder('m')
        .select('COUNT(*)', 'total')
        .addSelect(`SUM(CASE WHEN m.status = ${active} THEN 1 ELSE 0 END)`, 'active')
        .addSelect(`SUM(CASE WHEN m.status = ${inactive} THEN 1 ELSE 0 END)`, 'inactive')
        .getRawOne(),
      this.subMeters
        .createQueryBuilder('s')
        .select('COUNT(*)', 'total')
        .addSelect(`SUM(CASE WHEN s.status = ${active} THEN 1 ELSE 0 END)`, 'active')
        .addSelect(`SUM(CASE WHEN s.status = ${inactive} THEN 1 ELSE 0 END)`, 'inactive')
        .addSelect(`SUM(CASE WHEN ${subMeterMappingCondition('mapped')} THEN 1 ELSE 0 END)`, 'mapped')
        .addSelect(`SUM(CASE WHEN ${subMeterMappingCondition('unmapped')} THEN 1 ELSE 0 END)`, 'unmapped')
        .addSelect(`SUM(CASE WHEN ${subMeterMappingCondition('commissioned')} THEN 1 ELSE 0 END)`, 'commissioned')
        .addSelect(`SUM(CASE WHEN s.unit_id IS NULL AND s.status = ${active} THEN 1 ELSE 0 END)`, 'awaitingInstallation')
        .getRawOne(),
    ]);
    return buildInventorySummary(master, sub);
  }

  async findMasterMeters(query: MeterQueryDto) {
    const qb = this.masterMeters
      .createQueryBuilder('m')
      .leftJoinAndSelect('m.property', 'property')
      .leftJoinAndSelect('property.community', 'community');
    if (query.propertyId) qb.andWhere('property.id = :propertyId', { propertyId: query.propertyId });
    if (query.communityId) qb.andWhere('community.id = :communityId', { communityId: query.communityId });
    if (query.status) qb.andWhere('m.status = :status', { status: query.status });
    applySearch(qb, MASTER_METER_SEARCH_COLUMNS, query.search);
    // ORDER BY only ever from the allowlist (MASTER_METER_SORT_COLUMNS); an unknown or absent field sorts by id.
    applySort(qb, MASTER_METER_SORT_COLUMNS, query, { key: 'id' });
    const result = await paginate(qb, query);
    return { ...result, items: result.items.map((m) => this.mapMasterMeterResponse(m)) };
  }

  async findOneMasterMeter(id: number) {
    const meter = await this.masterMeters.findOne({ where: { id }, relations: ['property', 'property.community'] });
    if (!meter) throw new NotFoundException(ERROR_MESSAGES.MASTER_METER_NOT_FOUND);
    // The detail also says where the meter stands (in stock / in service / inactive) and whether it may be deactivated, from the same rule the status route enforces.
    const installed = await this.countInstalledSubMeters(meter.id);
    return { ...this.mapMasterMeterResponse(meter), lifecycle: masterMeterLifecycle(meter.status, installed) };
  }

  /** Sub meters under a master meter that are installed on a unit right now (see master-meter-lifecycle.rules.ts). `manager` = the caller's own transaction. */
  private async countInstalledSubMeters(masterMeterId: number, manager?: EntityManager): Promise<number> {
    const repo = manager ? manager.getRepository(SubMeter) : this.subMeters;
    return repo.createQueryBuilder('s').where('s.master_meter_id = :masterMeterId', { masterMeterId }).andWhere(INSTALLED_SUB_METER_SQL).getCount();
  }

  async createMasterMeter(dto: CreateMasterMeterDto, actorId?: number) {
    const property = await this.properties.findOne({ where: { id: dto.propertyId } });
    if (!property) throw new BadRequestException(`Property ${dto.propertyId} not found`);

    const entity = this.masterMeters.create({
      serialNumber: dto.serialNumber ?? null,
      dtuId: dto.dtuId ?? null,
      property,
      mBusAddress: dto.mBusAddress ?? null,
      meterMake: dto.meterMake ?? null,
      meterModel: dto.meterModel ?? null,
      installationDate: dto.installationDate ?? null,
    });
    if (actorId) {
      entity.createdByUser = { id: actorId } as any;
      entity.lastModifiedByUser = { id: actorId } as any;
    }

    let saved: MasterMeter;
    try {
      saved = await this.masterMeters.save(entity);
    } catch (err) {
      throw this.toDuplicateKeyException(err);
    }
    saved.businessCode = generateBusinessCode(BUSINESS_CODE_PREFIXES.MASTER_METER, saved.id);
    await this.masterMeters.update(saved.id, { businessCode: saved.businessCode });

    await this.auditService.record({ moduleName: AUDIT_MODULE.METER, entityId: saved.id, action: AUDIT_ACTION.CREATE, oldValue: null, newValue: saved, performedBy: actorId });
    return this.findOneMasterMeter(saved.id);
  }

  async updateMasterMeter(id: number, dto: UpdateMasterMeterDto, actorId?: number) {
    const meter = await this.masterMeters.findOne({ where: { id } });
    if (!meter) throw new NotFoundException(ERROR_MESSAGES.MASTER_METER_NOT_FOUND);
    const oldValue = { ...meter };
    Object.assign(meter, dto);
    if (actorId) meter.lastModifiedByUser = { id: actorId } as any;
    const saved = await this.masterMeters.save(meter);
    await this.auditService.record({ moduleName: AUDIT_MODULE.METER, entityId: id, action: AUDIT_ACTION.UPDATE, oldValue, newValue: saved, performedBy: actorId });
    return this.findOneMasterMeter(id);
  }

  /**
   * Activate or deactivate a master meter. Activating is unconditional. DEACTIVATING is lifecycle-controlled (master-meter-lifecycle.rules.ts):
   * it needs a reason (kept in the audit entry), and it is refused while a sub meter under this master meter is installed on a unit — an
   * installation ends only through the Meter Operations workflow (take off / replace), never as a side effect of a status change.
   * Nothing is deleted or rewritten: the record, its sub meters, assignments, readings and audit trail all stay.
   *
   * The check and the write share one transaction with the master meter row locked, so two status requests cannot both pass. The assignment
   * service takes the same lock before it opens ANY new assignment (map, replacement, unit change) and refuses while the master meter is inactive
   * (MeterAssignmentService.requireActiveMasterMeter), so an installation racing this deactivation either commits first and is counted here (409),
   * or waits and is refused there.
   * A meter already in the requested status is returned as it is, with no second audit entry.
   */
  async setMasterMeterStatus(id: number, dto: SetMasterMeterStatusDto, actorId?: number) {
    const deactivating = dto.status === MeterStatus.INACTIVE;
    const reason = normaliseDeactivationReason(dto.reason);
    if (deactivating && !reason) throw new BadRequestException('A reason is required to deactivate a master meter.');

    await this.dataSource.transaction(async (manager) => {
      const meter = await manager.createQueryBuilder(MasterMeter, 'm').setLock('pessimistic_write').where('m.id = :id', { id }).getOne();
      if (!meter) throw new NotFoundException(ERROR_MESSAGES.MASTER_METER_NOT_FOUND);
      if (meter.status === dto.status) return;
      if (deactivating) {
        const installed = await this.countInstalledSubMeters(id, manager);
        if (installed > 0) throw new ConflictException(deactivationBlockedMessage(installed));
      }
      const oldValue = { status: meter.status };
      meter.status = dto.status;
      if (actorId) meter.lastModifiedByUser = { id: actorId } as any;
      const saved = await manager.save(MasterMeter, meter);
      await this.auditService.record(
        {
          moduleName: AUDIT_MODULE.METER,
          entityId: id,
          action: deactivating ? AUDIT_ACTION.DEACTIVATE : AUDIT_ACTION.ACTIVATE,
          oldValue,
          newValue: deactivating ? { status: saved.status, reason } : { status: saved.status },
          performedBy: actorId,
        },
        manager,
      );
    });
    return this.findOneMasterMeter(id);
  }


  async findSubMeters(query: SubMeterQueryDto) {
    const qb = this.subMeters
      .createQueryBuilder('s')
      .leftJoinAndSelect('s.property', 'property')
      .leftJoinAndSelect('property.community', 'community')
      .leftJoinAndSelect('s.unit', 'unit')
      .leftJoinAndSelect('s.masterMeter', 'masterMeter');
    if (query.propertyId) qb.andWhere('property.id = :propertyId', { propertyId: query.propertyId });
    if (query.communityId) qb.andWhere('community.id = :communityId', { communityId: query.communityId });
    if (query.status) qb.andWhere('s.status = :status', { status: query.status });
    // a meter is found by what an operator has in hand: its code, its serial number, the unit it measures or its master meter
    applySearch(qb, SUB_METER_SEARCH_COLUMNS, query.search);
    if (query.mapping) qb.andWhere(subMeterMappingCondition(query.mapping));
    // ORDER BY only ever from the allowlist (SUB_METER_SORT_COLUMNS); an unknown or absent field sorts by id.
    applySort(qb, SUB_METER_SORT_COLUMNS, query, { key: 'id' });
    const result = await paginate(qb, query);
    const current = await this.meterAssignments.currentBySubMeterIds(result.items.map((s) => s.id));
    return { ...result, items: result.items.map((s) => this.mapSubMeterResponse(s, current.get(s.id))) };
  }

  async findOneSubMeter(id: number) {
    const meter = await this.subMeters.findOne({ where: { id }, relations: ['property', 'property.community', 'unit', 'masterMeter'] });
    if (!meter) throw new NotFoundException(ERROR_MESSAGES.SUB_METER_NOT_FOUND);
    const current = await this.meterAssignments.currentBySubMeterIds([meter.id]);
    return this.mapSubMeterResponse(meter, current.get(meter.id));
  }

  /**
   * The meter's detail for the READ route (GET sub-meters/:id, METER_VIEW / METER_INVENTORY_VIEW): the plain detail plus the identifier(s) a reading provider uses for it, read-only
   * (provider name, identifier, status; null when they cannot be read — the meter's own details never depend on them). Deliberately NOT part of findOneSubMeter, which the write routes
   * (create, update, status) return too: a role that may only map or register meters must not be handed it.
   */
  async findOneSubMeterWithMapping(id: number) {
    const meter = await this.findOneSubMeter(id);
    const externalMapping = await loadExternalMappingSummary(this.dataSource, id);
    return { ...meter, externalMapping };
  }

  async createSubMeter(dto: CreateSubMeterDto, actorId?: number) {
    const [property, masterMeter] = await Promise.all([
      this.properties.findOne({ where: { id: dto.propertyId } }),
      this.masterMeters.findOne({ where: { id: dto.masterMeterId }, relations: ['property'] }),
    ]);
    if (!property) throw new BadRequestException(`Property ${dto.propertyId} not found`);
    if (!masterMeter) throw new BadRequestException(`Master meter ${dto.masterMeterId} not found`);
    // registration never involves a unit (CreateSubMeterDto rejects one): the master meter only has to belong to the sub meter's property
    assertSameProperty(property, masterMeter, null);

    // one transaction: the meter (in stock — no unit, no assignment) and the audit row. Putting it on a unit is the Meter Assignment workflow's job.
    const saved = await this.dataSource.transaction(async (manager) => {
      const entity = manager.create(SubMeter, {
        serialNumber: dto.serialNumber,
        masterMeter,
        property,
        unit: null,
        mBusAddress: dto.mBusAddress ?? null,
        floor: dto.floor ?? null,
        meterMake: dto.meterMake ?? null,
        meterModel: dto.meterModel ?? null,
        installationDate: dto.installationDate ?? null,
        customerAccountNumber: dto.customerAccountNumber ?? null,
      });
      if (actorId) {
        entity.createdByUser = { id: actorId } as any;
        entity.lastModifiedByUser = { id: actorId } as any;
      }
      // a serial number (or M-Bus address) already in use is answered with its own message, as createMasterMeter does — not the generic duplicate-entry conflict
      const row = await manager.save(SubMeter, entity).catch((err: unknown) => { throw this.toDuplicateKeyException(err); });
      row.businessCode = generateBusinessCode(BUSINESS_CODE_PREFIXES.SUB_METER, row.id);
      await manager.update(SubMeter, row.id, { businessCode: row.businessCode });
      await this.auditService.record(
        { moduleName: AUDIT_MODULE.METER, entityId: row.id, action: AUDIT_ACTION.CREATE, oldValue: null, newValue: row, performedBy: actorId },
        manager,
      );
      return row;
    });
    return this.findOneSubMeter(saved.id);
  }

  /** `actorRoleIds` is the actor's LIVE role set (principal.roleIds, resolved per request by
   *  JwtStrategy — never a role claim from the JWT); omitted or empty means no grant. */
  async updateSubMeter(id: number, dto: UpdateSubMeterDto, actorId?: number, actorRoleIds?: number[]) {
    const meter = await this.subMeters.findOne({ where: { id }, relations: ['unit', 'masterMeter', 'property'] });
    if (!meter) throw new NotFoundException(ERROR_MESSAGES.SUB_METER_NOT_FOUND);
    const oldValue = { ...meter };

    // METER_MAPPING's own seeded description scopes it to "map, unmap, or change which unit a sub
    // meter is mapped to" only — it is NOT a general sub-meter edit permission. This route's
    // @Permission('METER_INVENTORY_EDIT', 'METER_MAPPING') OR-grant previously let a role holding
    // ONLY METER_MAPPING push a change to any of the other 7 inventory fields too (RBAC
    // security-assessment finding), since PermissionGuard only confirms SOME listed code matched,
    // never which one, and the handler applied every field unconditionally regardless. Mirrors
    // AttributeService.update's own precedent for the same class of problem: do the field-level
    // check in the service (the one place that actually knows both the caller's real grants and
    // which fields the request would change), not the route decorator (which can only express "any
    // of these codes may call this handler at all").
    const nonMappingFieldsRequested = (['serialNumber', 'mBusAddress', 'floor', 'meterMake', 'meterModel', 'installationDate', 'customerAccountNumber'] as const)
      .some((field) => dto[field] !== undefined);
    if (nonMappingFieldsRequested) {
      const hasFullEdit = !!actorRoleIds?.length && (await this.rolePermissions.rolesHaveAction(actorRoleIds, ACTION_CODES.METER_INVENTORY_EDIT, actorId));
      if (!hasFullEdit) {
        throw new ForbiddenException('METER_MAPPING only allows changing which unit this sub meter is mapped to — METER_INVENTORY_EDIT is required to change other sub meter details');
      }
    }

    // undefined = the request does not touch the unit; null = take the meter off its unit; otherwise the new unit
    let newUnit: Unit | null | undefined;
    if (dto.unitId !== undefined) {
      if (dto.unitId === null) {
        newUnit = null;
      } else {
        newUnit = await this.units.findOne({ where: { id: dto.unitId }, relations: ['property', 'property.community'] });
        if (!newUnit) throw new BadRequestException(`Unit ${dto.unitId} not found`);
      }
    }
    if (dto.serialNumber !== undefined) meter.serialNumber = dto.serialNumber;
    if (dto.mBusAddress !== undefined) meter.mBusAddress = dto.mBusAddress;
    if (dto.floor !== undefined) meter.floor = dto.floor;
    if (dto.meterMake !== undefined) meter.meterMake = dto.meterMake;
    if (dto.meterModel !== undefined) meter.meterModel = dto.meterModel;
    if (dto.installationDate !== undefined) meter.installationDate = dto.installationDate;
    if (dto.customerAccountNumber !== undefined) meter.customerAccountNumber = dto.customerAccountNumber;
    if (actorId) meter.lastModifiedByUser = { id: actorId } as any;

    const saved = await this.dataSource.transaction(async (manager) => {
      if (newUnit !== undefined) {
        // history + pointer first; the entity is then brought in step so the save below cannot write the old pointer back
        await this.meterAssignments.remap(manager, meter, newUnit, actorId);
        meter.unit = newUnit;
      }
      return manager.save(SubMeter, meter);
    });

    await this.auditService.record({ moduleName: AUDIT_MODULE.METER, entityId: id, action: AUDIT_ACTION.UPDATE, oldValue, newValue: saved, performedBy: actorId });
    return this.findOneSubMeter(id);
  }

  /**
   * Whether a sub meter is installed right now (on a unit, or holding an open assignment), and whether that assignment is commissioned, and on which unit — read with the SAME SQL the
   * master-meter rule and the inventory filters use, so the verdict can never differ from what the lists show. `manager` = the caller's own transaction.
   */
  private async subMeterInstallation(subMeterId: number, manager: EntityManager): Promise<SubMeterInstallation> {
    const row = await manager
      .getRepository(SubMeter)
      .createQueryBuilder('s')
      .leftJoin('s.unit', 'u')
      .select('u.unit_number', 'unitNumber')
      .addSelect(`CASE WHEN ${INSTALLED_SUB_METER_SQL} THEN 1 ELSE 0 END`, 'installed')
      .addSelect(`CASE WHEN ${COMMISSIONED_OPEN_ASSIGNMENT_SQL} THEN 1 ELSE 0 END`, 'commissioned')
      .where('s.id = :id', { id: subMeterId })
      .getRawOne<{ unitNumber: string | null; installed: string | number; commissioned: string | number }>();
    return { installed: Number(row?.installed) === 1, commissioned: Number(row?.commissioned) === 1, unitNumber: row?.unitNumber ?? null };
  }

  /**
   * Activate or deactivate a sub meter. Activating is unconditional. DEACTIVATING is lifecycle-controlled (sub-meter-lifecycle.rules.ts), the same approach as a master meter's:
   * it needs a reason (kept in the audit entry), and it is refused (409) while the meter is on a unit — assigned or commissioned. An installation ends only through the Meter
   * Assignment workflow (take off / replace: they close the assignment and keep its final reading), never as a side effect of a status change. Nothing is deleted or rewritten:
   * the record, its assignments, readings and audit trail all stay.
   *
   * The check and the write share one transaction with the sub meter row locked — the same lock assign / commission / unassign / replace take — so a status change and an
   * installation of the same meter cannot interleave. A meter already in the requested status is returned as it is, with no second audit entry.
   */
  async setSubMeterStatus(id: number, dto: SetSubMeterStatusDto, actorId?: number) {
    const deactivating = dto.status === MeterStatus.INACTIVE;
    const reason = normaliseDeactivationReason(dto.reason);
    if (deactivating && !reason) throw new BadRequestException('A reason is required to deactivate a sub meter.');

    await this.dataSource.transaction(async (manager) => {
      const meter = await manager.createQueryBuilder(SubMeter, 's').setLock('pessimistic_write').where('s.id = :id', { id }).getOne();
      if (!meter) throw new NotFoundException(ERROR_MESSAGES.SUB_METER_NOT_FOUND);
      if (meter.status === dto.status) return;
      if (deactivating) {
        const installation = await this.subMeterInstallation(id, manager);
        if (installation.installed) throw new ConflictException(subMeterDeactivationBlockedMessage(installation));
      }
      const oldValue = { status: meter.status };
      meter.status = dto.status;
      if (actorId) meter.lastModifiedByUser = { id: actorId } as any;
      const saved = await manager.save(SubMeter, meter);
      await this.auditService.record(
        {
          moduleName: AUDIT_MODULE.METER,
          entityId: id,
          action: deactivating ? AUDIT_ACTION.DEACTIVATE : AUDIT_ACTION.ACTIVATE,
          oldValue,
          newValue: deactivating ? { status: saved.status, reason } : { status: saved.status },
          performedBy: actorId,
        },
        manager,
      );
    });
    return this.findOneSubMeter(id);
  }


  private async getColumns(meterType: MeterImportType): Promise<ColumnConfig[]> {
    const key = meterType === MeterImportType.MASTER ? MASTER_METER_COLUMNS_KEY : SUB_METER_COLUMNS_KEY;
    return this.attributeService.getJsonValueByKey<ColumnConfig>(key);
  }


  async getImportTemplate(meterType: MeterImportType): Promise<Buffer> {
    const columns = (await this.getColumns(meterType)).filter((c) => c.enabled);
    if (columns.length === 0) throw new BadRequestException(ERROR_MESSAGES.NO_IMPORT_COLUMNS_CONFIGURED);

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet(meterType === MeterImportType.MASTER ? 'Master Meters' : 'Sub Meters');
    sheet.columns = columns.map((c) => ({ header: c.displayLabel, key: c.internalField, width: 24 }));
    sheet.getRow(1).font = { bold: true };
    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }


  async exportMeters(meterType: MeterImportType, query: SubMeterQueryDto): Promise<Buffer> {
    const columns = (await this.getColumns(meterType)).filter((c) => c.enabled);
    if (columns.length === 0) throw new BadRequestException('No export columns are configured for this meter type');

    const rows =
      meterType === MeterImportType.MASTER ? await this.buildMasterMeterExportRows(query) : await this.buildSubMeterExportRows(query);

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet(meterType === MeterImportType.MASTER ? 'Master Meters' : 'Sub Meters');
    sheet.columns = columns.map((c) => ({ header: c.displayLabel, key: c.internalField, width: 24 }));
    sheet.getRow(1).font = { bold: true };
    sheet.addRows(rows);
    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  private async buildMasterMeterExportRows(query: Pick<MeterQueryDto, 'propertyId' | 'communityId' | 'status' | 'search'>, ids?: number[]) {
    const qb = this.masterMeters
      .createQueryBuilder('m')
      .leftJoinAndSelect('m.property', 'property')
      .leftJoinAndSelect('property.community', 'community');
    if (ids) qb.andWhere('m.id IN (:...ids)', { ids: ids.length ? ids : [0] });
    if (query.propertyId) qb.andWhere('property.id = :propertyId', { propertyId: query.propertyId });
    if (query.communityId) qb.andWhere('community.id = :communityId', { communityId: query.communityId });
    if (query.status) qb.andWhere('m.status = :status', { status: query.status });
    applySearch(qb, MASTER_METER_SEARCH_COLUMNS, query.search);
    const rows = await qb.getMany();
    return rows.map((m) => ({
      masterMeterId: m.businessCode,
      serialNumber: m.serialNumber,
      dtuId: m.dtuId,
      community: m.property?.community?.name,
      property: m.property?.name,
      mBusAddress: m.mBusAddress,
      status: m.status,
      meterMake: m.meterMake,
      meterModel: m.meterModel,
      installationDate: m.installationDate,
    }));
  }

  private async buildSubMeterExportRows(query: Pick<SubMeterQueryDto, 'propertyId' | 'communityId' | 'status' | 'search' | 'mapping'>, ids?: number[]) {
    const qb = this.subMeters
      .createQueryBuilder('s')
      .leftJoinAndSelect('s.property', 'property')
      .leftJoinAndSelect('property.community', 'community')
      .leftJoinAndSelect('s.unit', 'unit')
      .leftJoinAndSelect('s.masterMeter', 'masterMeter');
    if (ids) qb.andWhere('s.id IN (:...ids)', { ids: ids.length ? ids : [0] });
    if (query.propertyId) qb.andWhere('property.id = :propertyId', { propertyId: query.propertyId });
    if (query.communityId) qb.andWhere('community.id = :communityId', { communityId: query.communityId });
    if (query.status) qb.andWhere('s.status = :status', { status: query.status });
    applySearch(qb, SUB_METER_SEARCH_COLUMNS, query.search);
    if (query.mapping) qb.andWhere(subMeterMappingCondition(query.mapping));
    const rows = await qb.getMany();
    return rows.map((s) => ({
      subMeterId: s.businessCode,
      serialNumber: s.serialNumber,
      masterMeterId: s.masterMeter?.businessCode,
      community: s.property?.community?.name,
      property: s.property?.name,
      unitNumber: s.unit?.unitNumber ?? '',
      mBusAddress: s.mBusAddress,
      status: s.status,
      floor: s.floor ?? '',
      meterMake: s.meterMake,
      meterModel: s.meterModel,
      installationDate: s.installationDate,
      customerAccountNumber: s.customerAccountNumber,
    }));
  }


  async importMeters(
    meterType: MeterImportType,
    fileBuffer: Buffer,
    fileName: string,
    mimeType: string | undefined,
    actorId?: number,
  ): Promise<ImportSummary> {
    const batchId = generateBatchId();
    const startedAt = Date.now();
    try {
      return await this.runImport(meterType, fileBuffer, fileName, mimeType, actorId, batchId, startedAt);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Import failed';
      await this.auditService.record({
        moduleName: AUDIT_MODULE.METER,
        entityId: 0,
        action: AUDIT_ACTION.IMPORT_FAILED,
        oldValue: null,
        newValue: { batchId, fileName, importType: meterType, durationMs: Date.now() - startedAt, error: message },
        performedBy: actorId,
      });
      throw err;
    }
  }

  private async runImport(
    meterType: MeterImportType,
    fileBuffer: Buffer,
    fileName: string,
    mimeType: string | undefined,
    actorId: number | undefined,
    batchId: string,
    startedAt: number,
  ): Promise<ImportSummary> {
    if (!fileBuffer || fileBuffer.length === 0) throw new BadRequestException('Uploaded file is empty');
    if (fileBuffer.length > MAX_IMPORT_FILE_SIZE_BYTES) {
      throw new BadRequestException(`Uploaded file exceeds the ${MAX_IMPORT_FILE_SIZE_BYTES / BYTES_PER_MB}MB import size limit`);
    }
    if (!/\.xlsx$/i.test(fileName)) {
      throw new BadRequestException('Only .xlsx files are accepted for import');
    }
    if (mimeType && !ACCEPTED_IMPORT_MIME_TYPES.has(mimeType)) {
      throw new BadRequestException(`Unsupported file type "${mimeType}" — only .xlsx (Excel) files are accepted`);
    }

    const columns = (await this.getColumns(meterType)).filter((c) => c.enabled);
    if (columns.length === 0) throw new BadRequestException(ERROR_MESSAGES.NO_IMPORT_COLUMNS_CONFIGURED);

    const workbook = new ExcelJS.Workbook();
    try {
      await workbook.xlsx.load(fileBuffer as any);
    } catch {
      throw new BadRequestException('Uploaded file is not a valid Excel (.xlsx) workbook');
    }
    const sheet = workbook.worksheets[0];
    if (!sheet || sheet.rowCount === 0) throw new BadRequestException('Uploaded file has no worksheet');

    const headerToField = new Map<string, string>();
    for (const c of columns) headerToField.set(c.displayLabel.trim().toLowerCase(), c.internalField);

    const fieldColumnIndex = new Map<string, number>();
    const unrecognizedHeaders: string[] = [];
    const headerRow = sheet.getRow(1);
    headerRow.eachCell({ includeEmpty: false }, (cell, colNumber) => {
      const raw = cell.value;
      if (typeof raw !== 'string') return;
      const trimmed = raw.trim();
      if (!trimmed) return;
      const field = headerToField.get(trimmed.toLowerCase());
      if (field) fieldColumnIndex.set(field, colNumber);
      else unrecognizedHeaders.push(trimmed);
    });

    if (unrecognizedHeaders.length > 0) {
      throw new BadRequestException(
        `Unrecognized column(s): ${unrecognizedHeaders.join(', ')}. Only columns configured in Attributes > Meter Management are accepted.`,
      );
    }

    const missingMandatory = columns.filter((c) => c.mandatory && !fieldColumnIndex.has(c.internalField));
    if (missingMandatory.length > 0) {
      throw new BadRequestException(`Missing required column(s): ${missingMandatory.map((c) => c.displayLabel).join(', ')}`);
    }

    const seenInFile = {
      serialNumber: new Set<string>(),
      dtuId: new Set<string>(),
      businessCode: new Set<string>(),
    };
    const seenMBusAddressByScope = new Map<number, Set<string>>();

    const existingSerialNumbers =
      meterType === MeterImportType.MASTER
        ? new Set((await this.masterMeters.find({ where: {}, select: ['serialNumber'] })).map((m) => m.serialNumber).filter((v): v is string => !!v))
        : new Set((await this.subMeters.find({ where: {}, select: ['serialNumber'] })).map((s) => s.serialNumber).filter((v): v is string => !!v));
    const existingDtuIds =
      meterType === MeterImportType.MASTER
        ? new Set((await this.masterMeters.find({ where: {}, select: ['dtuId'] })).map((m) => m.dtuId).filter((v): v is string => !!v))
        : new Set<string>();
    const existingMBusAddressByScope =
      meterType === MeterImportType.MASTER
        ? (await this.masterMeters.createQueryBuilder('m').select(['m.property_id AS propertyId', 'm.m_bus_address AS mBusAddress']).where('m.m_bus_address IS NOT NULL').getRawMany<{ propertyId: number; mBusAddress: string }>())
            .reduce((map, r) => {
              if (!map.has(r.propertyId)) map.set(r.propertyId, new Set());
              map.get(r.propertyId)!.add(r.mBusAddress);
              return map;
            }, new Map<number, Set<string>>())
        : (await this.subMeters.createQueryBuilder('s').select(['s.master_meter_id AS masterMeterId', 's.m_bus_address AS mBusAddress']).where('s.m_bus_address IS NOT NULL').getRawMany<{ masterMeterId: number; mBusAddress: string }>())
            .reduce((map, r) => {
              if (!map.has(r.masterMeterId)) map.set(r.masterMeterId, new Set());
              map.get(r.masterMeterId)!.add(r.mBusAddress);
              return map;
            }, new Map<number, Set<string>>());
    const existingBusinessCodes = new Set(
      (await this.masterMeters.find({ where: {}, select: ['businessCode'] }))
        .map((m) => m.businessCode)
        .concat((await this.subMeters.find({ where: {}, select: ['businessCode'] })).map((s) => s.businessCode))
        .filter((v): v is string => !!v),
    );
    const propertiesWithMasterMeter =
      meterType === MeterImportType.MASTER
        ? new Set(
            (await this.masterMeters.createQueryBuilder('m').select('m.property_id', 'propertyId').getRawMany<{ propertyId: number }>()).map(
              (r) => r.propertyId,
            ),
          )
        : new Set<number>();
    const propertiesClaimedInFile = new Set<number>();

    const validRows: ImportRow[] = [];
    const failedRecords: ImportFailedRecord[] = [];

    for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber++) {
      const row = sheet.getRow(rowNumber);
      const isBlank = !row.values || (Array.isArray(row.values) && (row.values as unknown[]).every((v) => v === null || v === undefined));
      if (isBlank) continue;

      const record: ImportRow = {};
      const rowIssues: Array<{ message: string; reasonType: ImportFailureReason }> = [];

      for (const col of columns) {
        const idx = fieldColumnIndex.get(col.internalField);
        const cellValue = idx !== undefined ? row.getCell(idx).value : null;
        if (col.internalField === 'installationDate') {
          const parsed = parseExcelDateCell(cellValue);
          if (!parsed.ok) {
            rowIssues.push({ message: `${col.displayLabel} is not a valid date`, reasonType: ImportFailureReason.OTHER });
            record[col.internalField] = cellValue !== null && cellValue !== undefined ? String(cellValue).trim() : null;
          } else {
            record[col.internalField] = parsed.value;
          }
        } else {
          record[col.internalField] = cellValue !== null && cellValue !== undefined ? String(cellValue).trim() : null;
        }
      }

      for (const col of columns.filter((c) => c.mandatory)) {
        if (!record[col.internalField]) {
          rowIssues.push({ message: `${col.displayLabel} is required`, reasonType: ImportFailureReason.MISSING_REQUIRED });
        }
      }

      if (record.status && !Object.values(MeterStatus).includes(record.status.toLowerCase())) {
        rowIssues.push({
          message: `Status "${record.status}" is invalid — must be one of: ${Object.values(MeterStatus).join(', ')}`,
          reasonType: ImportFailureReason.OTHER,
        });
      }

      for (const field of ['meterMake', 'meterModel'] as const) {
        const value = record[field];
        if (value && value.length > FREE_TEXT_MAX_LENGTH) {
          rowIssues.push({
            message: `${columnLabel(columns, field)} exceeds ${FREE_TEXT_MAX_LENGTH} characters`,
            reasonType: ImportFailureReason.OTHER,
          });
        }
      }

      const idField = meterType === MeterImportType.MASTER ? 'masterMeterId' : 'subMeterId';
      const uploadedCode: string | null = record[idField];
      if (uploadedCode && uploadedCode.length > BUSINESS_CODE_MAX_LENGTH) {
        rowIssues.push({
          message: `${columnLabel(columns, idField)} exceeds ${BUSINESS_CODE_MAX_LENGTH} characters`,
          reasonType: ImportFailureReason.OTHER,
        });
      }

      let resolvedCommunityId: number | undefined;
      if (record.community) {
        const community = await this.communities
          .createQueryBuilder('c')
          .where('c.name = :name OR c.code = :name', { name: record.community })
          .getOne();
        if (!community) rowIssues.push({ message: `Community "${record.community}" not found`, reasonType: ImportFailureReason.NOT_FOUND });
        else resolvedCommunityId = community.id;
      }

      if (record.property) {
        const property = await this.properties
          .createQueryBuilder('p')
          .leftJoinAndSelect('p.community', 'community')
          .where('p.name = :name OR p.code = :name', { name: record.property })
          .getOne();
        if (!property) {
          rowIssues.push({ message: `Property "${record.property}" not found`, reasonType: ImportFailureReason.NOT_FOUND });
        } else if (resolvedCommunityId !== undefined && property.community.id !== resolvedCommunityId) {
          rowIssues.push({
            message: `Property "${record.property}" does not belong to Community "${record.community}"`,
            reasonType: ImportFailureReason.MISMATCH,
          });
        } else {
          record._resolvedPropertyId = property.id;
        }
      }

      if (meterType === MeterImportType.MASTER && record._resolvedPropertyId !== undefined) {
        if (propertiesWithMasterMeter.has(record._resolvedPropertyId)) {
          rowIssues.push({
            message: `Property "${record.property}" already has a Master Meter`,
            reasonType: ImportFailureReason.DUPLICATE,
          });
        } else if (propertiesClaimedInFile.has(record._resolvedPropertyId)) {
          rowIssues.push({
            message: `Property "${record.property}" is claimed by more than one row in this file`,
            reasonType: ImportFailureReason.DUPLICATE,
          });
        } else {
          propertiesClaimedInFile.add(record._resolvedPropertyId);
        }
      }

      if (meterType === MeterImportType.SUB) {
        if (record.masterMeterId) {
          const master = await this.masterMeters
            .createQueryBuilder('m')
            .leftJoinAndSelect('m.property', 'property')
            .where('m.businessCode = :code', { code: record.masterMeterId })
            .getOne();
          if (!master) {
            rowIssues.push({ message: `Master Meter "${record.masterMeterId}" not found`, reasonType: ImportFailureReason.NOT_FOUND });
          } else if (record._resolvedPropertyId !== undefined && master.property.id !== record._resolvedPropertyId) {
            rowIssues.push({
              message: `Master Meter "${record.masterMeterId}" does not belong to Property "${record.property}"`,
              reasonType: ImportFailureReason.MISMATCH,
            });
          } else {
            record._resolvedMasterMeterId = master.id;
          }
        }
        // Registration and assignment are separate steps (same rule as POST sub-meters): the file's Unit column is read but NEVER used to put the meter on a unit — an imported sub
        // meter is created in stock, and put on a unit afterwards through the Meter Assignment workflow. The value is not dropped silently: it comes back in the import result
        // (and its audit row) as a notice on the imported row. Not a failure, so it no longer blocks the row (an unknown unit, or one that already has a meter, only matters to an assignment).
        if (record.unitNumber) {
          const unit = record._resolvedPropertyId
            ? await this.units.findOne({ where: { unitNumber: record.unitNumber, property: { id: record._resolvedPropertyId } } })
            : null;
          record._unitNotice = unit
            ? `Unit "${record.unitNumber}" was not assigned: the meter was registered in stock. Put it on the unit with the Meter Assignment workflow (Meter Operations).`
            : `Unit "${record.unitNumber}" was not found under Property "${record.property}" and was not assigned: the meter was registered in stock. Put it on a unit with the Meter Assignment workflow (Meter Operations).`;
        }
      }

      for (const [field, existingSet] of [
        ['serialNumber', existingSerialNumbers],
        ['dtuId', existingDtuIds],
      ] as const) {
        const value = record[field];
        if (!value) continue;
        const seenSet = seenInFile[field];
        if (seenSet.has(value)) {
          rowIssues.push({ message: `Duplicate ${columnLabel(columns, field)} "${value}" (also used by an earlier row in this file)`, reasonType: ImportFailureReason.DUPLICATE });
        } else if (existingSet.has(value)) {
          rowIssues.push({ message: `Duplicate ${columnLabel(columns, field)} "${value}" (already exists in the system)`, reasonType: ImportFailureReason.DUPLICATE });
        } else {
          seenSet.add(value);
        }
      }

      const mBusScopeId = meterType === MeterImportType.MASTER ? record._resolvedPropertyId : record._resolvedMasterMeterId;
      if (record.mBusAddress && mBusScopeId !== undefined) {
        const seenInScope = seenMBusAddressByScope.get(mBusScopeId);
        const existingInScope = existingMBusAddressByScope.get(mBusScopeId);
        if (seenInScope?.has(record.mBusAddress)) {
          rowIssues.push({
            message: `Duplicate ${columnLabel(columns, 'mBusAddress')} "${record.mBusAddress}" (also used by an earlier row in this file for the same ${meterType === MeterImportType.MASTER ? 'Property' : 'Master Meter'})`,
            reasonType: ImportFailureReason.DUPLICATE,
          });
        } else if (existingInScope?.has(record.mBusAddress)) {
          rowIssues.push({
            message: `Duplicate ${columnLabel(columns, 'mBusAddress')} "${record.mBusAddress}" (already used by another meter on the same ${meterType === MeterImportType.MASTER ? 'Property' : 'Master Meter'})`,
            reasonType: ImportFailureReason.DUPLICATE,
          });
        } else {
          if (!seenMBusAddressByScope.has(mBusScopeId)) seenMBusAddressByScope.set(mBusScopeId, new Set());
          seenMBusAddressByScope.get(mBusScopeId)!.add(record.mBusAddress);
        }
      }

      if (uploadedCode) {
        if (seenInFile.businessCode.has(uploadedCode)) {
          rowIssues.push({
            message: `Duplicate ${columnLabel(columns, idField)} "${uploadedCode}" (also used by an earlier row in this file)`,
            reasonType: ImportFailureReason.DUPLICATE,
          });
        } else if (existingBusinessCodes.has(uploadedCode)) {
          rowIssues.push({
            message: `Duplicate ${columnLabel(columns, idField)} "${uploadedCode}" (already exists in the system)`,
            reasonType: ImportFailureReason.DUPLICATE,
          });
        } else {
          seenInFile.businessCode.add(uploadedCode);
        }
      }

      if (rowIssues.length > 0) {
        failedRecords.push({
          rowNumber,
          reason: rowIssues.map((i) => i.message).join('; '),
          reasonType: rowIssues[0].reasonType,
          values: Object.fromEntries(columns.map((c) => [c.internalField, record[c.internalField] ?? null])),
        });
      } else {
        record._rowNumber = rowNumber;
        validRows.push(record);
      }
    }

    const totalRows = validRows.length + failedRecords.length;
    if (totalRows === 0) throw new BadRequestException('Uploaded file has no data rows');
    if (validRows.length === 0) {
      throw new BadRequestException(
        `No valid rows to import — all ${failedRecords.length} row(s) had errors: ${failedRecords.map((e) => `row ${e.rowNumber}: ${e.reason}`).join(' | ')}`,
      );
    }

    const { created, failed: commitFailures, notices } = await this.commitRows(meterType, validRows, actorId, columns);
    const allFailedRecords = [...failedRecords, ...commitFailures];
    const durationMs = Date.now() - startedAt;
    const duplicateRows = allFailedRecords.filter((r) => r.reasonType === ImportFailureReason.DUPLICATE).length;

    const summary: ImportSummary = {
      batchId,
      fileName,
      importType: meterType,
      totalRows,
      successfulRows: created.length,
      failedRows: allFailedRecords.length,
      skippedRows: 0, // Nothing is currently skipped independently of failing — see entities/import-result.types.ts.
      duplicateRows,
      warnings: notices.length, // non-blocking: the rows that were imported but whose Unit value was not used (see ImportWarningRecord); every other issue is still a hard failure
      durationMs,
      importedIds: created.map((c) => c.id),
      importedCodes: created.map((c) => c.businessCode).filter((v): v is string => !!v),
      failedRecords: allFailedRecords,
      warningRecords: notices,
    };

    await this.auditService.record({
      moduleName: AUDIT_MODULE.METER,
      entityId: created[0]?.id ?? 0,
      action: AUDIT_ACTION.IMPORT,
      oldValue: null,
      newValue: summary,
      performedBy: actorId,
    });
    return summary;
  }


  private async loadImportHistoryRows(fetchLimit: number) {
    const logs = await this.auditService.findByModule(AUDIT_MODULE.METER, [AUDIT_ACTION.IMPORT, AUDIT_ACTION.IMPORT_FAILED], fetchLimit);
    const performerIds = [...new Set(logs.map((l) => l.performedBy).filter((id): id is number => !!id))];
    const performers = performerIds.length
      ? await this.users.find({ where: performerIds.map((id) => ({ id })) })
      : [];
    const performerName = new Map(performers.map((u) => [u.id, `${u.firstName} ${u.lastName}`.trim()]));

    return logs.map((log) => {
      let summary: Partial<ImportSummary> & { error?: string } = {};
      try {
        summary = log.newValue ? JSON.parse(log.newValue) : {};
      } catch {
        summary = {};
      }
      const isRejected = log.action === AUDIT_ACTION.IMPORT_FAILED;
      return {
        id: log.id,
        batchId: summary.batchId ?? null,
        fileName: summary.fileName ?? null,
        importType: summary.importType ?? null,
        importedAt: log.createdAt,
        importedBy: log.performedBy ? performerName.get(log.performedBy) ?? `User #${log.performedBy}` : 'System',
        totalRows: summary.totalRows ?? 0,
        successfulRows: summary.successfulRows ?? 0,
        failedRows: summary.failedRows ?? 0,
        durationMs: summary.durationMs ?? 0,
        status: isRejected
          ? ('failed' as const)
          : (summary.failedRows ?? 0) > 0 && (summary.successfulRows ?? 0) === 0
            ? ('failed' as const)
            : (summary.failedRows ?? 0) > 0
              ? ('partial' as const)
              : ('success' as const),
      };
    });
  }

  async getImportHistory(limit = 50) {
    return this.loadImportHistoryRows(limit);
  }

  private static readonly IMPORT_HISTORY_SCAN_LIMIT = 500;

  private static readonly IMPORT_HISTORY_SORTABLE: ReadonlySet<string> = new Set(IMPORT_HISTORY_SORT_FIELDS);

  async getImportHistoryPage(filters: {
    type?: 'master_meter' | 'sub_meter';
    status?: 'success' | 'failed' | 'partial';
    page?: number;
    pageSize?: number;
    sortBy?: string;
    sortOrder?: SortOrder;
  }) {
    const page = filters.page && filters.page > 0 ? filters.page : 1;
    const pageSize = filters.pageSize && filters.pageSize > 0 ? Math.min(filters.pageSize, MAX_LIMIT) : DEFAULT_LIMIT;
    const sortBy = MeterService.IMPORT_HISTORY_SORTABLE.has(filters.sortBy ?? '') ? filters.sortBy! : 'importedAt';
    const sortOrder = filters.sortOrder ?? SORT_ORDER.DESC;

    const allRows = await this.loadImportHistoryRows(MeterService.IMPORT_HISTORY_SCAN_LIMIT);

    const filteredRows = allRows.filter((row) => {
      if (filters.type) {
        const rowType = row.importType === MeterImportType.MASTER ? 'master_meter' : row.importType === MeterImportType.SUB ? 'sub_meter' : null;
        if (rowType !== filters.type) return false;
      }
      if (filters.status && row.status !== filters.status) return false;
      return true;
    });

    const direction = sortOrder === SORT_ORDER.ASC ? 1 : -1;
    const sortedRows = [...filteredRows].sort((a, b) => {
      const aValue = a[sortBy as keyof typeof a];
      const bValue = b[sortBy as keyof typeof b];
      if (aValue == null && bValue == null) return 0;
      if (aValue == null) return 1;
      if (bValue == null) return -1;
      if (typeof aValue === 'number' && typeof bValue === 'number') return (aValue - bValue) * direction;
      return String(aValue).localeCompare(String(bValue)) * direction;
    });

    const total = sortedRows.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const start = (page - 1) * pageSize;
    const items = sortedRows.slice(start, start + pageSize);

    return {
      items,
      pagination: { page, limit: pageSize, total, totalPages },
    };
  }

  async getImportHistoryMetaFilters() {
    return {
      types: [
        { value: 'master_meter', label: MeterImportType.MASTER },
        { value: 'sub_meter', label: MeterImportType.SUB },
      ],
      statuses: [
        { value: 'success', label: 'Success' },
        { value: 'failed', label: 'Failed' },
        { value: 'partial', label: 'Partial' },
      ],
    };
  }


  async buildImportErrorReport(meterType: MeterImportType, failedRecords: ImportFailedRecord[], batchId?: string): Promise<Buffer> {
    const columns = (await this.getColumns(meterType)).filter((c) => c.enabled);
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Failed Records');
    const generatedAt = new Date().toISOString();
    sheet.columns = [
      { header: 'Row Number', key: '_rowNumber', width: 12 },
      ...columns.map((c) => ({ header: c.displayLabel, key: c.internalField, width: 22 })),
      { header: 'Reason Type', key: '_reasonType', width: 18 },
      { header: 'Failure Reason', key: '_reason', width: 50 },
      { header: 'Batch ID', key: '_batchId', width: 22 },
      { header: 'Generated At', key: '_generatedAt', width: 24 },
    ];
    sheet.getRow(1).font = { bold: true };
    for (const record of failedRecords) {
      const sanitizedValues = Object.fromEntries(
        Object.entries(record.values).map(([key, value]) => [key, sanitizeForExcel(value)]),
      );
      sheet.addRow({
        _rowNumber: record.rowNumber,
        ...sanitizedValues,
        _reasonType: record.reasonType,
        _reason: sanitizeForExcel(record.reason),
        _batchId: batchId ?? '',
        _generatedAt: generatedAt,
      });
    }
    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  async buildImportSuccessReport(meterType: MeterImportType, ids: number[]): Promise<Buffer> {
    const columns = (await this.getColumns(meterType)).filter((c) => c.enabled);
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Imported Records');
    sheet.columns = columns.map((c) => ({ header: c.displayLabel, key: c.internalField, width: 22 }));
    sheet.getRow(1).font = { bold: true };

    if (ids.length > 0) {
      const rows =
        meterType === MeterImportType.MASTER
          ? await this.buildMasterMeterExportRows({}, ids)
          : await this.buildSubMeterExportRows({}, ids);
      sheet.addRows(rows);
    }

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  private async commitRows(
    meterType: MeterImportType,
    rows: ImportRow[],
    actorId: number | undefined,
    columns: ColumnConfig[],
  ): Promise<{ created: Array<MasterMeter | SubMeter>; failed: ImportFailedRecord[]; notices: ImportWarningRecord[] }> {
    const created: Array<MasterMeter | SubMeter> = [];
    const failed: ImportFailedRecord[] = [];
    const notices: ImportWarningRecord[] = [];

    if (meterType === MeterImportType.MASTER) {
      for (const r of rows) {
        try {
          const saved = await this.dataSource.transaction(async (manager) => {
            const entity = manager.create(MasterMeter, {
              businessCode: r.masterMeterId,
              serialNumber: r.serialNumber ?? null,
              dtuId: r.dtuId ?? null,
              property: { id: r._resolvedPropertyId } as any,
              mBusAddress: r.mBusAddress ?? null,
              status: r.status?.toLowerCase?.() === 'inactive' ? MeterStatus.INACTIVE : MeterStatus.ACTIVE,
              meterMake: r.meterMake ?? null,
              meterModel: r.meterModel ?? null,
              installationDate: r.installationDate || null,
              createdByUser: actorId ? ({ id: actorId } as any) : null,
            });
            return manager.save(MasterMeter, entity);
          });
          created.push(saved);
        } catch (err) {
          failed.push(this.toCommitFailure(r, err, columns));
        }
      }
    } else {
      for (const r of rows) {
        try {
          const saved = await this.dataSource.transaction(async (manager) => {
            const entity = manager.create(SubMeter, {
              businessCode: r.subMeterId,
              serialNumber: r.serialNumber ?? null,
              masterMeter: { id: r._resolvedMasterMeterId } as any,
              property: { id: r._resolvedPropertyId } as any,
              // never from the file: an imported sub meter is registered in stock (no unit, no assignment) exactly like POST sub-meters; the Meter Assignment workflow puts it on a unit
              unit: null,
              mBusAddress: r.mBusAddress ?? null,
              status: r.status?.toLowerCase?.() === 'inactive' ? MeterStatus.INACTIVE : MeterStatus.ACTIVE,
              floor: r.floor ? Number(r.floor) : null,
              meterMake: r.meterMake ?? null,
              meterModel: r.meterModel ?? null,
              installationDate: r.installationDate || null,
              customerAccountNumber: r.customerAccountNumber ?? null,
              createdByUser: actorId ? ({ id: actorId } as any) : null,
            });
            return manager.save(SubMeter, entity);
          });
          created.push(saved);
          // the Unit the file named is reported back, not used (see the validation above): the row is imported, in stock, and this tells the user to assign it
          if (r._unitNotice) {
            notices.push({ rowNumber: r._rowNumber, meterCode: saved.businessCode ?? null, field: 'unitNumber', value: String(r.unitNumber), message: r._unitNotice });
          }
        } catch (err) {
          failed.push(this.toCommitFailure(r, err, columns));
        }
      }
    }
    return { created, failed, notices };
  }

  private static readonly COMMIT_DUPLICATE_INDEX_MESSAGES: Record<string, string> = {
    UQ_master_meters_serial_number: 'Serial Number is already used by another Master Meter',
    UQ_master_meters_dtu_id: 'DTU ID is already used by another Master Meter',
    UQ_master_meters_property_mbus: 'M-Bus Address is already used by another Master Meter on the same Property',
    UQ_master_meters_property_id: 'This Property already has a Master Meter',
    UQ_sub_meters_serial_number: 'Serial Number is already used by another Sub Meter',
    UQ_sub_meters_master_meter_mbus: 'M-Bus Address is already used by another Sub Meter on the same Master Meter',
  };

  private toCommitFailure(row: ImportRow, err: unknown, columns: ColumnConfig[]): ImportFailedRecord {
    const message = err instanceof Error ? err.message : 'Failed to save this record';
    const isDuplicateKey = /duplicate entry/i.test(message) || (err as { code?: string })?.code === MYSQL_ERROR_CODE.DUP_ENTRY;
    const violatedIndex = Object.keys(MeterService.COMMIT_DUPLICATE_INDEX_MESSAGES).find((indexName) => message.includes(indexName));
    const reason = violatedIndex
      ? `${MeterService.COMMIT_DUPLICATE_INDEX_MESSAGES[violatedIndex]} — created by another import running at the same time`
      : isDuplicateKey
        ? 'This record could not be saved because a matching record was created by another import at the same time'
        : `This record could not be saved: ${message}`;
    return {
      rowNumber: row._rowNumber,
      reason,
      reasonType: isDuplicateKey ? ImportFailureReason.DUPLICATE : ImportFailureReason.OTHER,
      values: Object.fromEntries(columns.map((c) => [c.internalField, row[c.internalField] ?? null])),
    };
  }

  private toDuplicateKeyException(err: unknown): Error {
    const message = err instanceof Error ? err.message : String(err);
    const isDuplicateKey = /duplicate entry/i.test(message) || (err as { code?: string })?.code === MYSQL_ERROR_CODE.DUP_ENTRY;
    if (!isDuplicateKey) return err instanceof Error ? err : new Error(message);

    const violatedIndex = Object.keys(MeterService.COMMIT_DUPLICATE_INDEX_MESSAGES).find((indexName) => message.includes(indexName));
    return new BadRequestException(violatedIndex ? MeterService.COMMIT_DUPLICATE_INDEX_MESSAGES[violatedIndex] : 'This record could not be saved because it duplicates an existing one');
  }


  private mapMasterMeterResponse(m: MasterMeter) {
    return {
      id: m.id,
      code: m.businessCode,
      serialNumber: m.serialNumber,
      dtuId: m.dtuId,
      propertyId: m.property?.id ?? null,
      propertyName: m.property?.name ?? null,
      communityName: m.property?.community?.name ?? null,
      mBusAddress: m.mBusAddress,
      status: m.status,
      meterMake: m.meterMake,
      meterModel: m.meterModel,
      installationDate: m.installationDate,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
    };
  }

  /** `current` is the assignment that is open now (MeterAssignmentService.currentBySubMeterIds): when the meter was mapped and commissioned. */
  private mapSubMeterResponse(s: SubMeter, current?: CurrentAssignmentSummary) {
    return {
      id: s.id,
      code: s.businessCode,
      serialNumber: s.serialNumber,
      masterMeterId: s.masterMeter?.id ?? null,
      masterMeterCode: s.masterMeter?.businessCode ?? null,
      propertyId: s.property?.id ?? null,
      propertyName: s.property?.name ?? null,
      communityName: s.property?.community?.name ?? null,
      unitId: s.unit?.id ?? null,
      unitNumber: s.unit?.unitNumber ?? null,
      assignedFrom: current?.effectiveFrom ?? null,
      commissionedOn: current?.commissionedOn ?? null,
      initialReading: current?.initialReading ?? null,
      commissioningStatus: !s.unit ? 'unmapped' : current?.commissionedOn ? 'commissioned' : 'not_commissioned',
      mBusAddress: s.mBusAddress,
      status: s.status,
      // where the meter stands (in stock / assigned / commissioned / inactive) and whether it may be deactivated — from the same rule the status route enforces
      lifecycle: subMeterLifecycle(s.status, { installed: !!s.unit || !!current, commissioned: !!current?.commissionedOn, unitNumber: s.unit?.unitNumber ?? null }),
      floor: s.floor,
      meterMake: s.meterMake,
      meterModel: s.meterModel,
      installationDate: s.installationDate,
      customerAccountNumber: s.customerAccountNumber,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    };
  }


  // Real unit numbers are zero-padded (AZC-T01-01 .. AZC-T01-25), so a plain lexicographic sort on
  // unitNumber already yields correct ascending numeric order — no natural-sort logic needed.
  private static readonly DAILY_READINGS_DEFAULT_SORT_BY = 'unit';
  private static readonly DAILY_READINGS_DEFAULT_SORT_ORDER = SORT_ORDER.ASC;

  // The sort fields are DAILY_READING_SQL_SORT_COLUMNS (real columns: a SQL ORDER BY reaches them) and DAILY_READING_COMPUTED_SORT_FIELDS (opening, consumption,
  // 30-day average, deviation % — derived per row from a separate reading-history lookup, so no ORDER BY can reach them: a request to sort by one is
  // satisfied by fetching every matching row, mapping all of them, sorting the mapped array, THEN paginating in memory — see the branch below). Both are
  // explicit allowlists (the DTO validates against them, and the code below re-checks): only a key in them ever reaches an ORDER BY or the in-memory
  // comparator, never a raw user-supplied identifier.

  async getDailyMeterReadings(query: DailyMeterReadingQueryDto) {
    // Range mode (e.g. a billing-cycle reading period) requires BOTH bounds — a lone startDate or
    // endDate falls back to single-date mode below rather than silently querying an open-ended
    // range. `asOfDate` is what the 30-day trailing history/comparison looks back FROM: the range's
    // end when ranging, otherwise the single date — either way it's the same "as of" semantics
    // getReadingHistoryByMeterId already had.
    const hasRange = !!query.startDate && !!query.endDate;
    const date = query.date ?? new Date().toISOString().slice(0, ISO_DATE_LENGTH);
    const asOfDate = hasRange ? query.endDate! : date;
    // a range (billing cycle) needs readings from BEFORE its first day too, or its early rows have no opening to measure from
    const historyRows = hasRange ? historyRowsFor(query.startDate, query.endDate) : READING_HISTORY_ROWS;
    const page = query.page && query.page > 0 ? query.page : 1;
    const limit = query.limit && query.limit > 0 ? Math.min(query.limit, MAX_LIMIT) : DEFAULT_LIMIT;

    if (query.validationStatus === 'missing') {
      return this.getMissingDailyReadings(query, hasRange ? null : date, page, limit);
    }

    // "All Validations" (validationStatus unset) is a genuine union of real submitted rows AND the
    // units that never reported at all — the latter previously only ever appeared when Missing was
    // explicitly selected, so the default/unfiltered view silently excluded every missing unit
    // (e.g. Crest Tower A showed only its 1 real reading, never the other 24 missing ones). Clean/
    // Anomaly stay scoped to real rows only — missing items have no meaningful clean/anomaly state.
    // A sourceFileId request is scoped to one ingested file's own readings — a closed, known set of
    // real rows with no "missing" concept to union in (a reading with no source file can never match
    // this filter, by definition), so it always takes the real-rows-only path below regardless of
    // validationStatus.
    const includeMissing = !query.validationStatus && !query.sourceFileId;

    const qb = this.meterReadings
      .createQueryBuilder('r')
      .leftJoinAndSelect('r.subMeter', 'subMeter')
      .leftJoinAndSelect('subMeter.masterMeter', 'masterMeter')
      .leftJoinAndSelect('r.propertyUnit', 'propertyUnit')
      .leftJoinAndSelect('r.property', 'property')
      .leftJoinAndSelect('r.community', 'community')
      .leftJoinAndSelect('r.reviewedByUser', 'reviewedBy')
      // which source the reading came from: only its label (not the source's configuration), and whether it came from an ingested file (the original SFTP ingestion)
      .leftJoin('r.source', 'readingSource')
      .addSelect(['readingSource.id', 'readingSource.code', 'readingSource.name'])
      .leftJoin('r.sourceFile', 'sourceFileRef')
      .addSelect(['sourceFileRef.id']);

    // Scoping by the file itself (via the real source_file_id FK) is strictly more precise than
    // requiring the caller to also know and pass the exact reading_date the file was ingested for —
    // so a sourceFileId request replaces the date gate entirely rather than requiring both.
    if (query.sourceFileId) {
      qb.where('r.source_file_id = :sourceFileId', { sourceFileId: query.sourceFileId });
    } else if (hasRange) {
      qb.where('r.readingDate BETWEEN :startDate AND :endDate', { startDate: query.startDate, endDate: query.endDate });
    } else {
      qb.where('r.readingDate = :date', { date });
    }

    // 'clean'/'anomaly' both map straight onto the real validation_status column now — previously
    // 'anomaly' was a hardcoded dead end (always returned empty) and 'clean' was never actually
    // applied as a WHERE clause at all (the branch above it just avoided the dead end/missing
    // branches, so a 'clean' request silently returned every row regardless of status).
    if (query.validationStatus === 'clean' || query.validationStatus === 'anomaly') {
      qb.andWhere('r.validationStatus = :validationStatus', {
        validationStatus: query.validationStatus === 'clean' ? ReadingValidationStatus.CLEAN : ReadingValidationStatus.ANOMALY,
      });
    }
    if (query.communityId) qb.andWhere('community.id = :communityId', { communityId: query.communityId });
    if (query.propertyId) qb.andWhere('property.id = :propertyId', { propertyId: query.propertyId });
    if (query.unitId) qb.andWhere('propertyUnit.id = :unitId', { unitId: query.unitId });
    if (query.approvalStatus) qb.andWhere('r.approvalStatus = :approvalStatus', { approvalStatus: query.approvalStatus });
    applySearch(qb, DAILY_READING_SEARCH_COLUMNS, query.search);

    // Default (no explicit sortBy at all) is Unit ascending — previously this fell straight through
    // to readingDate DESC, which is why the table's row order never matched the Unit column even
    // though clicking that header looked like it should sort by it (it silently did nothing, since
    // 'unit' wasn't in the sortable whitelist below at all until this same fix added it).
    // A sortBy the list does not have (the DTO rejects it with a 400; this is for a caller that skipped validation) counts as none.
    const requestedSortBy = isSortField(DAILY_READING_SQL_SORT_COLUMNS, query.sortBy) || (DAILY_READING_COMPUTED_SORT_FIELDS as readonly string[]).includes(query.sortBy ?? '') ? query.sortBy : undefined;
    const effectiveSortBy = requestedSortBy ?? MeterService.DAILY_READINGS_DEFAULT_SORT_BY;
    const effectiveSortOrder = requestedSortBy
      ? resolveSortDirection(query.sortOrder, SORT_ORDER.DESC)
      : (query.sortOrder ?? MeterService.DAILY_READINGS_DEFAULT_SORT_ORDER);
    const isComputedSort = (DAILY_READING_COMPUTED_SORT_FIELDS as readonly string[]).includes(effectiveSortBy);
    // A computed-field sort has no real column to ORDER BY, so skip the SQL-level ordering entirely
    // for that case (the in-memory sort below is the only thing that decides row order) — ordering
    // by an arbitrary fallback column here would be pure waste, not a correctness issue, but there's
    // no reason to ask the DB to do work this request throws away.
    if (!isComputedSort) {
      applySort(qb, DAILY_READING_SQL_SORT_COLUMNS, { sortBy: effectiveSortBy, sortOrder: effectiveSortOrder }, { key: MeterService.DAILY_READINGS_DEFAULT_SORT_BY, order: MeterService.DAILY_READINGS_DEFAULT_SORT_ORDER });
    }

    if (!includeMissing && isComputedSort) {
      // Sorting by a COMPUTED field (opening/consumption/30-day avg/deviation %) requires every
      // matching row's full history-derived value before any row can be correctly ordered — there is
      // no SQL ORDER BY that can reach these, so this fetches the FULL matching set (not just one
      // page), maps all of them, sorts the mapped array by the requested field, THEN paginates in
      // memory. This is the only way sorting by these columns is genuinely global across the whole
      // filtered result set rather than just the current page — same strategy the union-with-missing
      // path below already uses, just triggered by sort-key choice here instead of by missing-items
      // being in play. Deliberately scoped to ONLY the computed-sort case: the common sort keys
      // (unit/meterId/readingDate/readingValue/closingReading) keep using the cheap SQL-paginated
      // path above unchanged, so ordinary usage pays no extra cost for this fix.
      const allReadings = await qb.getMany();
      if (allReadings.length === 0) {
        return { items: [], pagination: { page, limit, total: 0, totalPages: 1 } };
      }

      const unitIds = allReadings.map((r) => r.propertyUnit?.id).filter((id): id is number => id != null);
      const [history, customersByUnit] = await Promise.all([
        this.getReadingHistoryByMeterId(allReadings.map((r) => r.meterId), asOfDate, historyRows),
        this.customerService.findByUnitIds(unitIds),
      ]);
      const allItems = allReadings.map((r) =>
        this.mapDailyReadingToItem(
          r,
          history.get(r.meterId) ?? [],
          r.propertyUnit?.id != null ? customersByUnit.get(r.propertyUnit.id) ?? [] : [],
        ),
      );

      const sortDir = effectiveSortOrder === SORT_ORDER.ASC ? 1 : -1;
      const sortKey = effectiveSortBy as 'openingReading' | 'consumption' | 'thirtyDayAvg' | 'deviationPercent';
      allItems.sort((a, b) => {
        // Nulls (e.g. a brand-new meter with no prior reading to compute consumption/deviation
        // from) always sort last regardless of direction — a real negative-infinity sentinel would
        // make "no data yet" look like "the most negative real value", which is wrong either way.
        const av = a[sortKey];
        const bv = b[sortKey];
        if (av === null && bv === null) return 0;
        if (av === null) return 1;
        if (bv === null) return -1;
        return (av - bv) * sortDir;
      });

      const total = allItems.length;
      const pageItems = allItems.slice((page - 1) * limit, (page - 1) * limit + limit);
      return {
        items: await this.withBillingFlags(pageItems),
        pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
      };
    }

    if (!includeMissing) {
      const [readings, total] = await qb.skip((page - 1) * limit).take(limit).getManyAndCount();
      const pagination = { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) };
      if (readings.length === 0) return { items: [], pagination };

      const unitIds = readings.map((r) => r.propertyUnit?.id).filter((id): id is number => id != null);
      const [history, customersByUnit] = await Promise.all([
        this.getReadingHistoryByMeterId(readings.map((r) => r.meterId), asOfDate, historyRows),
        this.customerService.findByUnitIds(unitIds),
      ]);

      return {
        items: await this.withBillingFlags(
          readings.map((r) =>
            this.mapDailyReadingToItem(
              r,
              history.get(r.meterId) ?? [],
              r.propertyUnit?.id != null ? customersByUnit.get(r.propertyUnit.id) ?? [] : [],
            ),
          ),
        ),
        pagination,
      };
    }

    // Union path: both queries run unpaginated (missing items never number more than the property's
    // real unit count, so this stays cheap), merged into one array, re-sorted, then paginated in
    // memory over the combined total — the two source tables have no single SQL query that could
    // page across both directly.
    const [readings, missingItems] = await Promise.all([
      qb.getMany(),
      this.findMissingReadingItems(query, hasRange ? null : date),
    ]);

    // getReadingHistoryByMeterId builds a SQL `IN (...)` list from these meter IDs — an empty list
    // there is invalid SQL (MySQL rejects `IN ()`), so it must never be called with zero ids. Unlike
    // the non-union branch above, `readings` here can legitimately be empty on its own (e.g. an
    // Approval Status filter that matches no real rows for this property) while `missingItems` still
    // has content, so this needs its own guard rather than reusing that branch's early return.
    const unitIds = readings.map((r) => r.propertyUnit?.id).filter((id): id is number => id != null);
    const [history, customersByUnit] = await Promise.all([
      readings.length > 0 ? this.getReadingHistoryByMeterId(readings.map((r) => r.meterId), asOfDate, historyRows) : Promise.resolve(new Map()),
      this.customerService.findByUnitIds(unitIds),
    ]);
    const readingItems = readings.map((r) =>
      this.mapDailyReadingToItem(
        r,
        history.get(r.meterId) ?? [],
        r.propertyUnit?.id != null ? customersByUnit.get(r.propertyUnit.id) ?? [] : [],
      ),
    );

    const combined = [...readingItems, ...missingItems];
    const sortDir = effectiveSortOrder === SORT_ORDER.ASC ? 1 : -1;
    // Mirrors DAILY_READING_SQL_SORT_COLUMNS' column choices, but against the mapped item's own fields —
    // the two source queries can't share one SQL ORDER BY, so this re-sort is what actually decides
    // the union's final row order (readingDate is still the tiebreak for unit/meterId sorts, and
    // meterId the tiebreak for readingDate, so ties never look arbitrarily shuffled). A missing item
    // has every computed field hardcoded null (findMissingReadingItems — there's nothing to compute
    // from), so for a computed-sort key those rows always collate to the end regardless of
    // direction, same null-last convention as the computed-sort branch above.
    const numericNullLastSortKeys = ['closingReading', 'openingReading', 'consumption', 'thirtyDayAvg', 'deviationPercent'] as const;
    combined.sort((a, b) => {
      const tieBreak = () => (a.readingDate ?? '').localeCompare(b.readingDate ?? '') || (a.meterId ?? '').localeCompare(b.meterId ?? '');

      // readingValue (the real SQL column name) and closingReading (the frontend's own name for
      // the same value) are the same field — both land here, same as DAILY_READING_SQL_SORT_COLUMNS' own
      // closingReading -> r.readingValue alias in the non-union path above. For these and the 4
      // genuinely-computed keys, nulls (missing items, or a meter with no prior reading to compute
      // from) always collate to the end regardless of direction — a sentinel like -Infinity would
      // make "no data" look like "the most negative real value" in descending order, which is wrong
      // either way, so null placement is handled explicitly rather than folded into the generic
      // numeric subtraction.
      const numericKey = effectiveSortBy === 'readingValue' ? 'closingReading' : effectiveSortBy;
      if ((numericNullLastSortKeys as readonly string[]).includes(numericKey)) {
        const key = numericKey as typeof numericNullLastSortKeys[number];
        const av = a[key];
        const bv = b[key];
        const primary = av === null && bv === null ? 0 : av === null ? 1 : bv === null ? -1 : (av - bv) * sortDir;
        return primary !== 0 ? primary : tieBreak();
      }

      let primary = 0;
      if (effectiveSortBy === 'unit') {
        primary = (a.unitNumber ?? '').localeCompare(b.unitNumber ?? '');
      } else if (effectiveSortBy === 'meterId') {
        primary = (a.meterId ?? '').localeCompare(b.meterId ?? '');
      } else {
        primary = (a.readingDate ?? '').localeCompare(b.readingDate ?? '');
      }
      return primary !== 0 ? primary * sortDir : tieBreak();
    });

    const total = combined.length;
    const pageItems = combined.slice((page - 1) * limit, (page - 1) * limit + limit);
    return {
      items: await this.withBillingFlags(pageItems),
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  /**
   * Marks, on the readings of ONE page, which ones are already part of a generated bill (`billed`, with the bill's reference): such a reading cannot be revoked, rejected or
   * corrected (the review endpoints refuse it), so the screen shows that instead of offering a button that can only fail. One read for the page; a missing-reading row
   * (no id) and a reading linked to no unit are never billed.
   */
  private async withBillingFlags<T extends { id: number | null; unitId: number | null; readingDate: string }>(items: T[]): Promise<Array<T & { billed: boolean; billReference: string | null }>> {
    const keys = items.filter((i): i is T & { id: number } => i.id !== null).map((i) => ({ id: i.id, unitId: i.unitId, readingDate: i.readingDate }));
    const billed = keys.length > 0 ? await findBilledReadings(this.dataSource.manager, keys) : new Map<number, BillingOfReading>();
    return items.map((item) => {
      const bill = item.id !== null ? billed.get(item.id) : undefined;
      return { ...item, billed: !!bill, billReference: bill?.billReference ?? null };
    });
  }

  /** Approve or revoke one or more Daily Meter Readings — the ONLY place in the backend that writes
   *  MeterReading.approvalStatus for a human review action (ingestion's own auto-approve-on-clean
   *  logic is the only other writer, and it never touches an already-persisted row). Confirmed
   *  real, previously-missing capability: the Daily Meter Readings screen's Approve/Revoke buttons
   *  only ever mutated client-side React state before this — approvalStatus in the database never
   *  changed, so Billing Readiness/Field Inspection (which both query this real column directly)
   *  kept seeing every "approved" anomaly as still pending, and the UI's own "Approved" badge
   *  silently reverted on refresh since nothing was ever actually persisted.
   *
   *  `approve: true` sets APPROVED (approvedAt/approvedBy stamped with the real actor); `approve:
   *  false` (Revoke) sets back to PENDING (approvedAt/approvedBy cleared — the enum has no separate
   *  "revoked" value, so reverting to the one other real state IS the revoke). A missing id is
   *  silently skipped (not an error) — bulk "Approve Selected" against a mixed/stale selection
   *  should apply to whichever rows still exist, not fail the whole batch for one that doesn't.
   *  `actorName` is a free-text label for approvedBy (varchar, matching ingestion's own 'SYSTEM'
   *  convention) — resolved from the real acting User's name/email, never guessed. */
  async setReadingApproval(
    dto: SetReadingApprovalDto,
    approve: boolean,
    actorId?: number,
  ): Promise<{ updated: number; skipped: number; blocked: ReadingReviewBlock[] }> {
    if (dto.readingIds.length === 0) return { updated: 0, skipped: 0, blocked: [] };

    const actorName = await this.reviewerName(actorId);
    const note = dto.note?.trim() || null;
    const action = approve ? REVIEW_ACTION.APPROVE : REVIEW_ACTION.REVOKE;

    return this.dataSource.transaction(async (manager) => {
      // The rows are locked and their state is read HERE, inside the transaction (see loadReviewState): two reviewers acting on the same reading at the same moment are
      // serialised, and the second one sees what the first did instead of overwriting it.
      const { readings, missing, unitIds, billing } = await this.loadReviewState(manager, dto.readingIds);
      if (readings.length === 0) return { updated: 0, skipped: missing, blocked: [] };

      const blocked: ReadingReviewBlock[] = [];
      let updated = 0;
      let unchanged = 0;
      const now = new Date();
      for (const reading of readings) {
        // Every transition is decided by the one rule set (meter-reading-review.rules.ts): a reading already in the state asked for is NOT written (re-approving would overwrite
        // WHO approved it and WHEN — a clean reading the system approved at ingestion would lose that — and each duplicate click or second reviewer would add an audit row for a
        // change that never happened), a rejected reading cannot be approved directly, and a billed reading cannot be revoked or reopened.
        const verdict = decideReview(action, {
          status: reading.approvalStatus,
          hasValue: reading.readingValue !== null && reading.readingValue !== undefined,
          hasUnit: unitIds.get(reading.id) != null,
          billing: billing.get(reading.id) ?? null,
          hasReason: !!note,
        });
        if (verdict.kind === 'unchanged') {
          unchanged += 1;
          continue;
        }
        if (verdict.kind === 'blocked') {
          blocked.push({ id: reading.id, code: verdict.code, reason: verdict.reason });
          continue;
        }

        const oldValue = this.reviewSnapshot(reading);
        const approved = verdict.to === ReadingApprovalStatus.APPROVED;
        reading.approvalStatus = verdict.to;
        reading.approvedAt = approved ? now : null;
        reading.approvedBy = approved ? actorName : null;
        this.stampReview(reading, actorId, now, note);
        await manager.save(MeterReading, reading);
        await this.auditService.record(
          {
            moduleName: AUDIT_MODULE.METER_READING,
            entityId: reading.id,
            action: verdict.audit,
            oldValue,
            newValue: this.reviewSnapshot(reading),
            performedBy: actorId ?? null,
          },
          manager,
        );
        updated += 1;
      }

      return { updated, skipped: missing + unchanged, blocked };
    });
  }

  /** A reviewer decides the readings are wrong. The reading stays on file (nothing is deleted), is not "accepted", and keeps holding billing readiness
   *  back until it is corrected and approved. A reason is mandatory and is kept with who and when. A reading that is already rejected is left exactly as it is (its first
   *  reviewer, time and reason stay), and a reading that is part of a generated bill is refused — both are reported, never silently skipped or applied. */
  async rejectReadings(dto: RejectReadingsDto, actorId?: number): Promise<{ updated: number; skipped: number; blocked: ReadingReviewBlock[] }> {
    const reason = dto.reason.trim();
    return this.dataSource.transaction(async (manager) => {
      const { readings, missing, unitIds, billing } = await this.loadReviewState(manager, dto.readingIds);
      const blocked: ReadingReviewBlock[] = [];
      let updated = 0;
      let unchanged = 0;
      const now = new Date();
      for (const reading of readings) {
        const verdict = decideReview(REVIEW_ACTION.REJECT, {
          status: reading.approvalStatus,
          hasValue: reading.readingValue !== null && reading.readingValue !== undefined,
          hasUnit: unitIds.get(reading.id) != null,
          billing: billing.get(reading.id) ?? null,
          hasReason: true,
        });
        if (verdict.kind === 'unchanged') {
          unchanged += 1;
          continue;
        }
        if (verdict.kind === 'blocked') {
          blocked.push({ id: reading.id, code: verdict.code, reason: verdict.reason });
          continue;
        }
        const oldValue = this.reviewSnapshot(reading);
        reading.approvalStatus = verdict.to;
        reading.approvedAt = null;
        reading.approvedBy = null;
        this.stampReview(reading, actorId, now, reason);
        await manager.save(MeterReading, reading);
        await this.auditService.record(
          { moduleName: AUDIT_MODULE.METER_READING, entityId: reading.id, action: verdict.audit, oldValue, newValue: this.reviewSnapshot(reading), performedBy: actorId ?? null },
          manager,
        );
        updated += 1;
      }
      return { updated, skipped: missing + unchanged, blocked };
    });
  }

  /** Corrects ONE reading's value. The value as received is kept (`originalReadingValue`, set the first time only); the reading goes back to pending, so it
   *  is approved as a separate, deliberate step — this is also the way a REJECTED reading becomes eligible for approval again. Who, when and why are recorded on the reading
   *  and in the audit trail. A reading that is part of a generated bill is refused with a business error (409): an issued invoice is never changed through a reading, a billing
   *  adjustment is. A pending reading that already holds the corrected value is returned as it is (nothing is rewritten, so the first reviewer and time stay). */
  async correctReading(id: number, dto: CorrectReadingDto, actorId?: number): Promise<{ id: number; readingValue: number; originalReadingValue: number | null; approvalStatus: string }> {
    const reason = dto.reason.trim();
    return this.dataSource.transaction(async (manager) => {
      const { readings, unitIds, billing } = await this.loadReviewState(manager, [id]);
      const reading = readings[0];
      if (!reading) throw new NotFoundException('Meter reading not found');

      const corrected = formatReadingValue(dto.value);
      const verdict = decideReview(REVIEW_ACTION.CORRECT, {
        status: reading.approvalStatus,
        hasValue: reading.readingValue !== null && reading.readingValue !== undefined,
        hasUnit: unitIds.get(reading.id) != null,
        billing: billing.get(reading.id) ?? null,
        hasReason: true,
        sameValue: reading.readingValue !== null && reading.readingValue !== undefined && Number(reading.readingValue) === Number(corrected),
      });
      if (verdict.kind === 'blocked') throw new ConflictException(verdict.reason);

      if (verdict.kind === 'apply') {
        const oldValue = this.reviewSnapshot(reading);
        if (reading.originalReadingValue === null || reading.originalReadingValue === undefined) {
          reading.originalReadingValue = reading.readingValue ?? null; // as received (NULL when it arrived with no usable value)
        }
        reading.readingValue = corrected;
        reading.approvalStatus = verdict.to;
        reading.approvedAt = null;
        reading.approvedBy = null;
        this.stampReview(reading, actorId, new Date(), reason);
        await manager.save(MeterReading, reading);
        await this.auditService.record(
          { moduleName: AUDIT_MODULE.METER_READING, entityId: reading.id, action: verdict.audit, oldValue, newValue: this.reviewSnapshot(reading), performedBy: actorId ?? null },
          manager,
        );
      }
      return {
        id: reading.id,
        readingValue: Number(reading.readingValue),
        originalReadingValue: reading.originalReadingValue === null || reading.originalReadingValue === undefined ? null : Number(reading.originalReadingValue),
        approvalStatus: reading.approvalStatus,
      };
    });
  }

  /**
   * The state a review decision is made from, read INSIDE the caller's transaction: the readings locked FOR UPDATE (in id order, so two bulk requests can never lock each other
   * in a cycle), the unit each is linked to, and the generated bill each is part of, if any.
   *
   * The locking query joins nothing — a join would lock the unit rows too — so the unit link is a second, plain read of the rows this transaction now holds. The bills are read
   * without a lock: the reading locks are what serialise reviewers, and this code never changes a bill.
   */
  private async loadReviewState(manager: EntityManager, requestedIds: number[]) {
    const ids = [...new Set(requestedIds)].sort((a, b) => a - b);
    const readings = await manager.find(MeterReading, { where: { id: In(ids) }, order: { id: SORT_ORDER.ASC }, lock: { mode: LOCK_MODE.PESSIMISTIC_WRITE } });
    const missing = ids.length - readings.length;
    const unitIds = new Map<number, number | null>();
    if (readings.length === 0) return { readings, missing, unitIds, billing: new Map<number, BillingOfReading>() };

    const links = await manager
      .createQueryBuilder(MeterReading, 'r')
      .select('r.id', 'id')
      .addSelect('r.unit_id', 'unitId')
      .where('r.id IN (:...ids)', { ids: readings.map((r) => r.id) })
      .getRawMany<{ id: number | string; unitId: number | string | null }>();
    for (const link of links) unitIds.set(Number(link.id), link.unitId === null || link.unitId === undefined ? null : Number(link.unitId));

    const billing = await findBilledReadings(
      manager,
      readings.map((r) => ({ id: r.id, unitId: unitIds.get(r.id) ?? null, readingDate: r.readingDate })),
    );
    return { readings, missing, unitIds, billing };
  }

  /** The reviewer's display name (kept in the free-text `approved_by` the existing screens show); the real reference is `reviewed_by_id`. */
  private async reviewerName(actorId?: number): Promise<string | null> {
    const actor = actorId ? await this.users.findOne({ where: { id: actorId }, select: ['id', 'firstName', 'lastName', 'email'] }) : null;
    return actor ? (`${actor.firstName ?? ''} ${actor.lastName ?? ''}`.trim() || actor.email) : null;
  }

  /** Who reviewed, when, and the note (a decision without a new note keeps the previous one: the audit trail has every one). */
  private stampReview(reading: MeterReading, actorId: number | undefined, at: Date, note: string | null): void {
    reading.reviewedByUser = actorId ? ({ id: actorId } as User) : null;
    reading.reviewedAt = at;
    if (note) reading.reviewNote = note.slice(0, 500);
  }

  private reviewSnapshot(reading: MeterReading) {
    return {
      id: reading.id,
      readingValue: reading.readingValue ?? null,
      originalReadingValue: reading.originalReadingValue ?? null,
      approvalStatus: reading.approvalStatus,
      approvedAt: reading.approvedAt ?? null,
      approvedBy: reading.approvedBy ?? null,
      reviewNote: reading.reviewNote ?? null,
      reviewedAt: reading.reviewedAt ?? null,
    };
  }

  async getDailyMeterReadingsFilterMetadata() {
    const [communities, properties, units] = await Promise.all([
      this.communities.find({ select: ['id', 'name'], order: { name: SORT_ORDER.ASC } }),
      this.properties.find({ select: ['id', 'name'], relations: ['community'], order: { name: SORT_ORDER.ASC } }),
      this.units.find({ select: ['id', 'unitNumber'], relations: ['property'], order: { unitNumber: SORT_ORDER.ASC } }),
    ]);

    return {
      communities: communities.map((c) => ({ id: c.id, name: c.name })),
      properties: properties.map((p) => ({ id: p.id, name: p.name, communityId: p.community?.id ?? null })),
      units: units.map((u) => ({ id: u.id, unitNumber: u.unitNumber, propertyId: u.property?.id ?? null })),
      validationStatuses: [
        { value: 'clean', label: 'Clean' },
        { value: 'anomaly', label: 'Anomaly' },
        { value: 'missing', label: 'Missing' },
      ],
    };
  }

  async getDailyMeterReadingsSummary(date: string, communityId?: number, propertyId?: number) {
    // Expected = the unit sub meters that were measuring a unit on `date` (expected-sub-meters.ts: assignment windows, never the meter's status alone); missing = those of them
    // with no reading that day. It is the SAME definition the Reading List's Missing rows use, so the card and the list always agree.
    const expectedScope = () => {
      const qb = this.subMeters
        .createQueryBuilder('s')
        .innerJoin('s.property', 'property')
        .innerJoin('property.community', 'community')
        .where(expectedSubMeterCondition('s'), expectedParams({ start: date, end: date }));
      if (communityId) qb.andWhere('community.id = :communityId', { communityId });
      if (propertyId) qb.andWhere('property.id = :propertyId', { propertyId });
      return qb;
    };
    const [metersExpected, metersMissing] = await Promise.all([expectedScope().getCount(), expectedScope().andWhere(noReadingCondition('s')).getCount()]);

    const receivedQb = this.meterReadings
      .createQueryBuilder('r')
      .leftJoin('r.property', 'property')
      .leftJoin('r.community', 'community')
      .where('r.readingDate = :date', { date });
    if (communityId) receivedQb.andWhere('community.id = :communityId', { communityId });
    if (propertyId) receivedQb.andWhere('property.id = :propertyId', { propertyId });
    const metersReceived = await receivedQb.getCount();

    const validQb = this.meterReadings
      .createQueryBuilder('r')
      .leftJoin('r.property', 'property')
      .leftJoin('r.community', 'community')
      .where('r.readingDate = :date', { date })
      .andWhere("r.validation_status = 'clean'");
    if (communityId) validQb.andWhere('community.id = :communityId', { communityId });
    if (propertyId) validQb.andWhere('property.id = :propertyId', { propertyId });
    const validReadings = await validQb.getCount();

    // "Pending review" means still WAITING for a decision: an anomaly a reviewer already accepted (approved) or rejected is decided. Counting every anomaly of the day kept
    // "Anomalies Pending Review" high after the work was done (and it can never reach zero once an anomaly was accepted). The decided ones are in approved / rejected below.
    const anomalyQb = this.meterReadings
      .createQueryBuilder('r')
      .leftJoin('r.property', 'property')
      .leftJoin('r.community', 'community')
      .select('r.anomaly_severity', 'severity')
      .addSelect('COUNT(*)', 'count')
      .where('r.reading_date = :date', { date })
      .andWhere("r.validation_status = 'anomaly'")
      .andWhere("r.approval_status = 'pending'");
    if (communityId) anomalyQb.andWhere('community.id = :communityId', { communityId });
    if (propertyId) anomalyQb.andWhere('property.id = :propertyId', { propertyId });
    const anomalyRows = await anomalyQb.groupBy('r.anomaly_severity').getRawMany<{ severity: string | null; count: string }>();

    const severityBreakdown = { critical: 0, high: 0, medium: 0, low: 0 };
    let anomaliesPending = 0;
    for (const row of anomalyRows) {
      const count = Number(row.count);
      anomaliesPending += count; // an anomaly with no severity recorded is still an anomaly waiting for review
      const severity = row.severity as keyof typeof severityBreakdown;
      if (severity in severityBreakdown) severityBreakdown[severity] = count;
    }

    // Where the day's readings stand in review (one row per approval status), counted here so the dashboard shows the server's numbers rather than recounting a page.
    const reviewQb = this.meterReadings
      .createQueryBuilder('r')
      .leftJoin('r.property', 'property')
      .leftJoin('r.community', 'community')
      .select('r.approval_status', 'status')
      .addSelect('COUNT(*)', 'count')
      .where('r.reading_date = :date', { date });
    if (communityId) reviewQb.andWhere('community.id = :communityId', { communityId });
    if (propertyId) reviewQb.andWhere('property.id = :propertyId', { propertyId });
    const reviewRows = await reviewQb.groupBy('r.approval_status').getRawMany<{ status: string; count: string }>();
    const reviewCounts = { pending: 0, approved: 0, rejected: 0 };
    for (const row of reviewRows) {
      if (row.status in reviewCounts) reviewCounts[row.status as keyof typeof reviewCounts] = Number(row.count);
    }

    // `dataQualityPct` here has always meant coverage (the share of expected meters that reported) — not a measure of the
    // CONTENT quality of readings that did arrive. That's a different, already-named concept on the
    // sibling getPropertyReadingSummary response (`dataQualityPct` there = valid/received). Two
    // response types using the identical field name for two different denominators is a confirmed,
    // real naming collision — a consumer reading both would reasonably assume comparability and get
    // wrong numbers. Fixed additively rather than by renaming/repurposing the existing field: grep
    // confirms zero current frontend consumers read `summary.dataQualityPct` by name today, but
    // renaming it outright would still be a breaking change for any OTHER caller of this public
    // response shape that isn't visible from this repo. `coveragePct` is the new, unambiguously-named
    // field the Reading Coverage % dashboard card should read instead — same calculation,
    // unambiguous name, old field left fully intact.
    // coverage = expected meters that DID report / expected meters (it used to be received rows / expected, which a reading from a meter outside the expected set — an unmapped
    // meter, one removed that day — could push above what the expected meters actually delivered)
    const dataQualityPct = metersExpected > 0 ? Number((((metersExpected - metersMissing) / metersExpected) * 100).toFixed(2)) : 0;
    const coveragePct = dataQualityPct;

    return {
      date, metersExpected, metersReceived, metersMissing, dataQualityPct, coveragePct,
      validReadings, anomaliesPending, anomaliesBySeverity: severityBreakdown,
      // review status of the readings that arrived: pendingReview + approved + rejected = metersReceived (same date, same community/property scope)
      pendingReview: reviewCounts.pending, approved: reviewCounts.approved, rejected: reviewCounts.rejected,
    };
  }


  async getPropertyReadingSummary(date: string, communityId?: number) {
    const expectedQb = this.masterMeters
      .createQueryBuilder('m')
      .innerJoin('m.property', 'property')
      .innerJoin('property.community', 'community')
      .select('property.id', 'propertyId')
      .addSelect('property.name', 'property')
      .addSelect('community.name', 'community')
      .addSelect('m.dtu_id', 'dtuId');
    if (communityId) expectedQb.andWhere('community.id = :communityId', { communityId });

    // All 6 queries below are independent, read-only SELECTs against the same tables/date — none
    // reads a value the others compute, so running them concurrently (rather than one-by-one,
    // sequentially blocking on each `await`) changes nothing about correctness or result shape, only
    // wall-clock time. No transaction/write is involved anywhere in this method.
    // expected / missing use the one definition of expected-sub-meters.ts: the unit sub meters measuring a unit on `date` (never a master meter, an in-stock or unassigned
    // meter, or one whose assignment had ended), and of those the ones with no reading that day
    const expectedOnDate = expectedParams({ start: date, end: date });
    const [properties, expectedCountRows, receivedRows, validRows, anomalyRows, reviewRows, missingRows] = await Promise.all([
      expectedQb.getRawMany<{ propertyId: number; property: string; community: string; dtuId: string | null }>(),
      this.subMeters
        .createQueryBuilder('s')
        .innerJoin('s.property', 'property')
        .select('property.id', 'propertyId')
        .addSelect('COUNT(*)', 'count')
        .where(expectedSubMeterCondition('s'), expectedOnDate)
        .groupBy('property.id')
        .getRawMany<{ propertyId: number; count: string }>(),
      this.meterReadings
        .createQueryBuilder('r')
        .innerJoin('r.property', 'property')
        .select('property.id', 'propertyId')
        .addSelect('COUNT(*)', 'count')
        .where('r.reading_date = :date', { date })
        .groupBy('property.id')
        .getRawMany<{ propertyId: number; count: string }>(),
      this.meterReadings
        .createQueryBuilder('r')
        .innerJoin('r.property', 'property')
        .select('property.id', 'propertyId')
        .addSelect('COUNT(*)', 'count')
        .where('r.reading_date = :date', { date })
        .andWhere("r.validation_status = 'clean'")
        .groupBy('property.id')
        .getRawMany<{ propertyId: number; count: string }>(),
      this.meterReadings
        .createQueryBuilder('r')
        .innerJoin('r.property', 'property')
        .select('property.id', 'propertyId')
        .addSelect('r.anomaly_severity', 'severity')
        .addSelect('r.approval_status', 'approvalStatus')
        .addSelect('COUNT(*)', 'count')
        .where('r.reading_date = :date', { date })
        .andWhere("r.validation_status = 'anomaly'")
        .groupBy('property.id')
        .addGroupBy('r.anomaly_severity')
        .addGroupBy('r.approval_status')
        .getRawMany<{ propertyId: number; severity: string | null; approvalStatus: string; count: string }>(),
      // where the property's readings stand in review: one row per property and approval status
      this.meterReadings
        .createQueryBuilder('r')
        .innerJoin('r.property', 'property')
        .select('property.id', 'propertyId')
        .addSelect('r.approval_status', 'status')
        .addSelect('COUNT(*)', 'count')
        .where('r.reading_date = :date', { date })
        .groupBy('property.id')
        .addGroupBy('r.approval_status')
        .getRawMany<{ propertyId: number; status: string; count: string }>(),
      // the expected meters of each property that sent nothing that day — the exact set the Reading List shows as Missing rows
      this.subMeters
        .createQueryBuilder('s')
        .innerJoin('s.property', 'property')
        .select('property.id', 'propertyId')
        .addSelect('COUNT(*)', 'count')
        .where(expectedSubMeterCondition('s'), expectedOnDate)
        .andWhere(noReadingCondition('s'))
        .groupBy('property.id')
        .getRawMany<{ propertyId: number; count: string }>(),
    ]);
    const expectedByProperty = new Map(expectedCountRows.map((r) => [r.propertyId, Number(r.count)]));
    const missingByProperty = new Map(missingRows.map((r) => [r.propertyId, Number(r.count)]));
    const receivedByProperty = new Map(receivedRows.map((r) => [r.propertyId, Number(r.count)]));
    const validByProperty = new Map(validRows.map((r) => [r.propertyId, Number(r.count)]));
    // every anomaly of the day by severity (the data-quality picture), and how many of them still wait for a decision (what needs attention)
    const anomaliesByProperty = new Map<number, { critical: number; high: number; medium: number; low: number; pending: number }>();
    for (const row of anomalyRows) {
      const entry = anomaliesByProperty.get(row.propertyId) ?? { critical: 0, high: 0, medium: 0, low: 0, pending: 0 };
      const count = Number(row.count);
      const severity = row.severity;
      if (severity === 'critical' || severity === 'high' || severity === 'medium' || severity === 'low') entry[severity] += count;
      if (row.approvalStatus === 'pending') entry.pending += count;
      anomaliesByProperty.set(row.propertyId, entry);
    }
    const reviewByProperty = new Map<number, { pending: number; approved: number; rejected: number }>();
    for (const row of reviewRows) {
      const entry = reviewByProperty.get(row.propertyId) ?? { pending: 0, approved: 0, rejected: 0 };
      if (row.status === 'pending' || row.status === 'approved' || row.status === 'rejected') entry[row.status] += Number(row.count);
      reviewByProperty.set(row.propertyId, entry);
    }

    // ONE row per property: the expected / received / review counts here are the property's own, so a property with several master meters (DTUs) must not be listed once per
    // meter — it would appear several times with the same totals. Its DTU ids are joined into the one row instead (a single DTU reads exactly as before).
    const uniqueProperties = new Map<number, { propertyId: number; property: string; community: string; dtuIds: string[] }>();
    for (const p of properties) {
      const entry = uniqueProperties.get(p.propertyId) ?? { propertyId: p.propertyId, property: p.property, community: p.community, dtuIds: [] };
      if (p.dtuId && !entry.dtuIds.includes(p.dtuId)) entry.dtuIds.push(p.dtuId);
      uniqueProperties.set(p.propertyId, entry);
    }

    return [...uniqueProperties.values()].map((p) => {
      const expected = expectedByProperty.get(p.propertyId) ?? 0;
      const received = receivedByProperty.get(p.propertyId) ?? 0;
      const valid = validByProperty.get(p.propertyId) ?? 0;
      const anomalies = anomaliesByProperty.get(p.propertyId) ?? { critical: 0, high: 0, medium: 0, low: 0, pending: 0 };
      const review = reviewByProperty.get(p.propertyId) ?? { pending: 0, approved: 0, rejected: 0 };
      return {
        propertyId: p.propertyId,
        property: p.property,
        community: p.community,
        dtuId: p.dtuIds.length > 0 ? p.dtuIds.join(', ') : null,
        expected,
        received,
        // expected meters that sent nothing for the date — the same definition as the dashboard's "Meters Missing" and the Reading List's Missing rows
        missing: missingByProperty.get(p.propertyId) ?? 0,
        valid,
        dataQualityPct: received > 0 ? Number(((valid / received) * 100).toFixed(2)) : 0,
        criticalAnomalies: anomalies.critical,
        highAnomalies: anomalies.high,
        mediumAnomalies: anomalies.medium,
        lowAnomalies: anomalies.low,
        // anomalies still waiting for a reviewer's decision (an accepted or rejected anomaly is decided)
        pendingAnomalies: anomalies.pending,
        // review status of the readings that arrived: pending + approved + rejected = received
        pending: review.pending,
        approved: review.approved,
        rejected: review.rejected,
      };
    });
  }

  async getAnomaliesByCommunity(date: string) {
    const communities = await this.communities.find({ select: ['id', 'name'], order: { name: SORT_ORDER.ASC } });

    const rows = await this.meterReadings
      .createQueryBuilder('r')
      .innerJoin('r.community', 'community')
      .select('community.id', 'communityId')
      .addSelect('r.anomaly_severity', 'severity')
      .addSelect('COUNT(*)', 'count')
      .where('r.reading_date = :date', { date })
      .andWhere("r.validation_status = 'anomaly'")
      .groupBy('community.id')
      .addGroupBy('r.anomaly_severity')
      .getRawMany<{ communityId: number; severity: string; count: string }>();

    const countsByCommunity = new Map<number, { critical: number; high: number; medium: number; low: number }>();
    for (const row of rows) {
      const entry = countsByCommunity.get(row.communityId) ?? { critical: 0, high: 0, medium: 0, low: 0 };
      const severity = row.severity as 'critical' | 'high' | 'medium' | 'low' | null;
      if (severity && severity in entry) entry[severity] = Number(row.count);
      countsByCommunity.set(row.communityId, entry);
    }

    return communities.map((c) => ({
      communityId: c.id,
      community: c.name,
      ...(countsByCommunity.get(c.id) ?? { critical: 0, high: 0, medium: 0, low: 0 }),
    }));
  }

  /** Valid/anomaly/missing reading counts rolled up to community level, for one calendar date —
   *  powers the SFTP Monitor "Reading Status by Community" chart (previously hardcoded to an empty
   *  array; see SftpMonitorShell.tsx).
   *
   *  `valid`/`anomaly` are the meter_readings rows of the date with that validation_status, grouped
   *  by community. `missing` is the EXPECTED meters of the community that sent nothing that day —
   *  the unit sub meters measuring a unit on that date (expected-sub-meters.ts: assignment windows,
   *  never an in-stock, unassigned or retired meter, never a master meter) with no reading dated that
   *  day — counted by the same definition as getDailyMeterReadingsSummary's `metersMissing`,
   *  getPropertyReadingSummary's `missing` and the Reading List's Missing rows, so the chart, the
   *  cards and the list always agree. (It used to be `max(0, expected - received)` over every meter
   *  with a business code, which counted meters that were never installed and let a reading from a
   *  meter outside the expected set hide a missing one.) */
  async getReadingStatusByCommunity(date: string) {
    // 4 independent, read-only SELECTs — none depends on another's result, no transaction/write
    // involved — so running them concurrently only changes wall-clock time, never correctness or
    // result shape. Same reasoning as getPropertyReadingSummary's own parallelization above.
    const expectedOnDate = expectedParams({ start: date, end: date });
    const [communities, validRows, anomalyRows, missingRows] = await Promise.all([
      this.communities.find({ select: ['id', 'name'], order: { name: SORT_ORDER.ASC } }),
      this.meterReadings
        .createQueryBuilder('r')
        .innerJoin('r.community', 'community')
        .select('community.id', 'communityId')
        .addSelect('COUNT(*)', 'count')
        .where('r.reading_date = :date', { date })
        .andWhere("r.validation_status = 'clean'")
        .groupBy('community.id')
        .getRawMany<{ communityId: number; count: string }>(),
      this.meterReadings
        .createQueryBuilder('r')
        .innerJoin('r.community', 'community')
        .select('community.id', 'communityId')
        .addSelect('COUNT(*)', 'count')
        .where('r.reading_date = :date', { date })
        .andWhere("r.validation_status = 'anomaly'")
        .groupBy('community.id')
        .getRawMany<{ communityId: number; count: string }>(),
      this.subMeters
        .createQueryBuilder('s')
        .innerJoin('s.property', 'property')
        .innerJoin('property.community', 'community')
        .select('community.id', 'communityId')
        .addSelect('COUNT(*)', 'count')
        .where(expectedSubMeterCondition('s'), expectedOnDate)
        .andWhere(noReadingCondition('s'))
        .groupBy('community.id')
        .getRawMany<{ communityId: number; count: string }>(),
    ]);
    const validByCommunity = new Map(validRows.map((r) => [r.communityId, Number(r.count)]));
    const anomalyByCommunity = new Map(anomalyRows.map((r) => [r.communityId, Number(r.count)]));
    const missingByCommunity = new Map(missingRows.map((r) => [r.communityId, Number(r.count)]));

    return communities.map((c) => ({
      communityId: c.id,
      community: c.name,
      valid: validByCommunity.get(c.id) ?? 0,
      anomaly: anomalyByCommunity.get(c.id) ?? 0,
      missing: missingByCommunity.get(c.id) ?? 0,
    }));
  }

  /** Received-vs-missing reading counts, one point per calendar day in [startDate, endDate] —
   *  powers the Daily Meter Reading Dashboard's trend chart.
   *
   *  `expected` and `missing` are worked out FOR EACH DAY by the one definition of expected-sub-meters.ts:
   *  `expected` = the unit sub meters that were measuring a unit that day (an assignment covers it —
   *  so a meter that was replaced is still counted on the days before its replacement, one that was
   *  fitted later is not counted before it was, and a meter in stock, unassigned or retired is never
   *  counted), `missing` = those of them with no reading dated that day. It used to be ONE live count
   *  applied to every day of the range, which counted meters that did not exist on the earlier days
   *  and forgot the ones that had since been retired. `received` is every reading dated that day (a
   *  reading from a meter outside the expected set is still a reading received), so `received` is the
   *  number the dashboard's own Readings Received card shows for that date.
   *
   *  Every calendar day in the range is included explicitly (generated in code, not just the days
   *  that happen to have rows) — a day with zero readings is real signal (everything missing that
   *  day), not an absence to silently skip. No value here is fabricated or interpolated. */
  async getDailyReadingsTrend(
    startDate: string,
    endDate: string,
    communityId?: number,
    propertyId?: number,
  ): Promise<{ date: string; expected: number; received: number; missing: number }[]> {
    const dates: string[] = [];
    const cursor = new Date(`${startDate}${LOCAL_MIDNIGHT_SUFFIX}`);
    const end = new Date(`${endDate}${LOCAL_MIDNIGHT_SUFFIX}`);
    while (cursor <= end) {
      // Local date parts, not toISOString() — the same off-by-one risk already documented elsewhere in this codebase for date-typed values
      // (UTC conversion can shift the calendar day backward for a timezone ahead of UTC).
      dates.push(`${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}-${String(cursor.getDate()).padStart(2, '0')}`);
      cursor.setDate(cursor.getDate() + 1);
    }

    const receivedQb = this.meterReadings
      .createQueryBuilder('r')
      .innerJoin('r.property', 'property')
      .innerJoin('r.community', 'community')
      .select('r.reading_date', 'readingDate')
      .addSelect('COUNT(*)', 'count')
      .where('r.reading_date BETWEEN :startDate AND :endDate', { startDate, endDate })
      .groupBy('r.reading_date');
    if (communityId) receivedQb.andWhere('community.id = :communityId', { communityId });
    if (propertyId) receivedQb.andWhere('property.id = :propertyId', { propertyId });

    // One day's expected / missing counts. The days run a few at a time: each is two small counts, and the range is at most a month.
    const expectedFor = async (day: string) => {
      const scope = () => {
        const qb = this.subMeters
          .createQueryBuilder('s')
          .innerJoin('s.property', 'property')
          .innerJoin('property.community', 'community')
          .where(expectedSubMeterCondition('s'), expectedParams({ start: day, end: day }));
        if (communityId) qb.andWhere('community.id = :communityId', { communityId });
        if (propertyId) qb.andWhere('property.id = :propertyId', { propertyId });
        return qb;
      };
      const [expected, missing] = await Promise.all([scope().getCount(), scope().andWhere(noReadingCondition('s')).getCount()]);
      return { day, expected, missing };
    };
    const perDay = new Map<string, { expected: number; missing: number }>();
    const DAYS_AT_A_TIME = 6;
    for (let i = 0; i < dates.length; i += DAYS_AT_A_TIME) {
      for (const result of await Promise.all(dates.slice(i, i + DAYS_AT_A_TIME).map(expectedFor))) perDay.set(result.day, result);
    }

    const receivedRows = await receivedQb.getRawMany<{ readingDate: string | Date; count: string }>();
    const receivedByDate = new Map(
      receivedRows.map((r) => {
        const d = r.readingDate instanceof Date ? r.readingDate : new Date(r.readingDate);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        return [key, Number(r.count)];
      }),
    );

    return dates.map((date) => ({
      date,
      expected: perDay.get(date)?.expected ?? 0,
      received: receivedByDate.get(date) ?? 0,
      missing: perDay.get(date)?.missing ?? 0,
    }));
  }

  async getMeterReadingHistory(meterId: string, upToDate?: string): Promise<{ date: string; consumption: number }[]> {
    const date = upToDate ?? new Date().toISOString().slice(0, ISO_DATE_LENGTH);
    const history = (await this.getReadingHistoryByMeterId([meterId], date)).get(meterId) ?? [];

    const points: { date: string; consumption: number }[] = [];
    for (let i = 0; i < history.length - 1; i++) {
      points.push({
        date: history[i].readingDate,
        consumption: Number(history[i].readingValue) - Number(history[i + 1].readingValue),
      });
    }
    return points.reverse();
  }

  private async getReadingHistoryByMeterId(meterIds: string[], upToDate: string, rowCap = READING_HISTORY_ROWS): Promise<Map<string, MeterReading[]>> {
    const distinctIds = Array.from(new Set(meterIds));
    if (distinctIds.length === 0) return new Map();
    const rows = await this.meterReadings
      .createQueryBuilder('r')
      .where('r.meter_id IN (:...distinctIds)', { distinctIds })
      .andWhere('r.readingDate <= :upToDate', { upToDate })
      // a reading that arrived without a usable value (kept on file as an anomaly) has nothing to measure from
      .andWhere('r.reading_value IS NOT NULL')
      .orderBy('r.meter_id', SORT_ORDER.ASC)
      .addOrderBy('r.readingDate', SORT_ORDER.DESC)
      .getMany();

    const byMeter = new Map<string, MeterReading[]>();
    for (const row of rows) {
      const list = byMeter.get(row.meterId) ?? [];
      if (list.length < rowCap) list.push(row);
      byMeter.set(row.meterId, list);
    }
    return byMeter;
  }

  private mapDailyReadingToItem(reading: MeterReading, history: MeterReading[], unitCustomers: UnitCustomerSummaryDto[]) {
    // This row's own opening/consumption/average: the history is the meter's readings "as of" the end of the request, shared by
    // every row of that meter, so the row is located in it by id. A reading with no usable value has no closing (null, never 0).
    const { openingReading, closingReading, consumption, thirtyDayAvg, deviationPercent } = computeReadingConsumption(reading, history);

    // The active Tenant is the current customer for reading/billing purposes when one exists —
    // they're the one actually using the unit — falling back to the Owner only when there's no
    // active Tenant. See CustomerService.resolveCurrentCustomer's own doc comment for the full
    // rule (this was previously backwards: owner took precedence over tenant, the opposite of the
    // confirmed business rule). Owner is still surfaced separately (ownerName/ownerBusinessCode)
    // for screens that want ownership context alongside the current customer.
    const { currentCustomer, currentCustomerType, owner } = this.customerService.resolveCurrentCustomer(unitCustomers);

    return {
      id: reading.id,
      meterId: reading.meterId,
      readingDate: reading.readingDate,
      unit: reading.unit,
      openingReading,
      closingReading,
      consumption,
      thirtyDayAvg,
      deviationPercent,
      validationStatus: reading.validationStatus,
      // why a reading is an anomaly (VAL-00x, severity, message) — previously stored but never returned
      anomalyCode: reading.anomalyCode ?? null,
      anomalySeverity: reading.anomalySeverity ?? null,
      anomalyMessage: reading.anomalyMessage ?? null,
      approvalStatus: reading.approvalStatus,
      approvedAt: reading.approvedAt?.toISOString() ?? null,
      approvedBy: reading.approvedBy ?? null,
      // the review trail: who decided last, when, why — and the value as received when the reading was corrected
      reviewedAt: reading.reviewedAt?.toISOString() ?? null,
      reviewedByName: [reading.reviewedByUser?.firstName, reading.reviewedByUser?.lastName].filter(Boolean).join(' ') || null,
      reviewNote: reading.reviewNote ?? null,
      originalReadingValue: reading.originalReadingValue === null || reading.originalReadingValue === undefined ? null : Number(reading.originalReadingValue),
      corrected: reading.originalReadingValue !== null && reading.originalReadingValue !== undefined,
      subMeterBusinessCode: reading.subMeter?.businessCode ?? null,
      // where the reading came from; one that predates source registration but came from an ingested file is the original SFTP ingestion's
      sourceId: reading.source?.id ?? null,
      sourceCode: reading.source?.code ?? (reading.sourceFile ? LEGACY_SFTP_SOURCE_CODE : null),
      sourceName: reading.source?.name ?? (reading.sourceFile ? LEGACY_SFTP_SOURCE_NAME : null),
      dtuId: reading.subMeter?.masterMeter?.dtuId ?? null,
      unitId: reading.propertyUnit?.id ?? null,
      unitNumber: reading.propertyUnit?.unitNumber ?? null,
      floorNumber: reading.propertyUnit?.floorNumber ?? null,
      propertyId: reading.property?.id ?? null,
      propertyName: reading.property?.name ?? null,
      communityId: reading.community?.id ?? null,
      communityName: reading.community?.name ?? null,
      customerId: currentCustomer?.id ?? null,
      customerBusinessCode: currentCustomer?.businessCode ?? null,
      customerName: currentCustomer?.fullName ?? null,
      occupancyStatus: currentCustomerType,
      ownerName: owner?.fullName ?? null,
      ownerBusinessCode: owner?.businessCode ?? null,
    };
  }

  /** Returns every missing-reading item (an EXPECTED sub meter with no reading in the requested
   *  window), unpaginated — the raw building block both the standalone `validationStatus=missing`
   *  filter AND the unfiltered "All Validations" view (which unions these into the real
   *  meter_readings rows below) share, so the definition of "missing" never drifts between the two.
   *  `date` is the single-day mode's date; pass null when `query.startDate`/`query.endDate` are both
   *  set to instead check "did ANY reading arrive within that range" — e.g. Billing Readiness's
   *  "View Missing Readings" action, which needs the full billing-cycle window, not one calendar day
   *  (a mapped meter that reported on ANY day within the cycle isn't missing).
   *
   *  "Expected" is expected-sub-meters.ts's definition — the very one behind the dashboard's Meters
   *  Missing, the property and community summaries and the trend, so a number on a card is always the
   *  number of rows listed here: a UNIT sub meter that was measuring a unit in the window (an
   *  assignment covers it; its status counts only while that assignment is open). A meter in stock,
   *  never assigned, or whose assignment ended before the window is not listed, a meter that was
   *  replaced is still listed for the days before its replacement, and a master meter is never listed.
   *  Each row is reported against the unit the meter was measuring IN THE WINDOW (from its assignment,
   *  not from where the meter happens to be mapped today). */
  private async findMissingReadingItems(query: DailyMeterReadingQueryDto, date: string | null) {
    // A missing reading has NO approval state at all (nothing was ever submitted to review), so it can match none of the approval filters: asking for approved, pending OR
    // rejected readings excludes every missing item outright. It used to be excluded for "approved" only, which listed the placeholders under "Pending Approval" (and
    // "Rejected") — rows with nothing to approve, counted as work waiting for a reviewer.
    if (query.approvalStatus) return [];

    const range = date ? { start: date, end: date } : { start: query.startDate!, end: query.endDate! };
    const qb = this.subMeters
      .createQueryBuilder('s')
      .innerJoinAndSelect('s.property', 'property')
      .innerJoinAndSelect('property.community', 'community')
      .innerJoinAndSelect('s.masterMeter', 'masterMeter')
      .where(expectedSubMeterCondition('s'), expectedParams(range))
      .andWhere(noReadingCondition('s'));

    if (query.communityId) qb.andWhere('community.id = :communityId', { communityId: query.communityId });
    if (query.propertyId) qb.andWhere('property.id = :propertyId', { propertyId: query.propertyId });
    applySearch(qb, ['s.business_code'], query.search);

    const missingMeters = await qb.getMany();
    if (missingMeters.length === 0) return [];

    // The unit each meter was measuring in the window: the latest assignment overlapping it (one, for a single day).
    const windows = await this.dataSource
      .getRepository(MeterAssignment)
      .createQueryBuilder('ma')
      .innerJoin('ma.unit', 'unit')
      .select('ma.sub_meter_id', 'subMeterId')
      .addSelect('unit.id', 'unitId')
      .addSelect('unit.unitNumber', 'unitNumber')
      .addSelect('unit.floorNumber', 'floorNumber')
      .where('ma.sub_meter_id IN (:...subMeterIds)', { subMeterIds: missingMeters.map((s) => s.id) })
      .andWhere('ma.deleted_at IS NULL')
      .andWhere('ma.effective_from <= :expectedEnd', { expectedEnd: range.end })
      .andWhere('(ma.effective_to IS NULL OR ma.effective_to > :expectedStart)', { expectedStart: range.start })
      .orderBy('ma.effective_from', SORT_ORDER.DESC)
      .getRawMany<{ subMeterId: number | string; unitId: number | string; unitNumber: string; floorNumber: number | string | null }>();
    const unitOfMeter = new Map<number, { id: number; unitNumber: string; floorNumber: number | null }>();
    for (const w of windows) {
      const subMeterId = Number(w.subMeterId);
      if (!unitOfMeter.has(subMeterId)) {
        unitOfMeter.set(subMeterId, { id: Number(w.unitId), unitNumber: w.unitNumber, floorNumber: w.floorNumber === null || w.floorNumber === undefined ? null : Number(w.floorNumber) });
      }
    }

    // the unit filter and the order follow the unit the meter measured in the window
    const missing = missingMeters
      .map((s) => ({ s, unit: unitOfMeter.get(s.id) ?? null }))
      .filter(({ unit }) => !query.unitId || unit?.id === query.unitId)
      .sort((a, b) => (a.unit?.unitNumber ?? '').localeCompare(b.unit?.unitNumber ?? '', undefined, { numeric: true }));
    if (missing.length === 0) return [];

    const unitIds = missing.map(({ unit }) => unit?.id).filter((id): id is number => id != null);
    const customersByUnit = await this.customerService.findByUnitIds(unitIds);

    return missing.map(({ s, unit }) => {
      const unitCustomers = unit?.id != null ? customersByUnit.get(unit.id) ?? [] : [];
      const { currentCustomer, currentCustomerType, owner } = this.customerService.resolveCurrentCustomer(unitCustomers);

      return {
        id: null,
        meterId: s.businessCode,
        readingDate: date ?? query.endDate ?? '',
        unit: null,
        openingReading: null,
        closingReading: null,
        consumption: null,
        thirtyDayAvg: null,
        deviationPercent: null,
        validationStatus: 'missing' as const,
        anomalyCode: null,
        anomalySeverity: null,
        anomalyMessage: null,
        approvalStatus: null,
        approvedAt: null,
        approvedBy: null,
        reviewedAt: null,
        reviewedByName: null,
        reviewNote: null,
        originalReadingValue: null,
        corrected: false,
        subMeterBusinessCode: s.businessCode ?? null,
        sourceId: null,
        sourceCode: null,
        sourceName: null,
        dtuId: s.masterMeter?.dtuId ?? null,
        unitId: unit?.id ?? null,
        unitNumber: unit?.unitNumber ?? null,
        floorNumber: unit?.floorNumber ?? null,
        propertyId: s.property.id,
        propertyName: s.property.name,
        communityId: s.property.community.id,
        communityName: s.property.community.name,
        customerId: currentCustomer?.id ?? null,
        customerBusinessCode: currentCustomer?.businessCode ?? null,
        customerName: currentCustomer?.fullName ?? null,
        occupancyStatus: currentCustomerType,
        ownerName: owner?.fullName ?? null,
        ownerBusinessCode: owner?.businessCode ?? null,
      };
    });
  }

  /** `date` is the single-day mode's date; pass null when ranging — see findMissingReadingItems'
   *  own doc comment. Thin pagination wrapper around findMissingReadingItems for the standalone
   *  `validationStatus=missing` filter (the unfiltered "All Validations" view unions the same raw
   *  items with real meter_readings rows instead — see getDailyMeterReadings). */
  private async getMissingDailyReadings(
    query: DailyMeterReadingQueryDto,
    date: string | null,
    page: number,
    limit: number,
  ) {
    const missing = await this.findMissingReadingItems(query, date);
    const total = missing.length;
    const pageItems = missing.slice((page - 1) * limit, (page - 1) * limit + limit);
    return {
      items: pageItems,
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }
}
