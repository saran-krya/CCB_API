import {
  ConflictException,
  forwardRef,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AuditService } from '../../audit/audit.service';
import { Actor } from '../../common/security/actor';
import { paginate } from '../../common/utils/pagination.util';
import {
  generateImportBatchId,
  ImportColumn,
  ImportFailedRecord,
  ImportFailureReason,
  ImportSummary,
  parseImportWorkbook,
} from '../../common/utils/bulk-import.util';
import { PropertyService } from '../property/property.service';
import { Property } from '../property/entities/property.entity';
import { CustomerService } from '../customer/customer.service';
import {
  CreateUnitDto,
  UnitQueryDto,
  UpdateOccupancyDto,
  UpdateUnitDto,
} from './dto/create-unit.dto';
import { UnitDetailDto, UnitListDto } from './dto/unit-response.dto';
import { OccupancyStatus, Unit, UnitStatus } from './entities/unit.entity';
import { StatusSource } from '../../common/entities/status-source.enum';
import { MyMeterDetailDto } from '../meter/dto/my-meter-detail.dto';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { AUDIT_MODULE, AUDIT_ACTION } from '../../audit/audit.constants';
import { SORT_ORDER } from '../../common/constants/sort.constants';

/** The bulk-import template's column set — a flat, all-string shape (every cell comes back as a trimmed
 *  string or null from `parseImportWorkbook`); coerced into `CreateUnitDto`'s real types via
 *  `plainToInstance` + `validate()` before ever reaching `create()`. `property` is the one field that is
 *  NOT a CreateUnitDto field: it holds the template's "Property" column text (a name or code), resolved
 *  to a numeric `propertyId` in `importUnits()` below before the DTO is ever built. */
interface UnitImportRow {
  property: string;
  unitNumber: string;
  floorNumber: string;
  unitType: string;
  unitSize: string;
  occupancyStatus: string;
  status: string;
  bedrooms: string;
  bathrooms: string;
  balcony: string;
  parkingSpaces: string;
  monthlyRent: string;
  handoverDate: string;
  ownerId: string;
  tenantId: string;
  amenities: string;
  description: string;
}

const UNIT_IMPORT_TRUE_VALUES = new Set(['true', 'yes', '1']);
const UNIT_IMPORT_FALSE_VALUES = new Set(['false', 'no', '0']);

/** Coerces the template's free-text "Balcony" cell ('true'/'false'/'yes'/'no'/'1'/'0', matched
 *  case-insensitively) into a real boolean before validation. A value that matches none of those is
 *  returned unchanged so `@IsBoolean()` rejects it on `validate()` (reasonType OTHER) instead of this
 *  silently guessing what the uploader meant. */
function coerceImportBooleanCell(raw: string | null): boolean | string | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined;
  const normalized = raw.trim().toLowerCase();
  if (UNIT_IMPORT_TRUE_VALUES.has(normalized)) return true;
  if (UNIT_IMPORT_FALSE_VALUES.has(normalized)) return false;
  return raw;
}

/** Splits the template's single comma-separated "Amenities" cell into the real string[] `CreateUnitDto`
 *  expects — a spreadsheet cell can't hold an actual array. */
function parseImportAmenitiesCell(raw: string | null): string[] | undefined {
  if (raw === null || raw === undefined) return undefined;
  const items = raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
  return items.length > 0 ? items : undefined;
}

@Injectable()
export class UnitService {
  constructor(
    @InjectRepository(Unit)
    private readonly units: Repository<Unit>,
    // Read-only, direct repository access for `importUnits()`'s own "Property" column (name-or-code)
    // resolution — the same "inject another entity's repository directly for a cross-entity read"
    // pattern CommunityService already uses for its own Property reads. `create()` below still goes
    // through PropertyService.findOneEntity (`this.properties`) for the authoritative by-id fetch, same
    // as every other caller — this repository is never written to.
    @InjectRepository(Property)
    private readonly propertiesRepo: Repository<Property>,
    private readonly properties: PropertyService,
    @Inject(forwardRef(() => CustomerService))
    private readonly customers: CustomerService,
    private readonly audit: AuditService,
    private readonly dataSource: DataSource,
  ) {}

  /** `actor`: optional — when given (Phase 2's sync orchestrator passes SYSTEM_ACTOR), the audit entry uses
   *  it instead of `actorId`. Every existing caller omits it and behaves byte-for-byte as before. */
  async create(dto: CreateUnitDto, actorId?: number, actor?: Actor) {
    const property = await this.properties.findOneEntity(dto.propertyId);

    const existing = await this.units.findOne({
      where: { unitNumber: dto.unitNumber, property: { id: dto.propertyId } },
    });
    if (existing) {
      throw new ConflictException(ERROR_MESSAGES.UNIT_NUMBER_ALREADY_EXISTS);
    }

    return this.dataSource.transaction(async (manager) => {
      const unit = manager.create(Unit, {
        ...dto,
        property,
        occupancyStatus: dto.occupancyStatus ?? OccupancyStatus.VACANT,
        status: dto.status ?? UnitStatus.ACTIVE,
        balcony: dto.balcony ?? false,
        parkingSpaces: dto.parkingSpaces ?? 0,
      });
      const saved = await manager.save(Unit, unit);
      saved.businessCode = `UNT-${String(saved.id).padStart(6, '0')}`;
      await manager.save(Unit, saved);

      await this.audit.record({
        moduleName: AUDIT_MODULE.UNITS,
        entityId: saved.id,
        action: AUDIT_ACTION.CREATE,
        newValue: {
          unitNumber: saved.unitNumber,
          floorNumber: saved.floorNumber,
          unitType: saved.unitType,
          occupancyStatus: saved.occupancyStatus,
          status: saved.status,
          propertyId: saved.property?.id,
        },
        performedBy: actorId,
      }, undefined, actor);

      return saved;
    });
  }

  async findAll(query: UnitQueryDto) {
    const { propertyId, communityId, unitType, occupancyStatus, status, search, sortBy, sortOrder } = query;

    const qb = this.units
      .createQueryBuilder('u')
      .select(['u.id', 'u.unitNumber', 'u.businessCode', 'u.floorNumber', 'u.unitType', 'u.unitSize', 'u.occupancyStatus', 'u.status', 'u.createdAt'])
      .leftJoin('u.property', 'property')
      .addSelect(['property.id', 'property.name'])
      .leftJoin('property.community', 'community')
      .addSelect(['community.id', 'community.name'])
      .orderBy(`u.${sortBy ?? 'createdAt'}`, sortOrder ?? SORT_ORDER.DESC);

    if (search) {
      qb.andWhere('(u.unitNumber LIKE :s OR u.businessCode LIKE :s OR u.ownerId LIKE :s OR u.tenantId LIKE :s)', {
        s: `%${search}%`,
      });
    }
    if (propertyId) qb.andWhere('u.property = :propertyId', { propertyId });
    if (communityId) qb.andWhere('property.community = :communityId', { communityId });
    if (unitType) qb.andWhere('u.unitType = :unitType', { unitType });
    if (occupancyStatus) qb.andWhere('u.occupancyStatus = :occupancyStatus', { occupancyStatus });
    if (status) qb.andWhere('u.status = :status', { status });

    const result = await paginate(qb, query);
    const items: UnitListDto[] = result.items.map((u: any) => ({
      id: u.id,
      unitNumber: u.unitNumber,
      businessCode: u.businessCode ?? null,
      floorNumber: u.floorNumber,
      unitType: u.unitType,
      unitSize: u.unitSize != null ? Number(u.unitSize) : null,
      occupancyStatus: u.occupancyStatus,
      status: u.status,
      createdDate: (u.createdAt as Date)?.toISOString() ?? '',
      propertyId: u.property?.id,
      propertyName: u.property?.name,
      communityId: u.property?.community?.id,
      communityName: u.property?.community?.name,
    }));
    return { items, pagination: result.pagination };
  }

  async findOne(id: number): Promise<UnitDetailDto> {
    const unit = await this.units.findOne({
      where: { id },
      relations: { property: { community: true }, subMeter: { masterMeter: true } },
    });
    if (!unit) throw new NotFoundException(ERROR_MESSAGES.UNIT_NOT_FOUND);
    // Composed here (not left to a separate GET /customers call from the caller) specifically so
    // the Communities feature's own unit drill-through page never needs VIEW_CUSTOMER at all — see
    // CustomerService.findByUnitId's own doc comment for the full reasoning.
    const customers = await this.customers.findByUnitId(id);
    return {
      id: unit.id,
      unitNumber: unit.unitNumber,
      businessCode: unit.businessCode ?? null,
      floorNumber: unit.floorNumber,
      unitType: unit.unitType,
      unitSize: unit.unitSize != null ? Number(unit.unitSize) : null,
      occupancyStatus: unit.occupancyStatus,
      status: unit.status,
      bedrooms: unit.bedrooms ?? null,
      bathrooms: unit.bathrooms ?? null,
      balcony: unit.balcony,
      parkingSpaces: unit.parkingSpaces,
      monthlyRent: unit.monthlyRent != null ? Number(unit.monthlyRent) : null,
      handoverDate: unit.handoverDate ?? null,
      ownerId: unit.ownerId ?? null,
      tenantId: unit.tenantId ?? null,
      subMeterId: unit.subMeter?.id ?? null,
      subMeterCode: unit.subMeter?.businessCode ?? null,
      masterMeterId: unit.subMeter?.masterMeter?.id ?? null,
      masterMeterCode: unit.subMeter?.masterMeter?.businessCode ?? null,
      amenities: unit.amenities ?? null,
      description: unit.description ?? null,
      createdDate: unit.createdAt?.toISOString() ?? '',
      propertyId: unit.property.id,
      propertyName: unit.property.name,
      propertyCode: unit.property.code,
      communityId: unit.property.community.id,
      communityName: unit.property.community.name,
      customers,
    };
  }

  /**
   * The "Meter Details" shape a Customer actually needs — deliberately NOT UnitDetailDto (which
   * only carries meter id/code pairs for the Portfolio/Profile pages). Same query shape as findOne
   * (subMeter.masterMeter is already a real, always-loadable relation — see SubMeter/MasterMeter's
   * own doc comments), just returning the meter's own fields instead of unit fields. Master Meter
   * stays minimal (code + status only) — it has no unit relation of its own, so nothing beyond "the
   * meter upstream of yours, and whether it's active" is genuinely useful here.
   */
  async findMeterDetail(unitId: number): Promise<MyMeterDetailDto> {
    const unit = await this.units.findOne({
      where: { id: unitId },
      relations: { subMeter: { masterMeter: true } },
    });
    if (!unit) throw new NotFoundException(ERROR_MESSAGES.UNIT_NOT_FOUND);

    return {
      unitId: unit.id,
      unitNumber: unit.unitNumber,
      subMeter: unit.subMeter
        ? {
            id: unit.subMeter.id,
            businessCode: unit.subMeter.businessCode ?? null,
            status: unit.subMeter.status,
            floor: unit.subMeter.floor ?? null,
            meterMake: unit.subMeter.meterMake ?? null,
            meterModel: unit.subMeter.meterModel ?? null,
            installationDate: unit.subMeter.installationDate ?? null,
          }
        : null,
      masterMeter: unit.subMeter?.masterMeter
        ? {
            id: unit.subMeter.masterMeter.id,
            businessCode: unit.subMeter.masterMeter.businessCode ?? null,
            status: unit.subMeter.masterMeter.status,
          }
        : null,
    };
  }

  /**
   * Display-label lookup only — never a substitute for the point-in-time propertyId/communityId
   * snapshot RegistrationRequestUnit stores (see that entity's own doc comment on why it holds no
   * live relation). This just resolves current unit/property/community NAMES for showing a
   * human-readable label; unresolvable ids (a unit since deleted) are simply absent from the map,
   * never guessed or defaulted.
   */
  async findLabelsByIds(unitIds: number[]): Promise<Record<number, { unitNumber: string; propertyName: string; communityName: string }>> {
    const result: Record<number, { unitNumber: string; propertyName: string; communityName: string }> = {};
    if (!unitIds.length) return result;

    const units = await this.units.find({
      where: { id: In([...new Set(unitIds)]) },
      relations: { property: { community: true } },
    });
    for (const u of units) {
      result[u.id] = {
        unitNumber: u.unitNumber,
        propertyName: u.property?.name ?? '',
        communityName: u.property?.community?.name ?? '',
      };
    }
    return result;
  }

  /** `actor`: optional — when given (Phase 2's sync orchestrator passes SYSTEM_ACTOR), it is used for the
   *  audit row's performedBy/actorType instead of `actorId`. Every existing caller omits it and behaves
   *  byte-for-byte as before. */
  async update(id: number, dto: UpdateUnitDto, actorId?: number, actor?: Actor) {
    const unit = await this.units.findOne({
      where: { id },
      relations: { property: true },
    });
    if (!unit) throw new NotFoundException(ERROR_MESSAGES.UNIT_NOT_FOUND);

    if (dto.propertyId && dto.propertyId !== unit.property?.id) {
      unit.property = await this.properties.findOneEntity(dto.propertyId);
    }

    const targetPropertyId = dto.propertyId ?? unit.property?.id;

    if (dto.unitNumber && dto.unitNumber !== unit.unitNumber) {
      const exists = await this.units.findOne({
        where: { unitNumber: dto.unitNumber, property: { id: targetPropertyId } },
      });
      if (exists && exists.id !== id) {
        throw new ConflictException(ERROR_MESSAGES.UNIT_NUMBER_ALREADY_EXISTS);
      }
    }

    const oldValue = {
      unitNumber: unit.unitNumber,
      floorNumber: unit.floorNumber,
      unitType: unit.unitType,
      occupancyStatus: unit.occupancyStatus,
      status: unit.status,
    };

    Object.assign(unit, dto);
    // Unlike Community/Development/Phase/Property, Unit has no dedicated status-update endpoint (verified —
    // status travels only through this general update() path), so there is no alternative place to record
    // "who manually set this" other than here, and only when the caller actually touched it.
    if (dto.status !== undefined) unit.statusSource = StatusSource.MANUAL;
    const saved = await this.units.save(unit);

    await this.audit.record({
      moduleName: AUDIT_MODULE.UNITS,
      entityId: id,
      action: AUDIT_ACTION.UPDATE,
      oldValue,
      newValue: {
        unitNumber: saved.unitNumber,
        floorNumber: saved.floorNumber,
        unitType: saved.unitType,
        occupancyStatus: saved.occupancyStatus,
        status: saved.status,
      },
      performedBy: actorId,
    }, undefined, actor);

    return saved;
  }

  async updateOccupancy(id: number, dto: UpdateOccupancyDto, actorId?: number) {
    const unit = await this.units.findOne({ where: { id } });
    if (!unit) throw new NotFoundException(ERROR_MESSAGES.UNIT_NOT_FOUND);

    const oldOccupancy = unit.occupancyStatus;
    unit.occupancyStatus = dto.occupancyStatus;
    const saved = await this.units.save(unit);

    await this.audit.record({
      moduleName: AUDIT_MODULE.UNITS,
      entityId: id,
      action: AUDIT_ACTION.UPDATE,
      oldValue: { occupancyStatus: oldOccupancy },
      newValue: { occupancyStatus: saved.occupancyStatus },
      performedBy: actorId,
    });

    return saved;
  }

  async findOneEntity(id: number): Promise<Unit> {
    const unit = await this.units.findOne({ where: { id } });
    if (!unit) throw new NotFoundException(ERROR_MESSAGES.UNIT_NOT_FOUND);
    return unit;
  }

  async remove(id: number, actorId?: number) {
    const unit = await this.units.findOne({ where: { id } });
    if (!unit) throw new NotFoundException(ERROR_MESSAGES.UNIT_NOT_FOUND);

    await this.units.softRemove(unit);

    await this.audit.record({
      moduleName: AUDIT_MODULE.UNITS,
      entityId: id,
      action: AUDIT_ACTION.DELETE,
      oldValue: {
        unitNumber: unit.unitNumber,
        unitType: unit.unitType,
        occupancyStatus: unit.occupancyStatus,
        status: unit.status,
      },
      performedBy: actorId,
    });

    return { deleted: true };
  }

  /** Phase 4 ("Client Data Management") bulk import — mirrors CommunityService.importCommunities() (see
   *  its own doc comment for the full reasoning): `parseImportWorkbook` only does the mechanical xlsx
   *  parsing, and every row's actual validation and creation goes through the EXISTING `create()` above —
   *  reusing its property-existence check, duplicate unit-number check, business-code generation, and
   *  audit logging, not re-deriving any of it. The one piece of logic genuinely new here (beyond
   *  `plainToInstance` + `validate()`) is resolving the template's "Property" column — a name or code,
   *  since a spreadsheet can't carry a numeric FK — to the `propertyId` CreateUnitDto needs; `create()`
   *  itself only ever receives an already-resolved numeric id, same as the single-record form. Each row
   *  is created and audited independently: one bad row (a validation failure, an unresolvable Property,
   *  a duplicate unit number) never blocks any other row. */
  async importUnits(fileBuffer: Buffer, fileName: string, mimeType: string | undefined, actorId?: number): Promise<ImportSummary> {
    const batchId = generateImportBatchId('IMP-UNT');
    const columns: ImportColumn<UnitImportRow>[] = [
      { header: 'Property', field: 'property', required: true },
      { header: 'Unit Number', field: 'unitNumber', required: true },
      { header: 'Floor Number', field: 'floorNumber', required: true },
      { header: 'Unit Type', field: 'unitType', required: true },
      { header: 'Unit Size', field: 'unitSize' },
      { header: 'Occupancy Status', field: 'occupancyStatus' },
      { header: 'Status', field: 'status' },
      { header: 'Bedrooms', field: 'bedrooms' },
      { header: 'Bathrooms', field: 'bathrooms' },
      { header: 'Balcony', field: 'balcony' },
      { header: 'Parking Spaces', field: 'parkingSpaces' },
      { header: 'Monthly Rent', field: 'monthlyRent' },
      { header: 'Handover Date', field: 'handoverDate' },
      { header: 'Owner Id', field: 'ownerId' },
      { header: 'Tenant Id', field: 'tenantId' },
      { header: 'Amenities', field: 'amenities' },
      { header: 'Description', field: 'description' },
    ];
    const rows = await parseImportWorkbook<UnitImportRow>(fileBuffer, fileName, mimeType, columns);

    const failedRecords: ImportFailedRecord[] = [];
    const importedIds: number[] = [];

    for (const row of rows) {
      const propertyText = row.values.property ?? null;
      let propertyId: number | undefined;

      if (propertyText) {
        const property = await this.propertiesRepo.findOne({
          where: [{ name: propertyText }, { code: propertyText }],
        });
        if (!property) {
          failedRecords.push({
            rowNumber: row.rowNumber,
            reason: `Property "${propertyText}" was not found`,
            reasonType: ImportFailureReason.NOT_FOUND,
            values: row.values as Record<string, string | null>,
          });
          continue;
        }
        propertyId = property.id;
      }

      const dto = plainToInstance(CreateUnitDto, {
        propertyId,
        unitNumber: row.values.unitNumber ?? undefined,
        floorNumber: row.values.floorNumber ?? undefined,
        unitType: row.values.unitType ?? undefined,
        unitSize: row.values.unitSize ?? undefined,
        occupancyStatus: row.values.occupancyStatus ?? undefined,
        status: row.values.status ?? undefined,
        bedrooms: row.values.bedrooms ?? undefined,
        bathrooms: row.values.bathrooms ?? undefined,
        balcony: coerceImportBooleanCell(row.values.balcony ?? null),
        parkingSpaces: row.values.parkingSpaces ?? undefined,
        monthlyRent: row.values.monthlyRent ?? undefined,
        handoverDate: row.values.handoverDate ?? undefined,
        ownerId: row.values.ownerId ?? undefined,
        tenantId: row.values.tenantId ?? undefined,
        amenities: parseImportAmenitiesCell(row.values.amenities ?? null),
        description: row.values.description ?? undefined,
      });
      const violations = await validate(dto);
      if (violations.length > 0) {
        failedRecords.push({
          rowNumber: row.rowNumber,
          reason: violations.map((v) => Object.values(v.constraints ?? {}).join('; ')).join('; '),
          reasonType: ImportFailureReason.OTHER,
          values: row.values as Record<string, string | null>,
        });
        continue;
      }

      try {
        const created = await this.create(dto, actorId);
        importedIds.push(created.id);
      } catch (error) {
        const reasonType = error instanceof ConflictException ? ImportFailureReason.DUPLICATE : ImportFailureReason.OTHER;
        const reason = error instanceof Error ? error.message : 'Failed to create this row';
        failedRecords.push({ rowNumber: row.rowNumber, reason, reasonType, values: row.values as Record<string, string | null> });
      }
    }

    return {
      batchId,
      fileName,
      importType: 'unit',
      totalRows: rows.length,
      successfulRows: importedIds.length,
      failedRows: failedRecords.length,
      importedIds,
      failedRecords,
    };
  }
}
