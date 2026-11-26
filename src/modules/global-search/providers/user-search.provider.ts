import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User } from '../../user/entities/user.entity';
import { ACTION_CODES } from '../../../common/constants/action-codes.constants';
import { applyMultiWordSearch } from '../../../common/utils/search-text.util';
import { GlobalSearchProvider, GlobalSearchResultItem, SearchAuthContext } from '../interfaces/search-provider.interface';
import { applyUserSearchScope, iamScopeOf } from './iam-search-scope.util';

@Injectable()
export class UserSearchProvider implements GlobalSearchProvider {
  readonly providerName = 'UserSearchProvider';
  private static readonly MODULE_LABEL = 'User Management';

  constructor(@InjectRepository(User) private readonly users: Repository<User>) {}

  // The Users list is guarded by VIEW_USER (the business's users) or its platform twin PLATFORM_ADMIN_VIEW (System Administration's administrators) — mirrored here, so the search never offers what the
  // page would refuse. WHICH accounts it finds is decided in `search` by the caller's area (providers/iam-search-scope.util.ts), exactly as the Users list scopes them.
  isEnabledFor(context: SearchAuthContext): boolean {
    return context.grantedActionCodes.has(ACTION_CODES.VIEW_USER) || context.grantedActionCodes.has(ACTION_CODES.PLATFORM_ADMIN_VIEW);
  }

  async search(term: string, limit: number, context?: SearchAuthContext): Promise<GlobalSearchResultItem[]> {
    // Each word of `term` must appear somewhere across these columns, independently — "Saran Kumar"
    // matches a user named "Kumar, Saran" or with "Saran" as first name and "Kumar" only in the email,
    // not just one literally containing that exact two-word phrase.
    const base = this.users
      .createQueryBuilder('u')
      .select(['u.id', 'u.firstName', 'u.middleName', 'u.lastName', 'u.email', 'u.employeeCode', 'u.active']);
    // the owner's own account is found by nobody; each area finds its own accounts only
    applyUserSearchScope(base, context);
    const rows = await applyMultiWordSearch(base, ['u.firstName', 'u.middleName', 'u.lastName', 'u.email', 'u.employeeCode'], term)
      .orderBy('u.firstName', 'ASC')
      .take(limit)
      .getMany();

    return rows.map((user) => ({
      entityType: 'USER',
      id: String(user.id),
      module: UserSearchProvider.MODULE_LABEL,
      title: [user.firstName, user.middleName, user.lastName].filter(Boolean).join(' '),
      description: user.email,
      status: user.active ? 'Active' : 'Inactive',
      url: `/system-admin/users/view/${user.id}${context?.isSuperAdmin === true && iamScopeOf(context) === 'business' ? '?scope=business' : ''}`,
    }));
  }
}
