import { RBAC_SCOPE, RbacScope } from '../../common/constants/rbac-scope.constants';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { GlobalSearchService } from './global-search.service';
import { GlobalSearchProvider, SearchAuthContext } from './interfaces/search-provider.interface';
import { BillSearchProvider } from './providers/bill-search.provider';
import { BillingCycleSearchProvider } from './providers/billing-cycle-search.provider';
import { CommunitySearchProvider } from './providers/community-search.provider';
import { CustomerSearchProvider } from './providers/customer-search.provider';
import { MasterMeterSearchProvider } from './providers/master-meter-search.provider';
import { PolicySearchProvider } from './providers/policy-search.provider';
import { PropertySearchProvider } from './providers/property-search.provider';
import { RegistrationRequestSearchProvider } from './providers/registration-request-search.provider';
import { RoleSearchProvider } from './providers/role-search.provider';
import { SubMeterSearchProvider } from './providers/sub-meter-search.provider';
import { TariffSearchProvider } from './providers/tariff-search.provider';
import { UnitSearchProvider } from './providers/unit-search.provider';
import { UserSearchProvider } from './providers/user-search.provider';

/**
 * A repository whose query builder accepts any chained call and records the WHERE clauses it was given — enough to see what each provider really
 * asks the database, without a database.
 */
function recordingRepository() {
  const wheres: Array<{ sql: string; params: Record<string, unknown> }> = [];
  let queried = 0;
  const builder: unknown = new Proxy(
    {},
    {
      get: (_target, method: string) => {
        if (method === 'andWhere' || method === 'where') {
          return (sql: string, params: Record<string, unknown> = {}) => {
            wheres.push({ sql, params });
            return builder;
          };
        }
        if (method === 'getMany' || method === 'getRawMany') return async () => [];
        return () => builder;
      },
    },
  );
  return {
    repository: { createQueryBuilder: () => (queried++, builder) },
    wheres,
    queries: () => queried,
  };
}

/** The 13 providers, each with the one permission that lets a caller search it. */
const PROVIDERS: Array<{ name: string; make: (repo: unknown) => GlobalSearchProvider; allowedBy: string | 'SUPER_ADMIN'; alsoAllowedBy?: string }> = [
  { name: 'users', make: (r) => new UserSearchProvider(r as never), allowedBy: ACTION_CODES.VIEW_USER, alsoAllowedBy: ACTION_CODES.PLATFORM_ADMIN_VIEW },
  // Roles and Policies have ONE permission for both administration areas (no platform twin): which roles and policies come back is the actor's scope (iam-search-scope.util).
  { name: 'roles', make: (r) => new RoleSearchProvider(r as never), allowedBy: ACTION_CODES.VIEW_ROLE },
  { name: 'policies', make: (r) => new PolicySearchProvider(r as never), allowedBy: ACTION_CODES.VIEW_POLICY },
  { name: 'customers', make: (r) => new CustomerSearchProvider(r as never), allowedBy: ACTION_CODES.VIEW_CUSTOMER },
  { name: 'registration requests', make: (r) => new RegistrationRequestSearchProvider(r as never), allowedBy: ACTION_CODES.VIEW_REGISTRATION_REQUESTS },
  { name: 'communities', make: (r) => new CommunitySearchProvider(r as never), allowedBy: ACTION_CODES.VIEW_COMMUNITY },
  { name: 'properties', make: (r) => new PropertySearchProvider(r as never), allowedBy: ACTION_CODES.VIEW_PROPERTY },
  { name: 'units', make: (r) => new UnitSearchProvider(r as never), allowedBy: ACTION_CODES.VIEW_UNIT },
  { name: 'master meters', make: (r) => new MasterMeterSearchProvider(r as never), allowedBy: ACTION_CODES.METER_VIEW },
  { name: 'sub meters', make: (r) => new SubMeterSearchProvider(r as never), allowedBy: ACTION_CODES.METER_VIEW },
  { name: 'bills', make: (r) => new BillSearchProvider(r as never, {} as never), allowedBy: ACTION_CODES.BILLING_VIEW },
  { name: 'tariffs', make: (r) => new TariffSearchProvider(r as never), allowedBy: ACTION_CODES.TARIFF_VIEW },
  { name: 'billing cycles', make: (r) => new BillingCycleSearchProvider(r as never), allowedBy: ACTION_CODES.VIEW_BILLING_CYCLE },
];

const nothing: SearchAuthContext = { grantedActionCodes: new Set(), isSuperAdmin: false };
const only = (...codes: string[]): SearchAuthContext => ({ grantedActionCodes: new Set(codes), isSuperAdmin: false });

describe('Global Search — permission filtering (all 13 providers)', () => {
  it('registers exactly 13 providers', () => {
    expect(PROVIDERS).toHaveLength(13);
  });

  describe.each(PROVIDERS)('$name provider', ({ make, allowedBy, alsoAllowedBy }) => {
    it('is off for a caller with no grants', () => {
      expect(make(recordingRepository().repository).isEnabledFor(nothing)).toBe(false);
    });

    it('is on only for its own permission', () => {
      const provider = make(recordingRepository().repository);
      if (allowedBy === 'SUPER_ADMIN') {
        expect(provider.isEnabledFor({ grantedActionCodes: new Set(), isSuperAdmin: true })).toBe(true);
        // every action code in the app, without being a super administrator, still does not open it
        expect(provider.isEnabledFor({ grantedActionCodes: new Set(Object.values(ACTION_CODES)), isSuperAdmin: false })).toBe(false);
      } else {
        expect(provider.isEnabledFor(only(allowedBy))).toBe(true);
        // (the Users provider is also opened by the platform twin of its permission — the System Administration's own administrator accounts; Roles and Policies have no twin)
        const others = Object.values(ACTION_CODES).filter((code) => code !== allowedBy && code !== alsoAllowedBy);
        expect(provider.isEnabledFor({ grantedActionCodes: new Set(others), isSuperAdmin: false })).toBe(false);
      }
    });

    it('searches every word of the text, bound and escaped (never the raw text in the SQL)', async () => {
      const { repository, wheres } = recordingRepository();
      await make(repository).search('Marina 50%_off', 8);
      expect(wheres.length).toBeGreaterThanOrEqual(2);
      const params = wheres.map((w) => Object.values(w.params)[0]);
      expect(params).toContain('%Marina%');
      expect(params).toContain('%50\\%\\_off%');
      for (const w of wheres) expect(w.sql).not.toMatch(/Marina|off/);
    });
  });

  describe('through GlobalSearchService', () => {
    function build(context: { codes: string[]; superAdmin?: boolean }) {
      const repos = PROVIDERS.map(() => recordingRepository());
      const providers = PROVIDERS.map((entry, index) => entry.make(repos[index].repository));
      const rolePermissions = {
        getMyActionCodesForRoles: jest.fn().mockResolvedValue(context.codes),
        anyRoleIsAdministrator: jest.fn().mockResolvedValue(!!context.superAdmin),
      };
      const service = new GlobalSearchService(providers, rolePermissions as never);
      return { service, repos };
    }

    it('queries only the modules the caller may see — a community viewer never touches the other 12 tables', async () => {
      const { service, repos } = build({ codes: [ACTION_CODES.VIEW_COMMUNITY] });
      await service.search('  Marina   Community ', 8, [1], 5);
      const queried = PROVIDERS.filter((_, index) => repos[index].queries() > 0).map((p) => p.name);
      expect(queried).toEqual(['communities']);
    });

    it('a caller with no grants queries nothing at all', async () => {
      const { service, repos } = build({ codes: [] });
      const result = await service.search('Marina', 8, [1], 5);
      expect(repos.every((r) => r.queries() === 0)).toBe(true);
      expect(result).toEqual({ query: 'Marina', groups: [], totalCount: 0 });
    });

    it('a caller holding VIEW_POLICY — the business administrator, a delegated policy administrator, and the SUPER_ADMIN (which holds every code but the approvals) — reaches the policy module', async () => {
      const { service, repos } = build({ codes: [ACTION_CODES.VIEW_POLICY] });
      await service.search('audit', 8, [1], 5);
      const queried = PROVIDERS.filter((_, index) => repos[index].queries() > 0).map((p) => p.name);
      expect(queried).toEqual(['policies']);
    });

    it("hands each IAM provider the caller's administration area: the ACTIVE CONTEXT for the SUPER_ADMIN, business for everybody else (no registry: the platform is matched by name)", async () => {
      const seen: Array<string | undefined> = [];
      const probe = { providerName: 'probe', isEnabledFor: () => true, search: jest.fn(async (_term: string, _limit: number, context?: { iamScope?: string }) => (seen.push(context?.iamScope), [])) };
      const asSuperAdmin = new GlobalSearchService([probe as never], { getMyActionCodesForRoles: jest.fn().mockResolvedValue([]), anyRoleIsAdministrator: jest.fn().mockResolvedValue(true) } as never);
      const asBusiness = new GlobalSearchService([probe as never], { getMyActionCodesForRoles: jest.fn().mockResolvedValue([]), anyRoleIsAdministrator: jest.fn().mockResolvedValue(false) } as never);
      await asSuperAdmin.search('x', 8, [1], 5, RBAC_SCOPE.SYSTEM);
      await asSuperAdmin.search('x', 8, [1], 5, RBAC_SCOPE.BUSINESS);
      await asBusiness.search('x', 8, [2], 6, RBAC_SCOPE.BUSINESS);
      expect(seen).toEqual(['system', 'business', 'business']);
    });

    it('a SUPER_ADMIN whose request names no context finds NOTHING — no provider is even asked', async () => {
      const probe = { providerName: 'probe', isEnabledFor: jest.fn(() => true), search: jest.fn(async () => []) };
      const service = new GlobalSearchService([probe as never], { getMyActionCodesForRoles: jest.fn().mockResolvedValue([ACTION_CODES.VIEW_COMMUNITY]), anyRoleIsAdministrator: jest.fn().mockResolvedValue(true) } as never);
      const result = await service.search('x', 8, [1], 5);
      expect(result).toEqual({ query: 'x', groups: [], totalCount: 0 });
      expect(probe.isEnabledFor).not.toHaveBeenCalled();
      expect(probe.search).not.toHaveBeenCalled();
    });

    it('the SUPER_ADMIN holds the codes of BOTH areas, but searches only the ACTIVE one: a business record is not searched in System Administration, nor a System one in Business', async () => {
      const both = [ACTION_CODES.VIEW_COMMUNITY, ACTION_CODES.VIEW_CUSTOMER, ACTION_CODES.PLATFORM_ADMIN_VIEW, ACTION_CODES.VIEW_ROLE, ACTION_CODES.VIEW_POLICY];
      const run = async (scope: RbacScope) => {
        const { service, repos } = build({ codes: both, superAdmin: true });
        await service.search('x', 8, [1], 5, scope);
        return PROVIDERS.filter((_, index) => repos[index].queries() > 0).map((p) => p.name).sort();
      };
      const inSystem = await run(RBAC_SCOPE.SYSTEM);
      const inBusiness = await run(RBAC_SCOPE.BUSINESS);
      expect(inSystem).not.toContain('communities');
      expect(inSystem).not.toContain('customers');
      expect(inSystem).toEqual(expect.arrayContaining(['roles', 'policies']));
      expect(inBusiness).toEqual(expect.arrayContaining(['communities', 'customers', 'roles', 'policies']));
      // PLATFORM_ADMIN_VIEW (the System administrators) is a System code: only the System context reaches the Users provider through it
      expect(inSystem).toContain('users');
    });

    it('a platform-only caller (a holder of a platform role, per the scope registry) is handed the platform area, with the registry ids', async () => {
      const seen: Array<{ scope?: string; roles?: number[] }> = [];
      const probe = { providerName: 'probe', isEnabledFor: () => true, search: jest.fn(async (_t: string, _l: number, context?: { iamScope?: string; systemRoleIds?: Set<number> }) => (seen.push({ scope: context?.iamScope, roles: [...(context?.systemRoleIds ?? [])] }), [])) };
      const rbacScope = { systemRoleIds: jest.fn().mockResolvedValue(new Set([6, 9])), systemPolicyIds: jest.fn().mockResolvedValue(new Set([3])), holdsSystemScopeRole: jest.fn().mockResolvedValue(true) };
      const service = new GlobalSearchService([probe as never], { getMyActionCodesForRoles: jest.fn().mockResolvedValue([]), anyRoleIsAdministrator: jest.fn().mockResolvedValue(false) } as never, rbacScope as never);
      await service.search('x', 8, [6], 7);
      expect(seen).toEqual([{ scope: 'system', roles: [6, 9] }]);
    });

    it('every enabled provider receives the same normalized term: trimmed and single-spaced', async () => {
      const { service, repos } = build({ codes: [ACTION_CODES.VIEW_COMMUNITY, ACTION_CODES.VIEW_UNIT] });
      const result = await service.search('  Marina   Community  ', 8, [1], 5);
      expect(result.query).toBe('Marina Community');
      for (const index of [PROVIDERS.findIndex((p) => p.name === 'communities'), PROVIDERS.findIndex((p) => p.name === 'units')]) {
        const values = repos[index].wheres.map((w) => Object.values(w.params)[0]);
        expect(values).toEqual(['%Marina%', '%Community%']);
      }
    });

    it('a text over 100 characters returns nothing instead of scanning every table', async () => {
      const { service, repos } = build({ codes: [ACTION_CODES.VIEW_COMMUNITY] });
      const result = await service.search('x'.repeat(101), 8, [1], 5);
      expect(result.totalCount).toBe(0);
      expect(repos.every((r) => r.queries() === 0)).toBe(true);
    });
  });

  // The SUPER_ADMIN is the installation's fixed owner: its role, its system policy and its account are found by NOBODY, and the two administration areas never find each other's roles, policies or accounts.
  describe('the IAM providers — the owner is found by nobody, each area finds its own', () => {
    const contextOf = (iamScope: 'business' | 'system' | 'cross', extra: Partial<SearchAuthContext> = {}): SearchAuthContext => ({ grantedActionCodes: new Set(), isSuperAdmin: iamScope === 'cross', iamScope, ...extra });
    const sqlOf = (wheres: Array<{ sql: string }>) => wheres.map((w) => w.sql).join('\n');
    const paramsOf = (wheres: Array<{ params: Record<string, unknown> }>) => Object.assign({}, ...wheres.map((w) => w.params));

    it.each([
      ['roles', (r: unknown) => new RoleSearchProvider(r as never), 'ownerRoleName', 'SUPER_ADMIN', 'systemAdminRoleName', 'SYSTEM_ADMIN'],
      ['policies', (r: unknown) => new PolicySearchProvider(r as never), 'ownerPolicyName', 'SUPER_ADMIN Policy', 'systemAdminPolicyName', 'SYSTEM_ADMIN Policy'],
    ] as const)('%s: the owner is excluded for every area; a business caller also loses the platform\'s, a platform caller keeps ONLY the platform\'s, the cross-scope caller sees both', async (_name, make, ownerParam, ownerValue, platformParam, platformValue) => {
      for (const scope of ['business', 'system', 'cross'] as const) {
        const { repository, wheres } = recordingRepository();
        await make(repository).search('audit', 8, contextOf(scope));
        const params = paramsOf(wheres);
        expect({ scope, owner: params[ownerParam] }).toEqual({ scope, owner: ownerValue }); // the owner is excluded for every area
        if (scope === 'cross') expect(params[platformParam]).toBeUndefined();
        else expect({ scope, platform: params[platformParam] }).toEqual({ scope, platform: platformValue }); // the platform entity is matched by exact name
        // business: "<>" (excluded); platform: "=" (the only ones kept)
        if (scope === 'business') expect(sqlOf(wheres)).toContain(`<> :${platformParam}`);
        if (scope === 'system') expect(sqlOf(wheres)).toContain(`= :${platformParam}`);
      }
    });

    it('with no scope given the caller is a business caller — nothing of the platform leaks', async () => {
      const { repository, wheres } = recordingRepository();
      await new RoleSearchProvider(repository as never).search('audit', 8);
      expect(paramsOf(wheres).systemAdminRoleName).toBe('SYSTEM_ADMIN');
      expect(sqlOf(wheres)).toContain('<> :systemAdminRoleName');
    });

    it('custom platform roles / policies recorded in the scope registry are excluded for a business caller and the only ones kept for a platform caller', async () => {
      const registry = { systemRoleIds: new Set([6, 9]), systemPolicyIds: new Set([3]) };
      const business = recordingRepository();
      await new RoleSearchProvider(business.repository as never).search('x', 8, contextOf('business', registry));
      expect(sqlOf(business.wheres)).toContain('role.id NOT IN (:...systemRoleIds)');
      expect(paramsOf(business.wheres).systemRoleIds).toEqual([6, 9]);

      const platform = recordingRepository();
      await new PolicySearchProvider(platform.repository as never).search('x', 8, contextOf('system', registry));
      expect(sqlOf(platform.wheres)).toContain('policy.id IN (:...systemPolicyIds)');
      expect(paramsOf(platform.wheres).systemPolicyIds).toEqual([3]);
    });

    it('users: the owner\'s own account is excluded for every area (NOT EXISTS over its exact role name); a business caller also loses the platform administrators, a platform caller finds them only', async () => {
      for (const scope of ['business', 'system', 'cross'] as const) {
        const { repository, wheres } = recordingRepository();
        await new UserSearchProvider(repository as never).search('saran', 8, contextOf(scope));
        const sql = sqlOf(wheres);
        const params = paramsOf(wheres);
        expect(sql).toMatch(/NOT EXISTS[\s\S]*BINARY r_owner\.role_name IN \(:\.\.\.ownerRoleNames\)/);
        expect(params.ownerRoleNames).toEqual(['SUPER_ADMIN']);
        if (scope === 'business') expect(sql).toMatch(/NOT EXISTS[\s\S]*BINARY r_platform\.role_name IN \(:\.\.\.platformRoleNames\)/);
        if (scope === 'system') expect(sql).toMatch(/(^|\n)\s*EXISTS \([\s\S]*BINARY r_platform\.role_name IN \(:\.\.\.platformRoleNames\)/);
        if (scope === 'cross') expect(sql).not.toContain('r_platform');
        if (scope !== 'cross') expect(params.platformRoleNames).toEqual(['SYSTEM_ADMIN']);
      }
    });

    it('Users is enabled by the business permission OR its platform twin; Roles and Policies by their ONE shared permission — so a SYSTEM_ADMIN can search its own area and no retired twin opens anything', () => {
      const platformOnly = (code: string): SearchAuthContext => ({ grantedActionCodes: new Set([code]), isSuperAdmin: false, iamScope: 'system' });
      expect(new UserSearchProvider({} as never).isEnabledFor(platformOnly(ACTION_CODES.PLATFORM_ADMIN_VIEW))).toBe(true);
      expect(new RoleSearchProvider({} as never).isEnabledFor(platformOnly(ACTION_CODES.VIEW_ROLE))).toBe(true);
      expect(new PolicySearchProvider({} as never).isEnabledFor(platformOnly(ACTION_CODES.VIEW_POLICY))).toBe(true);
      // a stale grant of a retired twin left in a database opens nothing
      expect(new RoleSearchProvider({} as never).isEnabledFor(platformOnly('PLATFORM_ROLE_VIEW'))).toBe(false);
      expect(new PolicySearchProvider({} as never).isEnabledFor(platformOnly('PLATFORM_POLICY_VIEW'))).toBe(false);
    });
  });
});
