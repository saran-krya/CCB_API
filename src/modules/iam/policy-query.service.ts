import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository, SelectQueryBuilder } from 'typeorm';
import { paginate } from '../../common/utils/pagination.util';
import { Role } from '../role/entities/role.entity';
import { Policy, POLICY_TYPE_LABEL } from './entities/policy.entity';
import { PolicyStatement } from './entities/policy-statement.entity';
import { RolePolicy } from './entities/role-policy.entity';
import { POLICY_ATTACHED_ROLE_SORT_EXPRESSIONS, PolicyAttachedRolesQueryDto } from './dto/policy-attached-roles-query.dto';
import { POLICY_LIST_SORT_EXPRESSIONS, POLICY_SEARCH_COLUMNS, PolicyListQueryDto } from './dto/policy-list-query.dto';
import { applySearch } from '../../common/utils/search-text.util';
import { applySort } from '../../common/utils/sort.util';
import { SORT_ORDER } from '../../common/constants/sort.constants';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { Actor, workingScope } from '../../common/security/actor';
import { ADMINISTRATOR_ROLES, ownerPolicyParams, ownerPolicySql, SYSTEM_PROTECTED_ROLE_NAMES, PREDEFINED_ROLE_NAMES } from '../../common/security/administrator-roles';
import { ACTOR_KIND } from '../../common/constants/auth.constants';
import { RBAC_SCOPE } from '../../common/constants/rbac-scope.constants';
import { RbacScopeService } from './rbac-scope.service';

// How many roles hold the policy — a correlated subquery selected as an alias (never joined), so a page still
// holds one row per policy and TypeORM can order a skip/take page by it.
const ATTACHED_ROLE_COUNT_SQL = `(
  SELECT COUNT(*)
  FROM role_policies rp_att
  WHERE rp_att.policyId = policy.id AND rp_att.deleted_at IS NULL
)`;

// A role the policy is NOT attached to, for the role alias given — a NOT EXISTS over the join table (never a join),
// so a page still holds one row per role. Written out with `deleted_at` like ATTACHED_ROLE_COUNT_SQL above.
const roleNotAttachedSql = (roleAlias: string) => `NOT EXISTS (
  SELECT 1
  FROM role_policies rp_att
  WHERE rp_att.roleId = ${roleAlias}.id AND rp_att.policyId = :policyId AND rp_att.deleted_at IS NULL
)`;

/**
 * Read side of Policy Management: the Policies list, and the roles one policy is / is not attached to, each searched /
 * filtered / sorted / paged here. Everything a row says about itself — its type label, its "Attached roles" text,
 * why it can't be deleted — and the filter options come from this service, so the web client holds none of it.
 * Kept apart from IamService (which owns the writes and the authorization maths) so the list rules stay small. Which policies and roles a list holds is the VIEWER'S scope
 * (workingScope: a System administrator's System ones, a Business administrator's Business ones, the SUPER_ADMIN's the scope its request names) — never a permission code: the policy / role
 * permissions are ONE common set for both administration areas, with no platform twin.
 */
@Injectable()
export class PolicyQueryService {
  constructor(
    @InjectRepository(Policy) private readonly policies: Repository<Policy>,
    @InjectRepository(PolicyStatement) private readonly statements: Repository<PolicyStatement>,
    @InjectRepository(Role) private readonly roles: Repository<Role>,
    // The RBAC scope registry (global module, docs/PLATFORM_RBAC.md). Optional so a unit test can build the service without it — absent, no list is scope-filtered (as before the scopes).
    @Optional() private readonly rbacScope?: RbacScopeService,
  ) {}

  /** The policies of the viewer's WORKING scope (workingScope): a platform-only administrator is listed the PLATFORM policies only, a business viewer the BUSINESS policies only, and the super
   *  administrator the scope the request names (`?scope=`; the PLATFORM policies when it names none). No viewer (an internal caller) filters nothing. */
  private async applyPolicyScope(qb: SelectQueryBuilder<Policy>, viewer: Actor | undefined): Promise<void> {
    // The owner's system policy ("SUPER_ADMIN Policy") is part of the SUPER_ADMIN's fixed identity, not a policy IAM manages: no signed-in user is listed it, a super administrator included.
    // (recognised by name, or — for an installation that kept the pre-rename name, "GLOBAL_ADMIN Policy" — as the system policy attached to the exact SUPER_ADMIN role: ownerPolicySql)
    if (viewer !== undefined && viewer.kind === ACTOR_KIND.USER) qb.andWhere(`NOT ${ownerPolicySql('policy')}`, ownerPolicyParams());
    if (!this.rbacScope || viewer === undefined) return;
    const wanted = workingScope(viewer);
    if (wanted === undefined) return;
    const platformIds = [...(await this.rbacScope.systemPolicyIds())];
    if (wanted === RBAC_SCOPE.SYSTEM) {
      if (platformIds.length > 0) qb.andWhere('policy.id IN (:...systemPolicyIds)', { systemPolicyIds: platformIds });
      else qb.andWhere('1 = 0');
    } else if (platformIds.length > 0) {
      qb.andWhere('policy.id NOT IN (:...systemPolicyIds)', { systemPolicyIds: platformIds });
    }
  }

  async list(query: PolicyListQueryDto, viewer?: Actor) {
    const qb = this.policies.createQueryBuilder('policy').addSelect(ATTACHED_ROLE_COUNT_SQL, 'attached_role_count');
    await this.applyPolicyScope(qb, viewer);

    applySearch(qb, POLICY_SEARCH_COLUMNS, query.search);
    if (query.type) {
      qb.andWhere('policy.isSystem = :isSystem', { isSystem: query.type === 'system' });
    }
    if (query.attachment) {
      qb.andWhere(`${ATTACHED_ROLE_COUNT_SQL} ${query.attachment === 'attached' ? '> 0' : '= 0'}`);
    }
    if (query.excludeIds?.length) {
      qb.andWhere('policy.id NOT IN (:...excludeIds)', { excludeIds: query.excludeIds });
    }

    // ORDER BY only ever from the allowlist; ties fall back to the name so the order never jumps between requests.
    applySort(qb, POLICY_LIST_SORT_EXPRESSIONS, query, { key: 'name', order: SORT_ORDER.ASC }, 'policy.name');

    const page = await paginate(qb, query);
    const policyIds = page.items.map((policy) => policy.id);
    const [attachedCounts, actionCounts, allRoles, systemRoleIds] = await Promise.all([
      this.getAttachedRoleCounts(policyIds),
      this.getActionCounts(policyIds),
      this.roles.count(),
      this.rbacScope && viewer !== undefined ? this.rbacScope.systemRoleIds() : Promise.resolve(new Set<number>()),
    ]);
    // The roles that could still receive a policy are the roles of the VIEWER's working scope: the platform roles when it works on the platform, every other role for the rest.
    const totalRoles = viewer !== undefined && workingScope(viewer) === RBAC_SCOPE.SYSTEM ? systemRoleIds.size : allRoles - systemRoleIds.size;

    return {
      items: page.items.map((policy) => {
        const attachedRoleCount = attachedCounts.get(policy.id) ?? 0;
        return {
          id: policy.id,
          name: policy.name,
          description: policy.description ?? null,
          isSystem: policy.isSystem,
          typeLabel: policy.isSystem ? POLICY_TYPE_LABEL.system : POLICY_TYPE_LABEL.custom,
          attachedRoleCount,
          // Roles that could still receive this policy — what the Attach page lists. A role's policy links go with it
          // when it is deleted (RoleService.remove), so total roles minus attached is exact.
          availableRoleCount: Math.max(totalRoles - attachedRoleCount, 0),
          usedAsLabel: attachedRoleCount === 0 ? 'None' : `${attachedRoleCount} role${attachedRoleCount === 1 ? '' : 's'}`,
          actionCount: actionCounts.get(policy.id) ?? 0,
          deleteBlockedReason: this.deleteBlockedReason(policy, attachedRoleCount),
        };
      }),
      pagination: page.pagination,
      meta: {
        attachmentOptions: [
          { value: 'attached', label: 'Attached' },
          { value: 'unattached', label: 'Unattached' },
        ],
        typeOptions: [
          { value: 'system', label: POLICY_TYPE_LABEL.system },
          { value: 'custom', label: POLICY_TYPE_LABEL.custom },
        ],
      },
    };
  }

  /** The roles one policy is attached to, as a searchable / filterable / sortable / paged list. The category
   *  filter's options are the categories those roles actually have. */
  attachedRoles(policyId: number, query: PolicyAttachedRolesQueryDto, viewer?: Actor) {
    return this.rolePage(policyId, query, viewer, (alias) =>
      this.roles
        .createQueryBuilder(alias)
        .innerJoin(RolePolicy, 'rp', `rp.roleId = ${alias}.id AND rp.policyId = :policyId`, { policyId }),
    );
  }

  /** The roles one policy is NOT attached to — the Attach page's list. Same search / filter / sort / paging and the
   *  same row shape as attachedRoles, so the two pages share one layout; the two lists never hold the same role. The three predefined,
   *  system-managed roles — SUPER_ADMIN, SYSTEM_ADMIN and BUSINESS_ADMIN — are never offered: nothing but their own system policy is ever attached to them. */
  availableRoles(policyId: number, query: PolicyAttachedRolesQueryDto, viewer?: Actor) {
    return this.rolePage(policyId, query, viewer, (alias) =>
      this.roles
        .createQueryBuilder(alias)
        .andWhere(roleNotAttachedSql(alias), { policyId })
        .andWhere(`BINARY ${alias}.roleName NOT IN (:...predefinedRoles)`, { predefinedRoles: [...PREDEFINED_ROLE_NAMES] }),
    );
  }

  /** One page of a role list scoped to a policy. `scope` builds the base query for a role alias — it runs twice, once
   *  for the page and once for the category options, which come from the roles in scope only. A `viewer` who is not a super
   *  administrator never sees an administrator role (SUPER_ADMIN) in either list — like every other role list — and sees the roles of its WORKING scope only (workingScope). */
  private async rolePage(
    policyId: number,
    query: PolicyAttachedRolesQueryDto,
    viewer: Actor | undefined,
    baseScope: (alias: string) => SelectQueryBuilder<Role>,
  ) {
    if (!(await this.policies.exist({ where: { id: policyId } }))) throw new NotFoundException(ERROR_MESSAGES.POLICY_NOT_FOUND);

    const systemRoleIds = this.rbacScope && viewer ? [...(await this.rbacScope.systemRoleIds())] : [];
    // A policy attaches only to a role of its OWN scope, so the roles of this page are the roles of the policy's scope — which, for every viewer but the super administrator (who reaches both
    // scopes), is its working scope anyway: the controller has already refused a policy of the other scope.
    const policyScope = this.rbacScope && viewer ? await this.rbacScope.scopeOfPolicyId(policyId) : undefined;
    const scope = (alias: string): SelectQueryBuilder<Role> => {
      const built = baseScope(alias);
      if (!viewer) return built;
      // the SUPER_ADMIN role is the owner's fixed identity, not a role IAM manages: it is in no signed-in user's list — a super administrator's included
      ADMINISTRATOR_ROLES.forEach((name, index) => built.andWhere(`BINARY ${alias}.roleName <> :administratorRole${index}`, { [`administratorRole${index}`]: name }));
      const wanted = policyScope ?? workingScope(viewer);
      if (wanted === RBAC_SCOPE.SYSTEM) {
        // a viewer working on the platform is listed the PLATFORM roles only
        if (systemRoleIds.length > 0) built.andWhere(`${alias}.id IN (:...systemRoleIds)`, { systemRoleIds });
        else built.andWhere(`BINARY ${alias}.roleName IN (:...platformRoleNames)`, { platformRoleNames: [...SYSTEM_PROTECTED_ROLE_NAMES] });
      } else if (wanted === RBAC_SCOPE.BUSINESS && systemRoleIds.length > 0) {
        built.andWhere(`${alias}.id NOT IN (:...systemRoleIds)`, { systemRoleIds });
      }
      return built;
    };
    const qb = scope('role').leftJoinAndSelect('role.userCategory', 'userCategory');

    applySearch(qb, ['role.roleName'], query.search);
    if (query.userCategoryId) qb.andWhere('role.userCategoryId = :userCategoryId', { userCategoryId: query.userCategoryId });

    // ORDER BY only ever from the allowlist; ties fall back to the role name.
    applySort(qb, POLICY_ATTACHED_ROLE_SORT_EXPRESSIONS, query, { key: 'roleName', order: SORT_ORDER.ASC }, 'role.roleName');

    const [page, categoryRows] = await Promise.all([
      paginate(qb, query),
      scope('role')
        .innerJoin('role.userCategory', 'uc')
        .select('uc.id', 'id')
        .addSelect('uc.label', 'label')
        .groupBy('uc.id')
        .addGroupBy('uc.label')
        .getRawMany<{ id: number; label: string }>(),
    ]);

    return {
      items: page.items.map((role) => ({
        id: role.id,
        roleName: role.roleName,
        userCategoryLabel: role.userCategory?.label ?? null,
      })),
      pagination: page.pagination,
      meta: {
        userCategoryOptions: categoryRows
          .map((row) => ({ value: Number(row.id), label: row.label }))
          .sort((a, b) => a.label.localeCompare(b.label)),
      },
    };
  }

  /** Why this policy can't be deleted, or null when it can be tried (delete itself still enforces every rule). */
  private deleteBlockedReason(policy: Pick<Policy, 'isSystem'>, attachedRoleCount: number): string | null {
    if (policy.isSystem) return 'This policy is system-managed and cannot be deleted.';
    if (attachedRoleCount > 0) {
      return `Attached to ${attachedRoleCount} role${attachedRoleCount === 1 ? '' : 's'} — detach it from every role first.`;
    }
    return null;
  }

  private async getAttachedRoleCounts(policyIds: number[]): Promise<Map<number, number>> {
    if (policyIds.length === 0) return new Map();
    const rows = await this.policies.manager
      .createQueryBuilder(RolePolicy, 'rp')
      .select('rp.policyId', 'policyId')
      .addSelect('COUNT(*)', 'count')
      .where('rp.policyId IN (:...policyIds)', { policyIds })
      .groupBy('rp.policyId')
      .getRawMany<{ policyId: number; count: string }>();
    return new Map(rows.map((row) => [Number(row.policyId), Number(row.count)]));
  }

  /** Distinct action codes a policy grants across all its statements — one query for the page. */
  private async getActionCounts(policyIds: number[]): Promise<Map<number, number>> {
    if (policyIds.length === 0) return new Map();
    const statements = await this.statements.find({ where: { policyId: In(policyIds) } });
    const codesByPolicy = new Map<number, Set<string>>();
    for (const statement of statements) {
      const codes = codesByPolicy.get(statement.policyId) ?? new Set<string>();
      statement.actions.forEach((code) => codes.add(code));
      codesByPolicy.set(statement.policyId, codes);
    }
    return new Map([...codesByPolicy].map(([policyId, codes]) => [policyId, codes.size]));
  }
}
