import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { paginate } from '../../common/utils/pagination.util';
import {
  CreateProviderDto,
  ProviderQueryDto,
  UpdateProviderDto,
  UpdateProviderStatusDto,
} from './dto/create-provider.dto';
import { ProviderDetailDto, ProviderListDto } from './dto/provider-response.dto';
import { Provider, ProviderStatus } from './entities/provider.entity';
import { ProviderRoleAssignment } from './entities/provider-role.entity';
import { AUDIT_MODULE, AUDIT_ACTION } from '../../audit/audit.constants';
import { SORT_ORDER } from '../../common/constants/sort.constants';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';

@Injectable()
export class ProviderService {
  constructor(
    @InjectRepository(Provider)
    private readonly providers: Repository<Provider>,
    @InjectRepository(ProviderRoleAssignment)
    private readonly providerRoles: Repository<ProviderRoleAssignment>,
    private readonly audit: AuditService,
    private readonly dataSource: DataSource,
  ) {}

  async create(dto: CreateProviderDto, actorId?: number) {
    const existing = await this.providers.findOne({ where: { code: dto.code } });
    if (existing) throw new ConflictException(ERROR_MESSAGES.PROVIDER_CODE_ALREADY_EXISTS);

    const { roles, ...rest } = dto;

    const providerId = await this.dataSource.transaction(async (manager) => {
      const provider = manager.create(Provider, {
        ...rest,
        status: dto.status ?? ProviderStatus.ACTIVE,
      });
      const saved = await manager.save(Provider, provider);
      saved.businessCode = `PRV-${String(saved.id).padStart(6, '0')}`;
      await manager.save(Provider, saved);

      await manager.save(
        ProviderRoleAssignment,
        roles.map((role) => manager.create(ProviderRoleAssignment, { providerId: saved.id, role })),
      );

      await this.audit.record({
        moduleName: AUDIT_MODULE.PROVIDERS,
        entityId: saved.id,
        action: AUDIT_ACTION.CREATE,
        newValue: { name: saved.name, code: saved.code, roles, status: saved.status },
        performedBy: actorId,
      });

      return saved.id;
    });

    // Read back after the transaction has committed — this.findOne() uses the default-connection
    // repository, which (unlike `manager` above) cannot see rows from a still-open transaction.
    return this.findOne(providerId);
  }

  async findAll(query: ProviderQueryDto) {
    const { status, role, search, sortBy, sortOrder } = query;

    const qb = this.providers
      .createQueryBuilder('p')
      .leftJoinAndSelect('p.roles', 'roles')
      .orderBy(`p.${sortBy ?? 'createdAt'}`, sortOrder ?? SORT_ORDER.DESC);

    if (search) {
      qb.andWhere('(p.name LIKE :s OR p.code LIKE :s OR p.businessCode LIKE :s)', { s: `%${search}%` });
    }
    if (status) qb.andWhere('p.status = :status', { status });
    if (role) {
      qb.andWhere('p.id IN (SELECT pr.provider_id FROM provider_roles pr WHERE pr.role = :role)', { role });
    }

    const result = await paginate(qb, query);

    const items: ProviderListDto[] = result.items.map((p) => ({
      id: p.id,
      name: p.name,
      code: p.code,
      businessCode: p.businessCode ?? null,
      roles: (p.roles ?? []).map((r) => r.role),
      status: p.status,
      createdDate: p.createdAt?.toISOString() ?? '',
    }));
    return { items, pagination: result.pagination };
  }

  async findOne(id: number): Promise<ProviderDetailDto> {
    const provider = await this.providers.findOne({ where: { id }, relations: { roles: true } });
    if (!provider) throw new NotFoundException(ERROR_MESSAGES.PROVIDER_NOT_FOUND);

    return {
      id: provider.id,
      name: provider.name,
      code: provider.code,
      businessCode: provider.businessCode ?? null,
      roles: provider.roles.map((r) => r.role),
      status: provider.status,
      description: provider.description ?? null,
      address: provider.address ?? null,
      city: provider.city ?? null,
      country: provider.country ?? null,
      contactPerson: provider.contactPerson ?? null,
      contactEmail: provider.contactEmail ?? null,
      contactPhone: provider.contactPhone ?? null,
      registrationNumber: provider.registrationNumber ?? null,
      trn: provider.trn ?? null,
      createdDate: provider.createdAt?.toISOString() ?? '',
    };
  }

  async update(id: number, dto: UpdateProviderDto, actorId?: number) {
    const provider = await this.findOneEntity(id);

    if (dto.code && dto.code !== provider.code) {
      const exists = await this.providers.findOne({ where: { code: dto.code } });
      if (exists) throw new ConflictException(ERROR_MESSAGES.PROVIDER_CODE_ALREADY_EXISTS);
    }

    const { roles, ...rest } = dto;
    const oldValue = { name: provider.name, code: provider.code, status: provider.status };
    Object.assign(provider, rest);

    await this.dataSource.transaction(async (manager) => {
      const saved = await manager.save(Provider, provider);

      if (roles) {
        await manager.delete(ProviderRoleAssignment, { providerId: id });
        await manager.save(
          ProviderRoleAssignment,
          roles.map((role) => manager.create(ProviderRoleAssignment, { providerId: id, role })),
        );
      }

      await this.audit.record({
        moduleName: AUDIT_MODULE.PROVIDERS,
        entityId: id,
        action: AUDIT_ACTION.UPDATE,
        oldValue,
        newValue: { name: saved.name, code: saved.code, status: saved.status, roles },
        performedBy: actorId,
      });
    });

    // Read back after the transaction has committed — same reasoning as create()'s own fix.
    return this.findOne(id);
  }

  async updateStatus(id: number, dto: UpdateProviderStatusDto, actorId?: number) {
    const provider = await this.findOneEntity(id);
    const oldStatus = provider.status;
    provider.status = dto.status;
    const saved = await this.providers.save(provider);

    await this.audit.record({
      moduleName: AUDIT_MODULE.PROVIDERS,
      entityId: id,
      action: AUDIT_ACTION.UPDATE,
      oldValue: { status: oldStatus },
      newValue: { status: saved.status },
      performedBy: actorId,
    });

    return this.findOne(id);
  }

  /** Blocks (409) deletion while any non-soft-deleted ProviderAssignment still references this
   *  Provider — same dependency-check pattern already proven on Development/Phase/Role. Raw query
   *  (not a repository import) to avoid a circular module dependency with ProviderAssignmentModule. */
  async remove(id: number, actorId?: number) {
    const provider = await this.findOneEntity(id);

    const [{ count }] = await this.dataSource.query(
      `SELECT COUNT(*) AS count FROM provider_assignments WHERE provider_id = ? AND deleted_at IS NULL`,
      [id],
    );
    if (Number(count) > 0) {
      throw new ConflictException(
        `This provider has ${count} active assignment${Number(count) === 1 ? '' : 's'} — remove or reassign them before deleting the provider.`,
      );
    }

    await this.providers.softRemove(provider);

    await this.audit.record({
      moduleName: AUDIT_MODULE.PROVIDERS,
      entityId: id,
      action: AUDIT_ACTION.DELETE,
      oldValue: { name: provider.name, code: provider.code },
      performedBy: actorId,
    });

    return { deleted: true };
  }

  async findOneEntity(id: number): Promise<Provider & { roles: ProviderRoleAssignment[] }> {
    const provider = await this.providers.findOne({ where: { id }, relations: { roles: true } });
    if (!provider) throw new NotFoundException(ERROR_MESSAGES.PROVIDER_NOT_FOUND);
    return provider as Provider & { roles: ProviderRoleAssignment[] };
  }

  /** Whether `providerId` currently holds `role` — the one check ProviderAssignmentService must
   *  pass before creating any assignment (a provider can't be assigned a role it doesn't hold). */
  async holdsRole(providerId: number, role: ProviderRoleAssignment['role']): Promise<boolean> {
    const count = await this.providerRoles.count({ where: { providerId, role } });
    return count > 0;
  }
}
