import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ACTION_CODES } from '../../../common/constants/action-codes.constants';
import { Policy } from '../../iam/entities/policy.entity';
import { applyMultiWordSearch } from '../../../common/utils/search-text.util';
import { GlobalSearchProvider, GlobalSearchResultItem, SearchAuthContext } from '../interfaces/search-provider.interface';
import { applyPolicySearchScope, iamPageUrl } from './iam-search-scope.util';

@Injectable()
export class PolicySearchProvider implements GlobalSearchProvider {
  readonly providerName = 'PolicySearchProvider';
  private static readonly MODULE_LABEL = 'Policy Management';

  constructor(@InjectRepository(Policy) private readonly policies: Repository<Policy>) {}

  // Policy Management is guarded by VIEW_POLICY — one code for both administration areas — on its own controller (policy.controller.ts); which policies come back is the actor's scope
  // (iam-search-scope.util). Mirrored here exactly, so the search never offers what the page would refuse.
  isEnabledFor(context: SearchAuthContext): boolean {
    return context.grantedActionCodes.has(ACTION_CODES.VIEW_POLICY);
  }

  async search(term: string, limit: number, context?: SearchAuthContext): Promise<GlobalSearchResultItem[]> {
    const base = this.policies.createQueryBuilder('policy').select(['policy.id', 'policy.name', 'policy.description', 'policy.isSystem']);
    // the owner's fixed system policy is found by nobody; each area finds its own policies only (providers/iam-search-scope.util.ts)
    applyPolicySearchScope(base, context);
    const rows = await applyMultiWordSearch(base, ['policy.name', 'policy.description'], term)
      .orderBy('policy.name', 'ASC')
      .take(limit)
      .getMany();

    return rows.map((policy) => ({
      entityType: 'POLICY',
      id: String(policy.id),
      module: PolicySearchProvider.MODULE_LABEL,
      title: policy.name,
      description: policy.description ?? undefined,
      status: policy.isSystem ? 'System managed' : 'Customer managed',
      // the page of the caller's own area (a System caller finds System policies only, a Business caller business ones only)
      url: iamPageUrl(context, 'policies', policy.id),
    }));
  }
}
