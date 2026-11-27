import { SearchAuthContext } from '../interfaces/search-provider.interface';
import { PolicySearchProvider } from './policy-search.provider';
import { RoleSearchProvider } from './role-search.provider';
import { UserSearchProvider } from './user-search.provider';
import { applyPolicySearchScope, iamPageUrl } from './iam-search-scope.util';

/**
 * A search hit for a user / role / policy opens the page of the CALLER'S OWN area: /system/** for a System caller, /business/** for a Business one. The hits used to link to the legacy
 * /system-admin/** pages, which redirect to System Administration for everybody — so a business administrator's hit opened the System area.
 */
const context = (iamScope: 'business' | 'system' | 'cross', isSuperAdmin = false): SearchAuthContext => ({ grantedActionCodes: new Set(), isSuperAdmin, iamScope });

/** A repository whose query builder is chainable and answers `rows` for getMany, recording every andWhere. */
function repositoryReturning(rows: unknown[]) {
  const wheres: Array<{ sql: string; params: Record<string, unknown> }> = [];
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
        if (method === 'getMany') return async () => rows;
        return () => builder;
      },
    },
  );
  return { repository: { createQueryBuilder: () => builder }, wheres };
}

describe('iamPageUrl', () => {
  it('is the System page for a System caller and the Business page for a Business caller (and for a caller with no scope given)', () => {
    expect(iamPageUrl(context('system'), 'policies', 5)).toBe('/system/policies/view/5');
    expect(iamPageUrl(context('business'), 'roles', 6)).toBe('/business/roles/view/6');
    expect(iamPageUrl(undefined, 'users', 7)).toBe('/business/users/view/7');
  });

  it('the SUPER_ADMIN follows its active context — System: /system/**, Business: /business/** — and needs no ?scope= any more', () => {
    expect(iamPageUrl(context('system', true), 'users', 8)).toBe('/system/users/view/8');
    expect(iamPageUrl(context('business', true), 'users', 8)).toBe('/business/users/view/8');
  });
});

describe('the IAM search providers link to the caller\'s own area', () => {
  it('policies', async () => {
    const rows = [{ id: 12, name: 'Billing', description: null, isSystem: false }];
    expect((await new PolicySearchProvider(repositoryReturning(rows).repository as never).search('b', 5, context('business')))[0].url).toBe('/business/policies/view/12');
    expect((await new PolicySearchProvider(repositoryReturning(rows).repository as never).search('b', 5, context('system')))[0].url).toBe('/system/policies/view/12');
  });

  it('roles', async () => {
    const rows = [{ id: 13, roleName: 'FINANCE', userCategory: { label: 'Internal' } }];
    expect((await new RoleSearchProvider(repositoryReturning(rows).repository as never).search('f', 5, context('business', true)))[0].url).toBe('/business/roles/view/13');
    expect((await new RoleSearchProvider(repositoryReturning(rows).repository as never).search('f', 5, context('system')))[0].url).toBe('/system/roles/view/13');
  });

  it('users', async () => {
    const rows = [{ id: 14, firstName: 'A', middleName: null, lastName: 'B', email: 'a@b.example', active: true }];
    expect((await new UserSearchProvider(repositoryReturning(rows).repository as never).search('a', 5, context('business')))[0].url).toBe('/business/users/view/14');
    expect((await new UserSearchProvider(repositoryReturning(rows).repository as never).search('a', 5, context('system', true)))[0].url).toBe('/system/users/view/14');
  });
});

describe('applyPolicySearchScope hides the owner policy by what it is, not only by its name', () => {
  it('adds NOT (name OR system-managed policy attached to the exact SUPER_ADMIN role) with both parameters, for every area', () => {
    for (const scope of ['business', 'system', 'cross'] as const) {
      const { repository, wheres } = repositoryReturning([]);
      applyPolicySearchScope((repository.createQueryBuilder() as unknown) as never, context(scope));
      const owner = wheres.find((where) => where.sql.startsWith('NOT ('));
      expect(owner?.sql).toContain('BINARY policy.name = :ownerPolicyName');
      expect(owner?.sql).toContain('policy.is_system = 1');
      expect(owner?.sql).toContain('BINARY owner_r.role_name = :ownerPolicyRoleName');
      expect(owner?.params).toEqual({ ownerPolicyName: 'SUPER_ADMIN Policy', ownerPolicyRoleName: 'SUPER_ADMIN' });
    }
  });
});
