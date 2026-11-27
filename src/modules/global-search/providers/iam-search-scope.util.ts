import { SelectQueryBuilder } from 'typeorm';
import { ROLES } from '../../../common/constants/global';
import { ownerPolicyParams, ownerPolicySql } from '../../../common/security/administrator-roles';
import { Policy } from '../../iam/entities/policy.entity';
import { Role } from '../../role/entities/role.entity';
import { User } from '../../user/entities/user.entity';
import { SearchAuthContext, SearchIamScope } from '../interfaces/search-provider.interface';

/**
 * WHICH roles, policies and accounts Global Search may show a caller — the same two rules the Roles / Policies / Users lists apply (docs/PLATFORM_RBAC.md):
 *   1. the OWNER's fixed identity — the SUPER_ADMIN role, its system policy and its account — is shown to NOBODY (it is not a role, policy or user IAM management lists);
 *   2. the two administration areas never see each other's: a BUSINESS caller finds business roles, policies and accounts only; a platform-only caller (SYSTEM_ADMIN, any other platform role) finds the
 *      platform's only; the SUPER_ADMIN — the one cross-scope identity — finds both.
 * A caller whose scope is not given is treated as a business caller (the safe answer: nothing of the platform leaks).
 */
export const iamScopeOf = (context?: SearchAuthContext): SearchIamScope => context?.iamScope ?? 'business';

/**
 * The CANONICAL address of a user / role / policy page in the caller's own administration area — /system/** for a System caller, /business/** for a Business one (the SUPER_ADMIN's context follows the
 * address). A result used to link to the legacy /system-admin/** page, which now redirects to System Administration for everybody: a business administrator's hit would have opened the System area.
 * A caller with no single area ('cross') is the SUPER_ADMIN without a context, whom the scope rules default to System.
 */
export const iamPageUrl = (context: SearchAuthContext | undefined, kind: 'users' | 'roles' | 'policies', id: number): string =>
  `${iamScopeOf(context) === 'business' ? '/business' : '/system'}/${kind}/view/${id}`;

const SYSTEM_ADMIN_POLICY_NAME = `${ROLES.SYSTEM_ADMIN} Policy`;

/** Whether a role is a platform role: SYSTEM_ADMIN by its exact name, any other by the scope registry (when the caller's context carries it). */
export const isSystemScopeRoleRow = (role: Pick<Role, 'id' | 'roleName'>, context?: SearchAuthContext): boolean =>
  role.roleName === ROLES.SYSTEM_ADMIN || role.roleName === ROLES.SUPER_ADMIN || (context?.systemRoleIds?.has(role.id) ?? false);

/** Keeps the roles the caller is not entitled to find OUT of a role search. */
export function applyRoleSearchScope(qb: SelectQueryBuilder<Role>, context?: SearchAuthContext): void {
  qb.andWhere('BINARY role.roleName <> :ownerRoleName', { ownerRoleName: ROLES.SUPER_ADMIN });
  const scope = iamScopeOf(context);
  const ids = [...(context?.systemRoleIds ?? [])];
  if (scope === 'business') {
    qb.andWhere('BINARY role.roleName <> :systemAdminRoleName', { systemAdminRoleName: ROLES.SYSTEM_ADMIN });
    if (ids.length > 0) qb.andWhere('role.id NOT IN (:...systemRoleIds)', { systemRoleIds: ids });
  } else if (scope === 'system') {
    if (ids.length > 0) qb.andWhere('(BINARY role.roleName = :systemAdminRoleName OR role.id IN (:...systemRoleIds))', { systemAdminRoleName: ROLES.SYSTEM_ADMIN, systemRoleIds: ids });
    else qb.andWhere('BINARY role.roleName = :systemAdminRoleName', { systemAdminRoleName: ROLES.SYSTEM_ADMIN });
  }
}

/** Keeps the policies the caller is not entitled to find OUT of a policy search. */
export function applyPolicySearchScope(qb: SelectQueryBuilder<Policy>, context?: SearchAuthContext): void {
  qb.andWhere(`NOT ${ownerPolicySql('policy')}`, ownerPolicyParams());
  const scope = iamScopeOf(context);
  const ids = [...(context?.systemPolicyIds ?? [])];
  if (scope === 'business') {
    qb.andWhere('BINARY policy.name <> :systemAdminPolicyName', { systemAdminPolicyName: SYSTEM_ADMIN_POLICY_NAME });
    if (ids.length > 0) qb.andWhere('policy.id NOT IN (:...systemPolicyIds)', { systemPolicyIds: ids });
  } else if (scope === 'system') {
    if (ids.length > 0) qb.andWhere('(BINARY policy.name = :systemAdminPolicyName OR policy.id IN (:...systemPolicyIds))', { systemAdminPolicyName: SYSTEM_ADMIN_POLICY_NAME, systemPolicyIds: ids });
    else qb.andWhere('BINARY policy.name = :systemAdminPolicyName', { systemAdminPolicyName: SYSTEM_ADMIN_POLICY_NAME });
  }
}

/** The SQL "the account holds one of these roles" (EXACT names, BINARY — the database compares names loosely — and/or role ids), under an alias of its own. */
function holdsRoleSql(alias: string, nameParam: string, idsParam: string | null): string {
  return `EXISTS (
    SELECT 1
    FROM user_roles ur_${alias}
    INNER JOIN roles r_${alias} ON r_${alias}.id = ur_${alias}.role_id AND r_${alias}.deleted_at IS NULL
    WHERE ur_${alias}.user_id = u.id
      AND ur_${alias}.deleted_at IS NULL
      AND (BINARY r_${alias}.role_name IN (:...${nameParam})${idsParam ? ` OR r_${alias}.id IN (:...${idsParam})` : ''})
  )`;
}

/** Keeps the accounts the caller is not entitled to find OUT of a user search: the owner's own account for everybody, and the other area's accounts (a business caller never finds a platform
 *  administrator; a platform-only caller never finds a business user). */
export function applyUserSearchScope(qb: SelectQueryBuilder<User>, context?: SearchAuthContext): void {
  qb.andWhere(`NOT ${holdsRoleSql('owner', 'ownerRoleNames', null)}`, { ownerRoleNames: [ROLES.SUPER_ADMIN] });
  const scope = iamScopeOf(context);
  const ids = [...(context?.systemRoleIds ?? [])];
  const params: Record<string, unknown> = { platformRoleNames: [ROLES.SYSTEM_ADMIN], ...(ids.length > 0 ? { systemRoleIds: ids } : {}) };
  const platform = holdsRoleSql('platform', 'platformRoleNames', ids.length > 0 ? 'systemRoleIds' : null);
  if (scope === 'business') qb.andWhere(`NOT ${platform}`, params);
  else if (scope === 'system') qb.andWhere(platform, params);
}
