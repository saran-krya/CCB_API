import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Role } from '../../role/entities/role.entity';
import { ACTION_CODES } from '../../../common/constants/action-codes.constants';
import { applyMultiWordSearch } from '../../../common/utils/search-text.util';
import { GlobalSearchProvider, GlobalSearchResultItem, SearchAuthContext } from '../interfaces/search-provider.interface';
import { applyRoleSearchScope, iamScopeOf } from './iam-search-scope.util';

@Injectable()
export class RoleSearchProvider implements GlobalSearchProvider {
  readonly providerName = 'RoleSearchProvider';
  private static readonly MODULE_LABEL = 'Role Management';

  constructor(@InjectRepository(Role) private readonly roles: Repository<Role>) {}

  // Role Management is guarded by VIEW_ROLE — one code for both administration areas — on its own controller; which roles come back is the actor's scope (iam-search-scope.util). Mirrored here, so the search never offers what the page would refuse.
  isEnabledFor(context: SearchAuthContext): boolean {
    return context.grantedActionCodes.has(ACTION_CODES.VIEW_ROLE);
  }

  async search(term: string, limit: number, context?: SearchAuthContext): Promise<GlobalSearchResultItem[]> {
    // userCategoryId is nullable (legacy roles may carry none), so this is a leftJoin, never an
    // innerJoin — mirroring how role.service.ts's own list/search queries join the same relation.
    const base = this.roles
      .createQueryBuilder('role')
      .leftJoin('role.userCategory', 'userCategory')
      .select(['role.id', 'role.roleName', 'role.roleDescription', 'userCategory.id', 'userCategory.label']);
    // the owner's fixed SUPER_ADMIN role is found by nobody; each area finds its own roles only (providers/iam-search-scope.util.ts)
    applyRoleSearchScope(base, context);
    const rows = await applyMultiWordSearch(base, ['role.roleName', 'role.roleDescription'], term)
      .orderBy('role.roleName', 'ASC')
      .take(limit)
      .getMany();

    return rows.map((role) => ({
      entityType: 'ROLE',
      id: String(role.id),
      module: RoleSearchProvider.MODULE_LABEL,
      title: role.roleName,
      description: role.userCategory?.label,
      // The SUPER_ADMIN, searching in the BUSINESS context, opens a business role in the business scope (the shared page reads `?scope=`); everybody else's page works in their own scope.
      url: `/system-admin/roles/view/${role.id}${context?.isSuperAdmin === true && iamScopeOf(context) === 'business' ? '?scope=business' : ''}`,
    }));
  }
}
