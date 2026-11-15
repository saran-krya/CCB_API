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
import { DevelopmentService } from '../development/development.service';
import { Development } from '../development/entities/development.entity';
import { Property } from '../property/entities/property.entity';
import {
  CreatePhaseDto,
  PhaseQueryDto,
  UpdatePhaseDto,
  UpdatePhaseStatusDto,
} from './dto/create-phase.dto';
import { PhaseDetailDto, PhaseListDto } from './dto/phase-response.dto';
import { Phase, PhaseStatus } from './entities/phase.entity';
import { StatusSource } from '../../common/entities/status-source.enum';
import { AUDIT_MODULE, AUDIT_ACTION } from '../../audit/audit.constants';
import { SORT_ORDER } from '../../common/constants/sort.constants';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { LOCK_MODE } from '../../common/constants/database.constants';

/** The bulk-import template's column set — a flat, all-string shape (every cell comes back as a trimmed
 *  string or null from `parseImportWorkbook`). `development` is free text (a Development's name OR code)
 *  resolved to a numeric `developmentId` by importPhases() itself — before `CreatePhaseDto` is ever
 *  constructed — the same "resolve the parent, then hand off to class-validator + the real create()"
 *  shape CommunityService.importCommunities() uses, just with an extra resolution step since Phase's own
 *  create() takes a parent ID, not a parent name. */
interface PhaseImportRow {
  development: string;
  name: string;
  code: string;
  status: string;
  description: string;
}

@Injectable()
export class PhaseService {
  // Phase 4: bulk-import's "Development" column is resolved by name-or-code via a direct repository
  // query — DevelopmentService's only lookup, findOneEntity(id), takes a numeric id, not free text (see
  // importPhases() below). Declared as its own non-optional field, assigned from an OPTIONAL trailing
  // constructor parameter (cast past the optional/non-optional mismatch) purely so this stays
  // source-compatible with the two call sites that already construct PhaseService directly with the
  // pre-Phase-4 5-argument shape (phase-remove-safety.spec.ts, phase-status-source.spec.ts) — neither
  // exercises importPhases(), so an undefined repository there is harmless.
  private readonly developmentsRepo: Repository<Development>;

  constructor(
    @InjectRepository(Phase)
    private readonly phases: Repository<Phase>,
    @InjectRepository(Property)
    private readonly properties: Repository<Property>,
    private readonly developments: DevelopmentService,
    private readonly audit: AuditService,
    private readonly dataSource: DataSource,
    @InjectRepository(Development)
    developmentsRepo?: Repository<Development>,
  ) {
    this.developmentsRepo = developmentsRepo as Repository<Development>;
  }

  /** `actor`: optional — when given (Phase 2's sync orchestrator passes SYSTEM_ACTOR), the audit entry uses
   *  it instead of `actorId`. Every existing caller omits it and behaves byte-for-byte as before. */
  async create(dto: CreatePhaseDto, actorId?: number, actor?: Actor) {
    const existing = await this.phases.findOne({ where: { code: dto.code } });
    if (existing) throw new ConflictException(ERROR_MESSAGES.PHASE_CODE_ALREADY_EXISTS);

    const development = await this.developments.findOneEntity(dto.developmentId);

    return this.dataSource.transaction(async (manager) => {
      const entity = manager.create(Phase, {
        ...dto,
        development,
        status: dto.status ?? PhaseStatus.ACTIVE,
      });
      const saved = await manager.save(Phase, entity);

      saved.businessCode = `PHS-${String(saved.id).padStart(6, '0')}`;
      await manager.save(Phase, saved);

      await this.audit.record({
        moduleName: AUDIT_MODULE.PHASES,
        entityId: saved.id,
        action: AUDIT_ACTION.CREATE,
        newValue: { name: saved.name, code: saved.code, developmentId: development.id, status: saved.status },
        performedBy: actorId,
      }, undefined, actor);

      return saved;
    });
  }

  async findAll(query: PhaseQueryDto) {
    const { status, developmentId, search, sortBy, sortOrder } = query;

    const qb = this.phases
      .createQueryBuilder('ph')
      .innerJoin('ph.development', 'd')
      .innerJoin('d.community', 'c')
      .select([
        'ph.id', 'ph.name', 'ph.code', 'ph.businessCode', 'ph.status',
        'ph.createdAt', 'd.id', 'd.name', 'c.id',
      ])
      .loadRelationCountAndMap('ph.totalProperties', 'ph.properties', 'p', (sub) =>
        sub.where('p.deleted_at IS NULL'),
      )
      .orderBy(`ph.${sortBy ?? 'createdAt'}`, sortOrder ?? SORT_ORDER.DESC);

    if (search) {
      qb.andWhere('(ph.name LIKE :s OR ph.code LIKE :s OR ph.businessCode LIKE :s)', { s: `%${search}%` });
    }
    if (status) qb.andWhere('ph.status = :status', { status });
    if (developmentId) qb.andWhere('d.id = :developmentId', { developmentId });

    const result = await paginate(qb, query);

    const items: PhaseListDto[] = result.items.map((p: any) => ({
      id: p.id,
      name: p.name,
      code: p.code,
      businessCode: p.businessCode ?? null,
      developmentId: p.development.id,
      developmentName: p.development.name,
      communityId: p.development.community.id,
      totalProperties: p.totalProperties ?? 0,
      status: p.status,
      createdDate: (p.createdAt as Date)?.toISOString() ?? '',
    }));
    return { items, pagination: result.pagination };
  }

  async findOne(id: number): Promise<PhaseDetailDto> {
    const phase = await this.phases.findOne({
      where: { id },
      relations: { development: { community: true } },
    });
    if (!phase) throw new NotFoundException(ERROR_MESSAGES.PHASE_NOT_FOUND);

    const properties = await this.properties.find({
      where: { phase: { id } },
      select: { id: true, name: true, code: true, status: true },
      order: { createdAt: SORT_ORDER.DESC },
    });

    return {
      id: phase.id,
      name: phase.name,
      code: phase.code,
      businessCode: phase.businessCode ?? null,
      developmentId: phase.development.id,
      developmentName: phase.development.name,
      communityId: phase.development.community.id,
      status: phase.status,
      description: phase.description ?? null,
      createdDate: phase.createdAt?.toISOString() ?? '',
      totalProperties: properties.length,
      properties: properties.map((p) => ({ id: p.id, name: p.name, code: p.code, status: p.status })),
    };
  }

  /** `actor`: optional — when given (Phase 2's sync orchestrator passes SYSTEM_ACTOR), it is used for the
   *  audit row's performedBy/actorType instead of `actorId`. Every existing caller omits it and behaves
   *  byte-for-byte as before. */
  async update(id: number, dto: UpdatePhaseDto, actorId?: number, actor?: Actor) {
    const phase = await this.findOneEntity(id);

    if (dto.code && dto.code !== phase.code) {
      const exists = await this.phases.findOne({ where: { code: dto.code } });
      if (exists) throw new ConflictException(ERROR_MESSAGES.PHASE_CODE_ALREADY_EXISTS);
    }

    const { developmentId, ...rest } = dto;
    if (developmentId && developmentId !== phase.development.id) {
      phase.development = await this.developments.findOneEntity(developmentId);
    }

    const oldValue = { name: phase.name, code: phase.code, status: phase.status };
    Object.assign(phase, rest);
    const saved = await this.phases.save(phase);

    await this.audit.record({
      moduleName: AUDIT_MODULE.PHASES,
      entityId: id,
      action: AUDIT_ACTION.UPDATE,
      oldValue,
      newValue: { name: saved.name, code: saved.code, status: saved.status },
      performedBy: actorId,
    }, undefined, actor);

    return saved;
  }

  async updateStatus(id: number, dto: UpdatePhaseStatusDto, actorId?: number) {
    const phase = await this.findOneEntity(id);
    const oldStatus = phase.status;
    phase.status = dto.status;
    phase.statusSource = StatusSource.MANUAL;
    const saved = await this.phases.save(phase);

    await this.audit.record({
      moduleName: AUDIT_MODULE.PHASES,
      entityId: id,
      action: dto.status === PhaseStatus.ACTIVE ? AUDIT_ACTION.ACTIVATE : AUDIT_ACTION.DEACTIVATE,
      oldValue: { status: oldStatus },
      newValue: { status: saved.status },
      performedBy: actorId,
    });

    return saved;
  }

  /** Blocks (409) deletion while any non-soft-deleted Property still references this Phase — same
   *  pattern as DevelopmentService.remove()/PropertyService.remove(). Locks the Phase row
   *  (PESSIMISTIC_WRITE) before counting dependent Properties, inside the same transaction as the
   *  soft-delete, so a concurrent "assign this property to this phase" request is serialized
   *  against the delete rather than racing it. */
  async remove(id: number, actorId?: number) {
    const result = await this.dataSource.transaction(async (manager) => {
      const phase = await manager
        .getRepository(Phase)
        .createQueryBuilder('ph')
        .where('ph.id = :id', { id })
        .setLock(LOCK_MODE.PESSIMISTIC_WRITE)
        .getOne();
      if (!phase) throw new NotFoundException(ERROR_MESSAGES.PHASE_NOT_FOUND);

      const activePropertyCount = await manager.getRepository(Property).count({
        where: { phase: { id } },
      });
      if (activePropertyCount > 0) {
        throw new ConflictException(
          `This phase has ${activePropertyCount} active propert${activePropertyCount === 1 ? 'y' : 'ies'} assigned to it — unassign or delete them before deleting the phase.`,
        );
      }

      await manager.getRepository(Phase).softRemove(phase);
      return phase;
    });

    await this.audit.record({
      moduleName: AUDIT_MODULE.PHASES,
      entityId: id,
      action: AUDIT_ACTION.DELETE,
      oldValue: { name: result.name, code: result.code, status: result.status },
      performedBy: actorId,
    });

    return { deleted: true };
  }

  async findOneEntity(id: number): Promise<Phase> {
    const phase = await this.phases.findOne({ where: { id }, relations: { development: { community: true } } });
    if (!phase) throw new NotFoundException(ERROR_MESSAGES.PHASE_NOT_FOUND);
    return phase;
  }

  /** Phase 4 ("Client Data Management") bulk import — see src/common/utils/bulk-import.util.ts's own doc
   *  comment for why this is deliberately thin: `parseImportWorkbook` does only the mechanical xlsx
   *  parsing, and every row's actual validation and creation goes through the EXISTING `create()` above
   *  (the same method the single-record form uses) — reusing its duplicate-code check, business-code
   *  generation, and audit logging, not re-deriving any of it. The one piece `create()` can't do for us —
   *  turning the sheet's free-text "Development" column into the numeric `developmentId` `create()`
   *  expects — happens here, by looking the text up against both Development.name and Development.code
   *  (whichever the uploader typed). A row whose Development isn't found fails immediately with
   *  reasonType NOT_FOUND, without ever touching class-validator or create(). Each row is created and
   *  audited independently: one bad row (an unresolved Development, a validation failure, a duplicate
   *  code) never blocks any other row, mirroring the Meter importer's own partial-success philosophy
   *  (meter.service.ts) and CommunityService.importCommunities() above it. */
  async importPhases(fileBuffer: Buffer, fileName: string, mimeType: string | undefined, actorId?: number): Promise<ImportSummary> {
    const batchId = generateImportBatchId('IMP-PHS');
    const columns: ImportColumn<PhaseImportRow>[] = [
      { header: 'Development', field: 'development', required: true },
      { header: 'Name', field: 'name', required: true },
      { header: 'Code', field: 'code', required: true },
      { header: 'Status', field: 'status' },
      { header: 'Description', field: 'description' },
    ];
    const rows = await parseImportWorkbook<PhaseImportRow>(fileBuffer, fileName, mimeType, columns);

    const failedRecords: ImportFailedRecord[] = [];
    const importedIds: number[] = [];

    for (const row of rows) {
      const developmentRef = row.values.development ?? null;
      const development = developmentRef
        ? await this.developmentsRepo.findOne({ where: [{ name: developmentRef }, { code: developmentRef }] })
        : null;
      if (!development) {
        failedRecords.push({
          rowNumber: row.rowNumber,
          reason: `Development "${developmentRef ?? ''}" not found (checked by name and by code)`,
          reasonType: ImportFailureReason.NOT_FOUND,
          values: row.values as Record<string, string | null>,
        });
        continue;
      }

      const dto = plainToInstance(CreatePhaseDto, {
        developmentId: development.id,
        name: row.values.name ?? undefined,
        code: row.values.code ?? undefined,
        status: row.values.status ?? undefined,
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
        importedIds.push((created as Phase).id);
      } catch (error) {
        const reasonType = error instanceof ConflictException ? ImportFailureReason.DUPLICATE : ImportFailureReason.OTHER;
        const reason = error instanceof Error ? error.message : 'Failed to create this row';
        failedRecords.push({ rowNumber: row.rowNumber, reason, reasonType, values: row.values as Record<string, string | null> });
      }
    }

    return {
      batchId,
      fileName,
      importType: 'phase',
      totalRows: rows.length,
      successfulRows: importedIds.length,
      failedRows: failedRecords.length,
      importedIds,
      failedRecords,
    };
  }
}
