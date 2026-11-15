import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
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
import { CommunityService } from '../community/community.service';
import { Community } from '../community/entities/community.entity';
import { Phase } from '../phase/entities/phase.entity';
import { PhaseService } from '../phase/phase.service';
import { Unit } from '../unit/entities/unit.entity';
import {
  CreatePropertyDto,
  PropertyQueryDto,
  UpdatePropertyDto,
  UpdatePropertyStatusDto,
} from './dto/create-property.dto';
import { PropertyDetailDto, PropertyListDto } from './dto/property-response.dto';
import { Property, PropertyStatus, PropertyType } from './entities/property.entity';
import { StatusSource } from '../../common/entities/status-source.enum';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { AUDIT_MODULE, AUDIT_ACTION } from '../../audit/audit.constants';
import { SORT_ORDER } from '../../common/constants/sort.constants';

/** The bulk-import template's column set — a flat, all-string shape (every cell comes back as a trimmed
 *  string or null from `parseImportWorkbook`). `community`/`phase` are free-text name-or-code and are
 *  resolved to ids by `importProperties()` itself (see its own doc comment); every other field is coerced
 *  into `CreatePropertyDto`'s real types via `plainToInstance` + `validate()`, same as Community's import. */
interface PropertyImportRow {
  community: string;
  phase: string;
  name: string;
  code: string;
  propertyType: string;
  numberOfFloors: string;
  status: string;
  description: string;
  location: string;
  address: string;
  city: string;
  state: string;
  zipCode: string;
  country: string;
  contactPerson: string;
  contactEmail: string;
  contactPhone: string;
}

@Injectable()
export class PropertyService {
  constructor(
    @InjectRepository(Property)
    private readonly properties: Repository<Property>,
    @InjectRepository(Unit)
    private readonly units: Repository<Unit>,
    private readonly communities: CommunityService,
    private readonly phases: PhaseService,
    private readonly audit: AuditService,
    private readonly dataSource: DataSource,
  ) {}

  /** Validates (when `phaseId` is set) that the Phase's Development belongs to the SAME Community
   *  as `communityId` — a Property's phase assignment is a narrower scope on top of its own
   *  Community, never a way to attach it to a different one. Returns the resolved Phase entity (or
   *  null when `phaseId` is undefined/null, meaning "leave unset"/"clear"). */
  private async resolvePhase(phaseId: number | null | undefined, communityId: number) {
    if (phaseId == null) return null;
    const phase = await this.phases.findOneEntity(phaseId);
    if (phase.development.community.id !== communityId) {
      throw new ConflictException(ERROR_MESSAGES.PHASE_COMMUNITY_MISMATCH);
    }
    return phase;
  }

  /** `actor`: optional — when given (Phase 2's sync orchestrator passes SYSTEM_ACTOR), the audit entry uses
   *  it instead of `actorId`. Every existing caller omits it and behaves byte-for-byte as before. */
  async create(dto: CreatePropertyDto, actorId?: number, actor?: Actor) {
    const existing = await this.properties.findOne({ where: { code: dto.code } });
    if (existing) throw new ConflictException(ERROR_MESSAGES.PROPERTY_CODE_ALREADY_EXISTS);

    const community = await this.communities.findOneEntity(dto.communityId);
    const phase = await this.resolvePhase(dto.phaseId, community.id);

    return this.dataSource.transaction(async (manager) => {
      const { phaseId: _phaseId, ...rest } = dto;
      const property = manager.create(Property, {
        ...rest,
        community,
        phase,
        propertyType: dto.propertyType ?? PropertyType.RESIDENTIAL,
        numberOfFloors: dto.numberOfFloors ?? 1,
        status: dto.status ?? PropertyStatus.ACTIVE,
      });
      const saved = await manager.save(Property, property);
      saved.businessCode = `PRP-${String(saved.id).padStart(6, '0')}`;
      await manager.save(Property, saved);

      await this.audit.record({
        moduleName: AUDIT_MODULE.PROPERTIES,
        entityId: saved.id,
        action: AUDIT_ACTION.CREATE,
        newValue: { name: saved.name, code: saved.code, status: saved.status, communityId: saved.community?.id, phaseId: saved.phase?.id ?? null },
        performedBy: actorId,
      }, undefined, actor);

      return saved;
    });
  }

  async findAll(query: PropertyQueryDto) {
    const { communityId, propertyType, status, phaseId, search, sortBy, sortOrder } = query;

    const qb = this.properties
      .createQueryBuilder('p')
      .select(['p.id', 'p.name', 'p.code', 'p.businessCode', 'p.propertyType', 'p.numberOfFloors', 'p.status', 'p.createdAt'])
      .leftJoin('p.community', 'community')
      .addSelect(['community.id', 'community.name'])
      .leftJoin('p.phase', 'phase')
      .addSelect(['phase.id', 'phase.name'])
      .loadRelationCountAndMap('p.totalUnits', 'p.units', 'u', (sub) =>
        sub.where('u.deleted_at IS NULL'),
      )
      .orderBy(`p.${sortBy ?? 'createdAt'}`, sortOrder ?? SORT_ORDER.DESC);

    if (search) {
      qb.andWhere('(p.name LIKE :s OR p.code LIKE :s OR p.businessCode LIKE :s OR p.location LIKE :s)', {
        s: `%${search}%`,
      });
    }
    if (communityId) qb.andWhere('p.community = :communityId', { communityId });
    if (propertyType) qb.andWhere('p.propertyType = :propertyType', { propertyType });
    if (status) qb.andWhere('p.status = :status', { status });
    if (phaseId) qb.andWhere('p.phase = :phaseId', { phaseId });

    const result = await paginate(qb, query);
    const items: PropertyListDto[] = result.items.map((p: any) => ({
      id: p.id,
      name: p.name,
      code: p.code,
      businessCode: p.businessCode ?? null,
      propertyType: p.propertyType,
      numberOfFloors: p.numberOfFloors,
      totalUnits: p.totalUnits ?? 0,
      status: p.status,
      createdDate: (p.createdAt as Date)?.toISOString() ?? '',
      communityId: p.community?.id,
      communityName: p.community?.name,
      phaseId: p.phase?.id ?? null,
      phaseName: p.phase?.name ?? null,
    }));
    return { items, pagination: result.pagination };
  }

  async findOne(id: number): Promise<PropertyDetailDto> {
    const property = await this.properties.findOne({
      where: { id },
      relations: { community: true, phase: true },
    });
    if (!property) throw new NotFoundException(ERROR_MESSAGES.PROPERTY_NOT_FOUND);

    const [units, statsRows] = await Promise.all([
      this.units.find({
        where: { property: { id } },
        select: {
          id: true, unitNumber: true, floorNumber: true, unitType: true,
          unitSize: true, occupancyStatus: true, status: true,
          bedrooms: true, bathrooms: true, monthlyRent: true,
        },
        order: { floorNumber: SORT_ORDER.ASC, unitNumber: SORT_ORDER.ASC },
      }),
      this.dataSource.query<any[]>(
        `
        SELECT
          COUNT(*)                                                                AS totalUnits,
          SUM(CASE WHEN unit_type IN ('apartment','studio') THEN 1 ELSE 0 END)   AS residentialUnits,
          SUM(CASE WHEN unit_type IN ('office','shop','garage') THEN 1 ELSE 0 END) AS commercialUnits,
          SUM(CASE WHEN occupancy_status = 'occupied' THEN 1 ELSE 0 END)         AS occupiedUnits,
          SUM(CASE WHEN occupancy_status = 'vacant'   THEN 1 ELSE 0 END)         AS vacantUnits
        FROM units
        WHERE property_id = ? AND deleted_at IS NULL
      `,
        [id],
      ),
    ]);

    const row = statsRows[0] ?? {};
    return {
      id: property.id,
      name: property.name,
      code: property.code,
      businessCode: property.businessCode ?? null,
      propertyType: property.propertyType,
      numberOfFloors: property.numberOfFloors,
      status: property.status,
      description: property.description ?? null,
      location: property.location ?? null,
      address: property.address ?? null,
      city: property.city ?? null,
      state: property.state ?? null,
      zipCode: property.zipCode ?? null,
      country: property.country ?? null,
      contactPerson: property.contactPerson ?? null,
      contactEmail: property.contactEmail ?? null,
      contactPhone: property.contactPhone ?? null,
      createdDate: property.createdAt?.toISOString() ?? '',
      communityId: property.community.id,
      communityName: property.community.name,
      phaseId: property.phase?.id ?? null,
      phaseName: property.phase?.name ?? null,
      totalUnits: Number(row.totalUnits ?? 0),
      residentialUnits: Number(row.residentialUnits ?? 0),
      commercialUnits: Number(row.commercialUnits ?? 0),
      occupiedUnits: Number(row.occupiedUnits ?? 0),
      vacantUnits: Number(row.vacantUnits ?? 0),
      totalSubMeters: 0,
      mappedMeters: 0,
      unmappedMeters: 0,
      units: units.map((u) => ({
        id: u.id,
        unitNumber: u.unitNumber,
        floorNumber: u.floorNumber,
        unitType: u.unitType,
        unitSize: u.unitSize != null ? Number(u.unitSize) : null,
        occupancyStatus: u.occupancyStatus,
        status: u.status,
        bedrooms: u.bedrooms ?? null,
        bathrooms: u.bathrooms ?? null,
        monthlyRent: u.monthlyRent != null ? Number(u.monthlyRent) : null,
      })),
    };
  }

  /** `actor`: optional — when given (Phase 2's sync orchestrator passes SYSTEM_ACTOR), it is used for the
   *  audit row's performedBy/actorType instead of `actorId`. Every existing caller omits it and behaves
   *  byte-for-byte as before. */
  async update(id: number, dto: UpdatePropertyDto, actorId?: number, actor?: Actor) {
    const property = await this.properties.findOne({
      where: { id },
      relations: { community: true, phase: true },
    });
    if (!property) throw new NotFoundException(ERROR_MESSAGES.PROPERTY_NOT_FOUND);

    if (dto.code && dto.code !== property.code) {
      const exists = await this.properties.findOne({ where: { code: dto.code } });
      if (exists) throw new ConflictException(ERROR_MESSAGES.PROPERTY_CODE_ALREADY_EXISTS);
    }

    if (dto.communityId && dto.communityId !== property.community?.id) {
      property.community = await this.communities.findOneEntity(dto.communityId);
    }

    // 'phaseId' in dto: distinguishes "the field was sent" (including explicit null, meaning
    // clear) from "the field was omitted" (meaning leave the current phase assignment untouched) —
    // PartialType makes every field optional, so a bare `dto.phaseId` check can't tell those two
    // apart on its own.
    const { phaseId, ...rest } = dto;
    if ('phaseId' in dto) {
      property.phase = await this.resolvePhase(phaseId, property.community.id);
    }

    const oldValue = { name: property.name, code: property.code, status: property.status };
    Object.assign(property, rest);
    const saved = await this.properties.save(property);

    await this.audit.record({
      moduleName: AUDIT_MODULE.PROPERTIES,
      entityId: id,
      action: AUDIT_ACTION.UPDATE,
      oldValue,
      newValue: { name: saved.name, code: saved.code, status: saved.status, phaseId: saved.phase?.id ?? null },
      performedBy: actorId,
    }, undefined, actor);

    return saved;
  }

  async updateStatus(id: number, dto: UpdatePropertyStatusDto, actorId?: number) {
    const property = await this.properties.findOne({ where: { id } });
    if (!property) throw new NotFoundException(ERROR_MESSAGES.PROPERTY_NOT_FOUND);

    const oldStatus = property.status;
    property.status = dto.status;
    property.statusSource = StatusSource.MANUAL;
    const saved = await this.properties.save(property);

    await this.audit.record({
      moduleName: AUDIT_MODULE.PROPERTIES,
      entityId: id,
      action: dto.status === PropertyStatus.ACTIVE ? AUDIT_ACTION.ACTIVATE : AUDIT_ACTION.DEACTIVATE,
      oldValue: { status: oldStatus },
      newValue: { status: saved.status },
      performedBy: actorId,
    });

    return saved;
  }

  async remove(id: number, actorId?: number) {
    const property = await this.properties.findOne({ where: { id } });
    if (!property) throw new NotFoundException(ERROR_MESSAGES.PROPERTY_NOT_FOUND);

    await this.properties.softRemove(property);

    await this.audit.record({
      moduleName: AUDIT_MODULE.PROPERTIES,
      entityId: id,
      action: AUDIT_ACTION.DELETE,
      oldValue: { name: property.name, code: property.code, status: property.status },
      performedBy: actorId,
    });

    return { deleted: true };
  }

  async findOneEntity(id: number): Promise<Property> {
    const property = await this.properties.findOne({ where: { id } });
    if (!property) throw new NotFoundException(ERROR_MESSAGES.PROPERTY_NOT_FOUND);
    return property;
  }

  /** Phase 4 ("Client Data Management") bulk import — same thin shape as
   *  CommunityService.importCommunities (see that method's own doc comment, community.service.ts):
   *  `parseImportWorkbook` does only the mechanical xlsx parsing, and every row's actual validation and
   *  creation goes through the EXISTING `create()` above, reusing its duplicate-code check, business-code
   *  generation, and audit logging rather than re-deriving any of it. Each row is created and audited
   *  independently: one bad row never blocks any other row.
   *
   *  The one thing this method does that `create()` doesn't: resolve the 'Community' and 'Phase' template
   *  columns — free-text name-or-code — into the numeric communityId/phaseId `create()` actually expects.
   *  That resolution is a read-only, by-name-or-code lookup against the Community/Phase repositories,
   *  reached the same way ProviderAssignmentService reaches them (`this.dataSource.getRepository(...)`,
   *  see provider.module.ts's own comment) rather than through CommunityService/PhaseService, which only
   *  resolve by id. It deliberately does NOT replicate `create()`'s own phase/community consistency check
   *  (`resolvePhase`): a Phase that resolves to a real row here but belongs to a different Community is
   *  still handed to `create()`, whose own `resolvePhase` throws ConflictException
   *  (PHASE_COMMUNITY_MISMATCH) — caught below and reported as reasonType MISMATCH, not OTHER, since it's
   *  a known, named failure mode. */
  async importProperties(fileBuffer: Buffer, fileName: string, mimeType: string | undefined, actorId?: number): Promise<ImportSummary> {
    const batchId = generateImportBatchId('IMP-PRP');
    const columns: ImportColumn<PropertyImportRow>[] = [
      { header: 'Community', field: 'community', required: true },
      { header: 'Phase', field: 'phase' },
      { header: 'Name', field: 'name', required: true },
      { header: 'Code', field: 'code', required: true },
      { header: 'Property Type', field: 'propertyType' },
      { header: 'Number Of Floors', field: 'numberOfFloors' },
      { header: 'Status', field: 'status' },
      { header: 'Description', field: 'description' },
      { header: 'Location', field: 'location' },
      { header: 'Address', field: 'address' },
      { header: 'City', field: 'city' },
      { header: 'State', field: 'state' },
      { header: 'Zip Code', field: 'zipCode' },
      { header: 'Country', field: 'country' },
      { header: 'Contact Person', field: 'contactPerson' },
      { header: 'Contact Email', field: 'contactEmail' },
      { header: 'Contact Phone', field: 'contactPhone' },
    ];
    const rows = await parseImportWorkbook<PropertyImportRow>(fileBuffer, fileName, mimeType, columns);

    const communityRepo = this.dataSource.getRepository(Community);
    const phaseRepo = this.dataSource.getRepository(Phase);

    const failedRecords: ImportFailedRecord[] = [];
    const importedIds: number[] = [];

    for (const row of rows) {
      const values = row.values as Record<string, string | null>;

      const communityValue = row.values.community ?? null;
      const community = communityValue
        ? await communityRepo.findOne({ where: [{ code: communityValue }, { name: communityValue }] })
        : null;
      if (!community) {
        failedRecords.push({
          rowNumber: row.rowNumber,
          reason: communityValue ? `Community "${communityValue}" was not found` : 'Community is required',
          reasonType: ImportFailureReason.NOT_FOUND,
          values,
        });
        continue;
      }

      const phaseValue = row.values.phase ?? null;
      let phaseId: number | undefined;
      if (phaseValue) {
        const phase = await phaseRepo.findOne({ where: [{ code: phaseValue }, { name: phaseValue }] });
        if (!phase) {
          failedRecords.push({
            rowNumber: row.rowNumber,
            reason: `Phase "${phaseValue}" was not found`,
            reasonType: ImportFailureReason.NOT_FOUND,
            values,
          });
          continue;
        }
        phaseId = phase.id;
      }

      const dto = plainToInstance(CreatePropertyDto, {
        communityId: community.id,
        phaseId,
        name: row.values.name ?? undefined,
        code: row.values.code ?? undefined,
        propertyType: row.values.propertyType ?? undefined,
        numberOfFloors: row.values.numberOfFloors ?? undefined,
        status: row.values.status ?? undefined,
        description: row.values.description ?? undefined,
        location: row.values.location ?? undefined,
        address: row.values.address ?? undefined,
        city: row.values.city ?? undefined,
        state: row.values.state ?? undefined,
        zipCode: row.values.zipCode ?? undefined,
        country: row.values.country ?? undefined,
        contactPerson: row.values.contactPerson ?? undefined,
        contactEmail: row.values.contactEmail ?? undefined,
        contactPhone: row.values.contactPhone ?? undefined,
      });
      const violations = await validate(dto);
      if (violations.length > 0) {
        failedRecords.push({
          rowNumber: row.rowNumber,
          reason: violations.map((v) => Object.values(v.constraints ?? {}).join('; ')).join('; '),
          reasonType: ImportFailureReason.OTHER,
          values,
        });
        continue;
      }

      try {
        const created = await this.create(dto, actorId);
        importedIds.push(created.id);
      } catch (error) {
        let reasonType = ImportFailureReason.OTHER;
        if (error instanceof ConflictException) {
          reasonType = error.message === ERROR_MESSAGES.PHASE_COMMUNITY_MISMATCH
            ? ImportFailureReason.MISMATCH
            : ImportFailureReason.DUPLICATE;
        }
        const reason = error instanceof Error ? error.message : 'Failed to create this row';
        failedRecords.push({ rowNumber: row.rowNumber, reason, reasonType, values });
      }
    }

    return {
      batchId,
      fileName,
      importType: 'property',
      totalRows: rows.length,
      successfulRows: importedIds.length,
      failedRows: failedRecords.length,
      importedIds,
      failedRecords,
    };
  }
}
