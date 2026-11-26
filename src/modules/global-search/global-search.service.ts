import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { RolePermissionsService } from '../role-permissions/role-permissions.service';
import { RbacScopeService } from '../iam/rbac-scope.service';
import { GLOBAL_SEARCH_PROVIDERS } from './global-search.constants';
import { GlobalSearchProvider, SearchAuthContext } from './interfaces/search-provider.interface';
import { GlobalSearchResponseDataDto } from './dto/global-search-response.dto';
import { normalizeSearchTerm } from '../../common/utils/search-text.util';
import { RBAC_SCOPE, RbacScope } from '../../common/constants/rbac-scope.constants';
import { isCodeAllowedInScope } from '../iam/administration-permissions';

@Injectable()
export class GlobalSearchService {
  private readonly logger = new Logger(GlobalSearchService.name);

  constructor(
    @Inject(GLOBAL_SEARCH_PROVIDERS) private readonly providers: GlobalSearchProvider[],
    private readonly rolePermissions: RolePermissionsService,
    // The RBAC scope registry (global module, docs/PLATFORM_RBAC.md). Optional so a unit test can build the service without it — absent, the predefined platform roles are matched by name alone.
    @Optional() private readonly rbacScope?: RbacScopeService,
  ) {}

  /**
   * Fans out to every registered provider the caller is authorized for, in parallel, and groups what
   * comes back by module. `roleIds`/`userId` are the live, request-resolved values off the JWT
   * principal (never the signed, possibly-stale `roleId`/`roleName` singular claims) — the same values
   * every other authorization check in this app already uses (see AuthenticatedUser's own doc comment).
   *
   * Returns an empty result (not an error) for a blank/over-length term — GlobalSearchController's DTO
   * validation already rejects an empty `q` before this is ever called, so that path only matters if
   * this service is ever called some other way later.
   *
   * `activeScope` is the administration area THIS request works in (workingScope of the actor): for the SUPER_ADMIN the ACTIVE CONTEXT its request named, for everybody else their own. The SUPER_ADMIN
   * is the one caller whose grants cover both areas, so it is the one the search narrows: it finds only what belongs to the context it is in (see buildAuthContext). A SUPER_ADMIN whose request names no
   * context finds nothing — the route guard refuses such a request before it gets here; this is the defence in depth.
   */
  async search(rawTerm: string, limitPerModule: number, roleIds: number[], userId?: number, activeScope?: RbacScope): Promise<GlobalSearchResponseDataDto> {
    const term = normalizeSearchTerm(rawTerm);
    if (!term) {
      return { query: rawTerm ?? '', groups: [], totalCount: 0 };
    }

    const context = await this.buildAuthContext(roleIds, userId, activeScope);
    if (context === null) return { query: term, groups: [], totalCount: 0 };
    const enabledProviders = this.providers.filter((provider) => this.isEnabledSafely(provider, context));

    const resultsByProvider = await Promise.all(
      enabledProviders.map((provider) => this.searchSafely(provider, term, limitPerModule, context)),
    );

    // Same-module results from more than one provider (e.g. Master Meters + Sub Meters both labelled
    // "Meter Management") land in one group, in registration order — never a second group with the
    // same heading.
    const groupsByModule = new Map<string, GlobalSearchResponseDataDto['groups'][number]>();
    for (const items of resultsByProvider) {
      for (const item of items) {
        let group = groupsByModule.get(item.module);
        if (!group) {
          group = { module: item.module, items: [] };
          groupsByModule.set(item.module, group);
        }
        group.items.push(item);
      }
    }

    const groups = [...groupsByModule.values()];
    const totalCount = groups.reduce((sum, group) => sum + group.items.length, 0);
    return { query: term, groups, totalCount };
  }

  private async buildAuthContext(roleIds: number[], userId?: number, activeScope?: RbacScope): Promise<SearchAuthContext | null> {
    const [grantedActionCodes, isSuperAdmin] = await Promise.all([
      this.rolePermissions.getMyActionCodesForRoles(roleIds, userId),
      this.rolePermissions.anyRoleIsAdministrator(roleIds),
    ]);
    // Which administration area(s) the caller works in decides which roles, policies and accounts the IAM providers may show: the SUPER_ADMIN (cross-scope) both, a holder of a platform role
    // (SYSTEM_ADMIN, any other platform role) the platform's, everybody else the business's. Read live from the roles of THIS request, never from a claim.
    let iamScope: SearchAuthContext['iamScope'] = 'business';
    let systemRoleIds: ReadonlySet<number> | undefined;
    let systemPolicyIds: ReadonlySet<number> | undefined;
    if (this.rbacScope) {
      [systemRoleIds, systemPolicyIds] = await Promise.all([this.rbacScope.systemRoleIds(), this.rbacScope.systemPolicyIds()]);
      if (!isSuperAdmin && (await this.rbacScope.holdsSystemScopeRole(roleIds))) iamScope = 'system';
    }
    // The SUPER_ADMIN holds the codes of BOTH areas, so on its own a search would find both: it is narrowed to the ACTIVE CONTEXT instead — only the codes of that area (the providers gate on codes, so a
    // Business record is not searched in System Administration, nor a System one in Business) and only that area's roles, policies and accounts (iamScope). No context, no results.
    let granted = new Set(grantedActionCodes);
    if (isSuperAdmin) {
      if (activeScope === undefined) return null;
      iamScope = activeScope === RBAC_SCOPE.SYSTEM ? 'system' : 'business';
      granted = new Set([...granted].filter((code) => isCodeAllowedInScope(code, activeScope)));
    }
    return { grantedActionCodes: granted, isSuperAdmin, iamScope, systemRoleIds, systemPolicyIds };
  }

  // A provider's own isEnabledFor/search must never be allowed to take the whole endpoint down —
  // one module's bug (or a transient DB issue scoped to just that table) should degrade to "that
  // module's results are missing this time", not a 500 for every other module's results too.
  private isEnabledSafely(provider: GlobalSearchProvider, context: SearchAuthContext): boolean {
    try {
      return provider.isEnabledFor(context);
    } catch (error) {
      this.logger.warn(`${provider.providerName}.isEnabledFor threw — excluding it from this search: ${(error as Error).message}`);
      return false;
    }
  }

  private async searchSafely(provider: GlobalSearchProvider, term: string, limit: number, context: SearchAuthContext) {
    try {
      return await provider.search(term, limit, context);
    } catch (error) {
      this.logger.warn(`${provider.providerName}.search threw — returning no results for it: ${(error as Error).message}`);
      return [];
    }
  }
}
