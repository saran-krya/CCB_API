import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { paginate } from '../../common/utils/pagination.util';
import { LOCK_MODE } from '../../common/constants/database.constants';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { AUDIT_MODULE, AUDIT_ACTION } from '../../audit/audit.constants';
import { SORT_ORDER } from '../../common/constants/sort.constants';
import { Community } from '../community/entities/community.entity';
import { Property } from '../property/entities/property.entity';
import { ProviderService } from './provider.service';
import { CspAssignmentSettingsService } from './csp-assignment-settings.service';
import { CspAssignmentMode } from './entities/csp-assignment-settings.entity';
import {
  CreateProviderAssignmentDto,
  ProviderAssignmentQueryDto,
  UpdateProviderAssignmentDto,
  UpdateProviderAssignmentStatusDto,
} from './dto/create-provider-assignment.dto';
import { ProviderAssignmentDto, ResolvedProviderDto } from './dto/provider-assignment-response.dto';
import {
  ProviderAssignment,
  ProviderAssignmentStatus,
} from './entities/provider-assignment.entity';
import { ProviderRole } from './entities/provider-role.entity';

const OPEN_ENDED_SENTINEL = '9999-12-31';

@Injectable()
export class ProviderAssignmentService {
  constructor(
    @InjectRepository(ProviderAssignment)
    private readonly assignments: Repository<ProviderAssignment>,
    private readonly providers: ProviderService,
    private readonly cspSettings: CspAssignmentSettingsService,
    private readonly audit: AuditService,
    private readonly dataSource: DataSource,
  ) {}

  private toDto(a: ProviderAssignment): ProviderAssignmentDto {
    return {
      id: a.id,
      providerId: a.providerId,
      providerName: a.provider?.name ?? '',
      role: a.role,
      communityId: a.communityId,
      communityName: a.community?.name ?? '',
      propertyId: a.propertyId ?? null,
      propertyName: a.property?.name ?? null,
      status: a.status,
      effectiveFrom: a.effectiveFrom,
      effectiveTo: a.effectiveTo ?? null,
      notes: a.notes ?? null,
      createdDate: a.createdAt?.toISOString() ?? '',
    };
  }

  /**
   * Property-level scope assignments (an override) are ALWAYS held to a single active, non-
   * overlapping assignment per role, regardless of the global CSP policy — an override's entire
   * purpose is to be the one unambiguous answer for that Property; a community-wide scope follows
   * the persisted CspAssignmentMode for role=CSP, and is always single for role=BSP (no dynamic
   * BSP policy was requested — see CspAssignmentSettings' own doc comment). This is independent per
   * role: a Provider holding both CSP and BSP for the same Community has two separate assignment
   * rows, each conflict-checked on its own.
   */
  private async conflictCheckApplies(role: ProviderRole, propertyId: number | undefined | null): Promise<boolean> {
    if (propertyId != null) return true;
    if (role === ProviderRole.BSP) return true;
    return (await this.cspSettings.getMode()) === CspAssignmentMode.SINGLE;
  }

  private validateDateRange(effectiveFrom: string, effectiveTo?: string | null): void {
    if (effectiveTo && effectiveTo < effectiveFrom) {
      throw new BadRequestException(ERROR_MESSAGES.PROVIDER_ASSIGNMENT_INVALID_DATE_RANGE);
    }
  }

  async create(dto: CreateProviderAssignmentDto, actorId?: number): Promise<ProviderAssignmentDto> {
    this.validateDateRange(dto.effectiveFrom, dto.effectiveTo);

    if (!(await this.providers.holdsRole(dto.providerId, dto.role))) {
      throw new BadRequestException(ERROR_MESSAGES.PROVIDER_LACKS_ROLE);
    }

    const saved = await this.dataSource.transaction(async (manager) => {
      // Locks the Community row (and the Property row, if this is a property-level override)
      // BEFORE checking for conflicts — serializes two concurrent requests for the exact same
      // scope+role against each other, including the "first assignment ever for this scope" race
      // a bare COUNT-then-INSERT could otherwise lose (there is nothing yet to lock without this).
      // Same lock-the-parent pattern already proven by DevelopmentService/PhaseService.remove().
      const community = await manager
        .getRepository(Community)
        .createQueryBuilder('c')
        .where('c.id = :id', { id: dto.communityId })
        .setLock(LOCK_MODE.PESSIMISTIC_WRITE)
        .getOne();
      if (!community) throw new NotFoundException(ERROR_MESSAGES.COMMUNITY_NOT_FOUND);

      if (dto.propertyId != null) {
        const property = await manager
          .getRepository(Property)
          .createQueryBuilder('p')
          .leftJoinAndSelect('p.community', 'community')
          .where('p.id = :id', { id: dto.propertyId })
          .setLock(LOCK_MODE.PESSIMISTIC_WRITE)
          .getOne();
        if (!property) throw new NotFoundException(ERROR_MESSAGES.PROPERTY_NOT_FOUND);
        if (property.community.id !== dto.communityId) {
          throw new ConflictException(ERROR_MESSAGES.PROPERTY_ASSIGNMENT_COMMUNITY_MISMATCH);
        }
      }

      if (await this.conflictCheckApplies(dto.role, dto.propertyId)) {
        const scopeQb = manager
          .getRepository(ProviderAssignment)
          .createQueryBuilder('a')
          .where('a.role = :role', { role: dto.role })
          .andWhere('a.communityId = :communityId', { communityId: dto.communityId })
          .andWhere('a.status = :active', { active: ProviderAssignmentStatus.ACTIVE })
          .andWhere('a.effectiveFrom <= :newTo', { newTo: dto.effectiveTo ?? OPEN_ENDED_SENTINEL })
          .andWhere('COALESCE(a.effectiveTo, :sentinel) >= :newFrom', {
            sentinel: OPEN_ENDED_SENTINEL,
            newFrom: dto.effectiveFrom,
          });
        if (dto.propertyId != null) {
          scopeQb.andWhere('a.propertyId = :propertyId', { propertyId: dto.propertyId });
        } else {
          scopeQb.andWhere('a.propertyId IS NULL');
        }
        const conflicting = await scopeQb.getOne();
        if (conflicting) throw new ConflictException(ERROR_MESSAGES.PROVIDER_ASSIGNMENT_CONFLICT);
      }

      const entity = manager.create(ProviderAssignment, {
        providerId: dto.providerId,
        role: dto.role,
        communityId: dto.communityId,
        propertyId: dto.propertyId ?? null,
        status: ProviderAssignmentStatus.ACTIVE,
        effectiveFrom: dto.effectiveFrom,
        effectiveTo: dto.effectiveTo ?? null,
        notes: dto.notes ?? null,
      });
      const result = await manager.save(ProviderAssignment, entity);

      await this.audit.record(
        {
          moduleName: AUDIT_MODULE.PROVIDERS,
          entityId: result.id,
          action: AUDIT_ACTION.CREATE,
          newValue: {
            providerId: dto.providerId, role: dto.role, communityId: dto.communityId,
            propertyId: dto.propertyId ?? null, effectiveFrom: dto.effectiveFrom, effectiveTo: dto.effectiveTo ?? null,
          },
          performedBy: actorId,
        },
        manager,
      );

      return result;
    });

    return this.findOne(saved.id);
  }

  async findAll(query: ProviderAssignmentQueryDto) {
    const { role, communityId, propertyId, status, sortBy, sortOrder } = query;

    const qb = this.assignments
      .createQueryBuilder('a')
      .leftJoinAndSelect('a.provider', 'provider')
      .leftJoinAndSelect('a.community', 'community')
      .leftJoinAndSelect('a.property', 'property')
      .orderBy(`a.${sortBy ?? 'createdAt'}`, sortOrder ?? SORT_ORDER.DESC);

    if (role) qb.andWhere('a.role = :role', { role });
    if (communityId) qb.andWhere('a.communityId = :communityId', { communityId });
    if (propertyId) qb.andWhere('a.propertyId = :propertyId', { propertyId });
    if (status) qb.andWhere('a.status = :status', { status });

    const result = await paginate(qb, query);
    return { items: result.items.map((a) => this.toDto(a)), pagination: result.pagination };
  }

  async findOne(id: number): Promise<ProviderAssignmentDto> {
    const assignment = await this.assignments.findOne({
      where: { id },
      relations: { provider: true, community: true, property: true },
    });
    if (!assignment) throw new NotFoundException(ERROR_MESSAGES.PROVIDER_ASSIGNMENT_NOT_FOUND);
    return this.toDto(assignment);
  }

  async updateStatus(id: number, dto: UpdateProviderAssignmentStatusDto, actorId?: number) {
    const assignment = await this.assignments.findOne({ where: { id } });
    if (!assignment) throw new NotFoundException(ERROR_MESSAGES.PROVIDER_ASSIGNMENT_NOT_FOUND);

    const oldStatus = assignment.status;
    assignment.status = dto.status;
    await this.assignments.save(assignment);

    await this.audit.record({
      moduleName: AUDIT_MODULE.PROVIDERS,
      entityId: id,
      action: AUDIT_ACTION.UPDATE,
      oldValue: { status: oldStatus },
      newValue: { status: dto.status },
      performedBy: actorId,
    });

    return this.findOne(id);
  }

  /** Historical assignments are never deleted/rewritten — "closing" one means setting an
   *  effectiveTo (or flipping status to inactive), which this method does, rather than a hard or
   *  soft delete. Bills/readings that already snapshotted a resolved provider are unaffected either
   *  way (see Bill's own tariff-snapshot precedent). */
  async update(id: number, dto: UpdateProviderAssignmentDto, actorId?: number) {
    const assignment = await this.assignments.findOne({ where: { id } });
    if (!assignment) throw new NotFoundException(ERROR_MESSAGES.PROVIDER_ASSIGNMENT_NOT_FOUND);

    const effectiveFrom = dto.effectiveFrom ?? assignment.effectiveFrom;
    const effectiveTo = 'effectiveTo' in dto ? dto.effectiveTo ?? null : assignment.effectiveTo;
    this.validateDateRange(effectiveFrom, effectiveTo);

    const oldValue = { effectiveFrom: assignment.effectiveFrom, effectiveTo: assignment.effectiveTo, notes: assignment.notes };
    assignment.effectiveFrom = effectiveFrom;
    assignment.effectiveTo = effectiveTo;
    if (dto.notes !== undefined) assignment.notes = dto.notes;
    await this.assignments.save(assignment);

    await this.audit.record({
      moduleName: AUDIT_MODULE.PROVIDERS,
      entityId: id,
      action: AUDIT_ACTION.UPDATE,
      oldValue,
      newValue: { effectiveFrom: assignment.effectiveFrom, effectiveTo: assignment.effectiveTo, notes: assignment.notes },
      performedBy: actorId,
    });

    return this.findOne(id);
  }

  /**
   * Deterministic CSP/BSP resolution for a Property (a Meter is always resolved via its own
   * Property — see this entity's own doc comment on why meter-level assignment wasn't built).
   * Precedence: (1) an active, currently-effective Property-level override always wins; (2) else
   * the community-wide assignment(s) apply — exactly one active one resolves cleanly; (3) zero
   * found is a real "nothing assigned yet" answer (NotFoundException, never a silent guess); (4)
   * more than one active community-level assignment with no Property override to disambiguate is
   * ambiguous and MUST be rejected, never arbitrarily picked — this can only happen under MULTIPLE
   * policy (SINGLE mode's own create()-time conflict check prevents it from ever occurring).
   */
  async resolveForProperty(propertyId: number, role: ProviderRole, asOfDate?: string): Promise<ResolvedProviderDto> {
    const property = await this.dataSource.getRepository(Property).findOne({
      where: { id: propertyId },
      relations: { community: true },
    });
    if (!property) throw new NotFoundException(ERROR_MESSAGES.PROPERTY_NOT_FOUND);

    const asOf = asOfDate ?? new Date().toISOString().slice(0, 10);

    const baseQb = () => this.assignments
      .createQueryBuilder('a')
      .leftJoinAndSelect('a.provider', 'provider')
      .where('a.role = :role', { role })
      .andWhere('a.status = :active', { active: ProviderAssignmentStatus.ACTIVE })
      .andWhere('a.effectiveFrom <= :asOf', { asOf })
      .andWhere('(a.effectiveTo IS NULL OR a.effectiveTo >= :asOf)', { asOf });

    const propertyLevel = await baseQb().andWhere('a.propertyId = :propertyId', { propertyId }).getMany();
    if (propertyLevel.length === 1) {
      return {
        providerId: propertyLevel[0].providerId,
        providerName: propertyLevel[0].provider.name,
        providerCode: propertyLevel[0].provider.code,
        resolvedAt: 'property',
      };
    }
    if (propertyLevel.length > 1) {
      // A property-level override is always single by construction (conflictCheckApplies always
      // applies at property scope) — more than one here means data was changed out from under that
      // guarantee (e.g. a direct DB edit). Fail loudly rather than guess.
      throw new ConflictException(ERROR_MESSAGES.PROVIDER_ASSIGNMENT_AMBIGUOUS);
    }

    const communityLevel = await baseQb()
      .andWhere('a.communityId = :communityId', { communityId: property.community.id })
      .andWhere('a.propertyId IS NULL')
      .getMany();

    if (communityLevel.length === 1) {
      return {
        providerId: communityLevel[0].providerId,
        providerName: communityLevel[0].provider.name,
        providerCode: communityLevel[0].provider.code,
        resolvedAt: 'community',
      };
    }
    if (communityLevel.length === 0) {
      throw new NotFoundException(`No active ${role} is assigned to this property's community, and no property-level override exists.`);
    }
    throw new ConflictException(ERROR_MESSAGES.PROVIDER_ASSIGNMENT_AMBIGUOUS);
  }
}
