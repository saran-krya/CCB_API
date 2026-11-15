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
import {
  CreateDevelopmentDto,
  DevelopmentQueryDto,
  UpdateDevelopmentDto,
  UpdateDevelopmentStatusDto,
} from './dto/create-development.dto';
import { DevelopmentDetailDto, DevelopmentListDto } from './dto/development-response.dto';
import { Development, DevelopmentStatus } from './entities/development.entity';
import { StatusSource } from '../../common/entities/status-source.enum';
import { AUDIT_MODULE, AUDIT_ACTION } from '../../audit/audit.constants';
import { SORT_ORDER } from '../../common/constants/sort.constants';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { LOCK_MODE } from '../../common/constants/database.constants';

/** The bulk-import template's column set — a flat, all-string shape (every cell comes back as a trimmed
 *  string or null from `parseImportWorkbook`); coerced into `CreateDevelopmentDto`'s real types via
 *  `plainToInstance` + `validate()` before ever reaching `create()`. `community` is the one field that
 *  isn't a direct DTO field — it's the Community column's raw text, resolved to a `communityId` by
 *  name-or-code before the DTO is built (see `importDevelopments()` below). */
interface DevelopmentImportRow {
  community: string;
  name: string;
  code: string;
  status: string;
  description: string;
  location: string;
  contactPerson: string;
  contactEmail: string;
  contactPhone: string;
}

@Injectable()
export class DevelopmentService {
  constructor(
    @InjectRepository(Development)
    private readonly developments: Repository<Development>,
    @InjectRepository(Phase)
    private readonly phases: Repository<Phase>,
    @InjectRepository(Community)
    private readonly communityRepository: Repository<Community>,
    private readonly communities: CommunityService,
    private readonly audit: AuditService,
    private readonly dataSource: DataSource,
  ) {}

  /** `actor`: optional — when given (Phase 2's sync orchestrator passes SYSTEM_ACTOR), the audit entry uses
   *  it instead of `actorId`. Every existing caller omits it and behaves byte-for-byte as before. */
  async create(dto: CreateDevelopmentDto, actorId?: number, actor?: Actor) {
    const existing = await this.developments.findOne({ where: { code: dto.code } });
    if (existing) throw new ConflictException(ERROR_MESSAGES.DEVELOPMENT_CODE_ALREADY_EXISTS);

    const community = await this.communities.findOneEntity(dto.communityId);

    return this.dataSource.transaction(async (manager) => {
      const entity = manager.create(Development, {
        ...dto,
        community,
        status: dto.status ?? DevelopmentStatus.ACTIVE,
      });
      const saved = await manager.save(Development, entity);

      saved.businessCode = `DEV-${String(saved.id).padStart(6, '0')}`;
      await manager.save(Development, saved);

      await this.audit.record({
        moduleName: AUDIT_MODULE.DEVELOPMENTS,
        entityId: saved.id,
        action: AUDIT_ACTION.CREATE,
        newValue: { name: saved.name, code: saved.code, communityId: community.id, status: saved.status },
        performedBy: actorId,
      }, undefined, actor);

      return saved;
    });
  }

  async findAll(query: DevelopmentQueryDto) {
    const { status, communityId, search, sortBy, sortOrder } = query;

    const qb = this.developments
      .createQueryBuilder('d')
      .innerJoin('d.community', 'c')
      .select([
        'd.id', 'd.name', 'd.code', 'd.businessCode', 'd.status',
        'd.location', 'd.createdAt', 'c.id', 'c.name',
      ])
      .loadRelationCountAndMap('d.totalPhases', 'd.phases', 'ph', (sub) =>
        sub.where('ph.deleted_at IS NULL'),
      )
      .orderBy(`d.${sortBy ?? 'createdAt'}`, sortOrder ?? SORT_ORDER.DESC);

    if (search) {
      qb.andWhere('(d.name LIKE :s OR d.code LIKE :s OR d.businessCode LIKE :s)', { s: `%${search}%` });
    }
    if (status) qb.andWhere('d.status = :status', { status });
    if (communityId) qb.andWhere('c.id = :communityId', { communityId });

    const result = await paginate(qb, query);

    const items: DevelopmentListDto[] = result.items.map((d: any) => ({
      id: d.id,
      name: d.name,
      code: d.code,
      businessCode: d.businessCode ?? null,
      communityId: d.community.id,
      communityName: d.community.name,
      location: d.location ?? null,
      totalPhases: d.totalPhases ?? 0,
      status: d.status,
      createdDate: (d.createdAt as Date)?.toISOString() ?? '',
    }));
    return { items, pagination: result.pagination };
  }

  async findOne(id: number): Promise<DevelopmentDetailDto> {
    const development = await this.developments.findOne({ where: { id }, relations: { community: true } });
    if (!development) throw new NotFoundException(ERROR_MESSAGES.DEVELOPMENT_NOT_FOUND);

    const phases = await this.phases.find({
      where: { development: { id } },
      order: { createdAt: SORT_ORDER.DESC },
    });

    let propertyCountMap: Record<number, number> = {};
    if (phases.length > 0) {
      const ids = phases.map((p) => p.id);
      const rows = await this.dataSource.query<Array<{ phase_id: number; cnt: string }>>(
        `SELECT phase_id, COUNT(id) AS cnt FROM properties
         WHERE phase_id IN (${ids.map(() => '?').join(',')}) AND deleted_at IS NULL
         GROUP BY phase_id`,
        ids,
      );
      propertyCountMap = Object.fromEntries(rows.map((r) => [r.phase_id, Number(r.cnt)]));
    }

    return {
      id: development.id,
      name: development.name,
      code: development.code,
      businessCode: development.businessCode ?? null,
      communityId: development.community.id,
      communityName: development.community.name,
      status: development.status,
      description: development.description ?? null,
      location: development.location ?? null,
      contactPerson: development.contactPerson ?? null,
      contactEmail: development.contactEmail ?? null,
      contactPhone: development.contactPhone ?? null,
      createdDate: development.createdAt?.toISOString() ?? '',
      totalPhases: phases.length,
      phases: phases.map((p) => ({
        id: p.id,
        name: p.name,
        code: p.code,
        status: p.status,
        totalProperties: propertyCountMap[p.id] ?? 0,
      })),
    };
  }

  /** `actor`: optional — when given (Phase 2's sync orchestrator passes SYSTEM_ACTOR), it is used for the
   *  audit row's performedBy/actorType instead of `actorId`. Every existing caller omits it and behaves
   *  byte-for-byte as before. */
  async update(id: number, dto: UpdateDevelopmentDto, actorId?: number, actor?: Actor) {
    const development = await this.findOneEntity(id);

    if (dto.code && dto.code !== development.code) {
      const exists = await this.developments.findOne({ where: { code: dto.code } });
      if (exists) throw new ConflictException(ERROR_MESSAGES.DEVELOPMENT_CODE_ALREADY_EXISTS);
    }

    const { communityId, ...rest } = dto;
    if (communityId && communityId !== development.community.id) {
      development.community = await this.communities.findOneEntity(communityId);
    }

    const oldValue = { name: development.name, code: development.code, status: development.status };
    Object.assign(development, rest);
    const saved = await this.developments.save(development);

    await this.audit.record({
      moduleName: AUDIT_MODULE.DEVELOPMENTS,
      entityId: id,
      action: AUDIT_ACTION.UPDATE,
      oldValue,
      newValue: { name: saved.name, code: saved.code, status: saved.status },
      performedBy: actorId,
    }, undefined, actor);

    return saved;
  }

  async updateStatus(id: number, dto: UpdateDevelopmentStatusDto, actorId?: number) {
    const development = await this.findOneEntity(id);
    const oldStatus = development.status;
    development.status = dto.status;
    development.statusSource = StatusSource.MANUAL;
    const saved = await this.developments.save(development);

    await this.audit.record({
      moduleName: AUDIT_MODULE.DEVELOPMENTS,
      entityId: id,
      action: dto.status === DevelopmentStatus.ACTIVE ? AUDIT_ACTION.ACTIVATE : AUDIT_ACTION.DEACTIVATE,
      oldValue: { status: oldStatus },
      newValue: { status: saved.status },
      performedBy: actorId,
    });

    return saved;
  }

  /** Blocks (409) deletion while any non-soft-deleted Phase still belongs to this Development — same
   *  reasoning and shape as PropertyService.remove()/UnitService.remove() (and ultimately
   *  RoleService.remove()'s own dependency-check pattern): a Development that still has real Phases
   *  under it must not be allowed to disappear out from under them. The dependency check and the
   *  soft-delete run in the SAME transaction, and the Development row is locked
   *  (PESSIMISTIC_WRITE) before counting dependents, so a concurrent create-Phase-under-this-
   *  development request is serialized against this delete rather than racing it — the same lock
   *  primitive UserRoleService already uses elsewhere in this codebase for an equivalent purpose. */
  async remove(id: number, actorId?: number) {
    const result = await this.dataSource.transaction(async (manager) => {
      const development = await manager
        .getRepository(Development)
        .createQueryBuilder('d')
        .where('d.id = :id', { id })
        .setLock(LOCK_MODE.PESSIMISTIC_WRITE)
        .getOne();
      if (!development) throw new NotFoundException(ERROR_MESSAGES.DEVELOPMENT_NOT_FOUND);

      const activePhaseCount = await manager.getRepository(Phase).count({
        where: { development: { id } },
      });
      if (activePhaseCount > 0) {
        throw new ConflictException(
          `This development has ${activePhaseCount} active phase${activePhaseCount === 1 ? '' : 's'} — delete or reassign them before deleting the development.`,
        );
      }

      await manager.getRepository(Development).softRemove(development);
      return development;
    });

    await this.audit.record({
      moduleName: AUDIT_MODULE.DEVELOPMENTS,
      entityId: id,
      action: AUDIT_ACTION.DELETE,
      oldValue: { name: result.name, code: result.code, status: result.status },
      performedBy: actorId,
    });

    return { deleted: true };
  }

  async findOneEntity(id: number): Promise<Development> {
    const development = await this.developments.findOne({ where: { id }, relations: { community: true } });
    if (!development) throw new NotFoundException(ERROR_MESSAGES.DEVELOPMENT_NOT_FOUND);
    return development;
  }

  /** Phase 4 ("Client Data Management") bulk import — mirrors CommunityService.importCommunities() (see
   *  its own doc comment, community.service.ts, for why this stays thin). The one thing Community's own
   *  importer didn't need: the "Community" column is free text (a name or a code), resolved to a
   *  `communityId` with the same `c.name = :name OR c.code = :name` query-builder shape MeterService's
   *  own import uses for its community/property resolution (meter.service.ts) — not a copy of that
   *  method, just the identical shape, mirrored. An unresolved Community fails that row with
   *  ImportFailureReason.NOT_FOUND specifically (not the generic OTHER class-validator catch-all) since
   *  a bad parent reference is a materially different problem than an invalid field. Every other row's
   *  actual validation and creation still goes entirely through the EXISTING `create()` above (the same
   *  method the single-record form uses) — reusing its duplicate-code check, business-code generation,
   *  and audit logging, not re-deriving any of it. Each row is created and audited independently: one bad
   *  row (an unresolved Community, a validation failure, a duplicate code) never blocks any other row. */
  async importDevelopments(fileBuffer: Buffer, fileName: string, mimeType: string | undefined, actorId?: number): Promise<ImportSummary> {
    const batchId = generateImportBatchId('IMP-DEV');
    const columns: ImportColumn<DevelopmentImportRow>[] = [
      { header: 'Community', field: 'community', required: true },
      { header: 'Name', field: 'name', required: true },
      { header: 'Code', field: 'code', required: true },
      { header: 'Status', field: 'status' },
      { header: 'Description', field: 'description' },
      { header: 'Location', field: 'location' },
      { header: 'Contact Person', field: 'contactPerson' },
      { header: 'Contact Email', field: 'contactEmail' },
      { header: 'Contact Phone', field: 'contactPhone' },
    ];
    const rows = await parseImportWorkbook<DevelopmentImportRow>(fileBuffer, fileName, mimeType, columns);

    const failedRecords: ImportFailedRecord[] = [];
    const importedIds: number[] = [];

    for (const row of rows) {
      let communityId: number | undefined;
      if (row.values.community) {
        const community = await this.communityRepository
          .createQueryBuilder('c')
          .where('c.name = :name OR c.code = :name', { name: row.values.community })
          .getOne();
        if (!community) {
          failedRecords.push({
            rowNumber: row.rowNumber,
            reason: `Community "${row.values.community}" not found`,
            reasonType: ImportFailureReason.NOT_FOUND,
            values: row.values as Record<string, string | null>,
          });
          continue;
        }
        communityId = community.id;
      }

      const dto = plainToInstance(CreateDevelopmentDto, {
        communityId,
        name: row.values.name ?? undefined,
        code: row.values.code ?? undefined,
        status: row.values.status ?? undefined,
        description: row.values.description ?? undefined,
        location: row.values.location ?? undefined,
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
      importType: 'development',
      totalRows: rows.length,
      successfulRows: importedIds.length,
      failedRows: failedRecords.length,
      importedIds,
      failedRecords,
    };
  }
}
