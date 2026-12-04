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
import { applySearch } from '../../common/utils/search-text.util';
import { applySort } from '../../common/utils/sort.util';
import {
  codeNameLookup,
  createImportParentResolver,
  generateImportBatchId,
  ImportColumn,
  ImportFailedRecord,
  ImportFailureReason,
  ImportSummary,
  parseImportWorkbook,
} from '../../common/utils/bulk-import.util';
import { CommunityService } from '../community/community.service';
import { Community } from '../community/entities/community.entity';
import { Unit } from '../unit/entities/unit.entity';
import {
  CreatePropertyDto,
  PROPERTY_SEARCH_COLUMNS,
  PROPERTY_SORT_COLUMNS,
  PropertyQueryDto,
  UpdatePropertyDto,
} from './dto/create-property.dto';
import { PropertyDetailDto, PropertyListDto, PropertyStatsDto } from './dto/property-response.dto';
import { Property, PropertyStatus, PropertyType } from './entities/property.entity';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { AUDIT_MODULE, AUDIT_ACTION } from '../../audit/audit.constants';
import { SORT_ORDER } from '../../common/constants/sort.constants';

/** The bulk-import template's column set — a flat, all-string shape (every cell comes back as a trimmed
 *  string or null from `parseImportWorkbook`). `community` is free-text name-or-code and is
 *  resolved to an id by `importProperties()` itself (see its own doc comment); every other field is coerced
 *  into `CreatePropertyDto`'s real types via `plainToInstance` + `validate()`, same as Community's import. */
interface PropertyImportRow {
  community: string;
  name: string;
  propertyCode: string;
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
    private readonly audit: AuditService,
    private readonly dataSource: DataSource,
  ) {}

  /** `actor`: optional — when given (Phase 2's sync orchestrator passes SYSTEM_ACTOR), the audit entry uses
   *  it instead of `actorId`. Every existing caller omits it and behaves byte-for-byte as before. */
  async create(dto: CreatePropertyDto, actorId?: number, actor?: Actor) {
    // a deleted property keeps its code (unique index), so it counts as taken
    const existing = await this.properties.findOne({ where: { propertyCode: dto.propertyCode }, withDeleted: true });
    if (existing) throw new ConflictException(ERROR_MESSAGES.PROPERTY_CODE_ALREADY_EXISTS);

    const community = await this.communities.findOneEntity(dto.communityId);

    return this.dataSource.transaction(async (manager) => {
      const property = manager.create(Property, {
        ...dto,
        community,
        propertyType: dto.propertyType ?? PropertyType.RESIDENTIAL,
        numberOfFloors: dto.numberOfFloors ?? 1,
        status: dto.status ?? PropertyStatus.ACTIVE,
      });
      const saved = await manager.save(Property, property);

      await this.audit.record({
        moduleName: AUDIT_MODULE.PROPERTIES,
        entityId: saved.id,
        action: AUDIT_ACTION.CREATE,
        newValue: { name: saved.name, propertyCode: saved.propertyCode, status: saved.status, communityId: saved.community?.id },
        performedBy: actorId,
      }, undefined, actor);

      return saved;
    });
  }

  /** The Properties list's statistics: how many properties there are in all and of each type. Plain counts — no business rule — of the same rows GET /properties lists (the repository leaves
   *  soft-deleted ones out), so a figure on the cards can never disagree with the list. */
  async getStats(): Promise<PropertyStatsDto> {
    const rows = await this.properties
      .createQueryBuilder('p')
      .select('p.propertyType', 'propertyType')
      .addSelect('COUNT(*)', 'count')
      .groupBy('p.propertyType')
      .getRawMany<{ propertyType: string; count: string }>();
    const countOf = (type: PropertyType) => Number(rows.find((row) => row.propertyType === type)?.count ?? 0);
    return {
      totalProperties: rows.reduce((sum, row) => sum + Number(row.count), 0),
      residentialProperties: countOf(PropertyType.RESIDENTIAL),
      commercialProperties: countOf(PropertyType.COMMERCIAL),
      mixedProperties: countOf(PropertyType.MIXED),
    };
  }

  async findAll(query: PropertyQueryDto) {
    const { communityId, propertyType, status, search } = query;

    const qb = this.properties
      .createQueryBuilder('p')
      .select(['p.id', 'p.name', 'p.propertyCode', 'p.propertyType', 'p.numberOfFloors', 'p.status', 'p.createdAt'])
      .leftJoin('p.community', 'community')
      .addSelect(['community.id', 'community.name'])
      .loadRelationCountAndMap('p.totalUnits', 'p.units', 'u', (sub) =>
        sub.where('u.deleted_at IS NULL'),
      );
    // ORDER BY only ever from the allowlist; every search word is a bound, wildcard-escaped LIKE (common/utils/sort.util.ts, search-text.util.ts).
    applySort(qb, PROPERTY_SORT_COLUMNS, query, { key: 'createdAt' });

    applySearch(qb, PROPERTY_SEARCH_COLUMNS, search);
    if (communityId) qb.andWhere('p.community = :communityId', { communityId });
    if (propertyType) qb.andWhere('p.propertyType = :propertyType', { propertyType });
    if (status) qb.andWhere('p.status = :status', { status });

    const result = await paginate(qb, query);
    const items: PropertyListDto[] = result.items.map((p: any) => ({
      id: p.id,
      name: p.name,
      propertyCode: p.propertyCode,
      propertyType: p.propertyType,
      numberOfFloors: p.numberOfFloors,
      totalUnits: p.totalUnits ?? 0,
      status: p.status,
      createdDate: (p.createdAt as Date)?.toISOString() ?? '',
      communityId: p.community?.id,
      communityName: p.community?.name,
    }));
    return { items, pagination: result.pagination };
  }

  async findOne(id: number): Promise<PropertyDetailDto> {
    const property = await this.properties.findOne({
      where: { id },
      relations: { community: true },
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
          SUM(CASE WHEN occupancy_status = 'vacant'   THEN 1 ELSE 0 END)         AS vacantUnits,
          SUM(CASE WHEN occupancy_status = 'unknown'  THEN 1 ELSE 0 END)         AS unknownUnits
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
      propertyCode: property.propertyCode,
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
      totalUnits: Number(row.totalUnits ?? 0),
      residentialUnits: Number(row.residentialUnits ?? 0),
      commercialUnits: Number(row.commercialUnits ?? 0),
      occupiedUnits: Number(row.occupiedUnits ?? 0),
      vacantUnits: Number(row.vacantUnits ?? 0),
      unknownUnits: Number(row.unknownUnits ?? 0),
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
      relations: { community: true },
    });
    if (!property) throw new NotFoundException(ERROR_MESSAGES.PROPERTY_NOT_FOUND);

    if (dto.propertyCode && dto.propertyCode !== property.propertyCode) {
      // a deleted property keeps its code (unique index), so it counts as taken
      const exists = await this.properties.findOne({ where: { propertyCode: dto.propertyCode }, withDeleted: true });
      if (exists && exists.id !== id) throw new ConflictException(ERROR_MESSAGES.PROPERTY_CODE_ALREADY_EXISTS);
    }

    if (dto.communityId && dto.communityId !== property.community?.id) {
      property.community = await this.communities.findOneEntity(dto.communityId);
    }

    const oldValue = { name: property.name, propertyCode: property.propertyCode, status: property.status };
    Object.assign(property, dto);
    const saved = await this.properties.save(property);

    await this.audit.record({
      moduleName: AUDIT_MODULE.PROPERTIES,
      entityId: id,
      action: AUDIT_ACTION.UPDATE,
      oldValue,
      newValue: { name: saved.name, propertyCode: saved.propertyCode, status: saved.status },
      performedBy: actorId,
    }, undefined, actor);

    return saved;
  }

  async findOneEntity(id: number): Promise<Property> {
    const property = await this.properties.findOne({ where: { id } });
    if (!property) throw new NotFoundException(ERROR_MESSAGES.PROPERTY_NOT_FOUND);
    return property;
  }

  /** Phase 4 ("Client Data Management") bulk import — same thin shape as
   *  CommunityService.importCommunities (see that method's own doc comment, community.service.ts):
   *  `parseImportWorkbook` does only the mechanical xlsx parsing, and every row's actual validation and
   *  creation goes through the EXISTING `create()` above, reusing its duplicate-code check
   *  and audit logging rather than re-deriving any of it. Each row is created and audited
   *  independently: one bad row never blocks any other row.
   *
   *  The one thing this method does that `create()` doesn't: resolve the 'Community' template column —
   *  free-text name-or-code — into the numeric communityId `create()` actually expects. That resolution is a
   *  read-only, by-name-or-code lookup against the Community repository, reached directly through
   *  `this.dataSource.getRepository(...)` rather than through CommunityService, which only resolves by id.
   *
   *  The parent resolves through the shared createImportParentResolver (bulk-import.util.ts): by CODE
   *  first (globally unique), else by NAME only when exactly one row carries it. Names are NOT unique, so an
   *  ambiguous Community name fails the row and asks for the code instead of guessing. */
  async importProperties(fileBuffer: Buffer, fileName: string, mimeType: string | undefined, actorId?: number): Promise<ImportSummary> {
    const batchId = generateImportBatchId('IMP-PRP');
    const columns: ImportColumn<PropertyImportRow>[] = [
      { header: 'Community', field: 'community', required: true },
      { header: 'Name', field: 'name', required: true },
      { header: 'Code', field: 'propertyCode', required: true },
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

    const resolveCommunity = createImportParentResolver(codeNameLookup('Community', this.dataSource.getRepository(Community), 'communityCode'));

    const failedRecords: ImportFailedRecord[] = [];
    const importedIds: number[] = [];

    for (const row of rows) {
      const values = row.values as Record<string, string | null>;

      const community = await resolveCommunity(row.values.community);
      if ('failure' in community) {
        failedRecords.push({ rowNumber: row.rowNumber, ...community.failure, values });
        continue;
      }

      const dto = plainToInstance(CreatePropertyDto, {
        communityId: community.entity.id,
        name: row.values.name ?? undefined,
        propertyCode: row.values.propertyCode ?? undefined,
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
        if (error instanceof ConflictException) reasonType = ImportFailureReason.DUPLICATE;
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
