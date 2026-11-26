import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  ConflictException,
  Optional,
} from '@nestjs/common';

import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository, SelectQueryBuilder } from 'typeorm';

import { AuditService } from '../../audit/audit.service';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { paginate } from '../../common/utils/pagination.util';
import { releaseSoftDeletedUnique } from '../../common/utils/release-soft-deleted-unique';
import { Actor, actorUserId, isSystemScopeActor, isSuperAdminActor, withinActiveContext, workingScope } from '../../common/security/actor';
import { ACTOR_KIND } from '../../common/constants/auth.constants';
import {
  ADMINISTRATOR_ROLES,
  SYSTEM_PROTECTED_ROLE_NAMES,
  canonicalRoleName,
  exactRoleName,
  isAdministratorRoleName,
  isSystemProtectedRoleName,
  isReservedRoleName,
  isSystemAdministratorRoleName,
} from '../../common/security/administrator-roles';

import {
  CreateRoleDto,
  UpdateRoleDto,
} from './dto/create-role.dto';

import { ROLE_PICKER_SORT_EXPRESSIONS, RolePickerQueryDto } from './dto/role-picker-query.dto';
import { Role } from './entities/role.entity';
import { ROLE_LIST_SORT_EXPRESSIONS, ROLE_SEARCH_COLUMNS, RoleQueryDto } from '@app/common/dto/role-paginatoin.dto';
import { applySearch } from '../../common/utils/search-text.util';
import { applySort } from '../../common/utils/sort.util';
import { LovService } from '../lov/lov.service';
import { UserRoleService } from '../user-role/user-role.service';
import { AssignmentBoundaryService } from '../iam/assignment-boundary.service';
import { RbacScopeService } from '../iam/rbac-scope.service';
import { RBAC_ENTITY_KIND, RBAC_SCOPE, RbacScope } from '../../common/constants/rbac-scope.constants';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { AUDIT_MODULE, AUDIT_ACTION } from '../../audit/audit.constants';
import { SORT_ORDER } from '../../common/constants/sort.constants';
import { LOV_CATEGORY } from '../lov/lov.constants';

// The reserved-role-name check (isReservedRoleName/canonicalRoleName — SUPER_ADMIN and any Unicode look-alike of it)
// now lives in common/security/administrator-roles.ts, re-exported here for this file's own call sites below, so
// every write path that can create or rename a role (this service AND RolePermissionsService's legacy tree editor)
// shares the exact same definition instead of each keeping its own copy.

/** The reason a role is listed but not assignable when it grants permissions the signed-in user does not hold (the assignment boundary). */
const ASSIGNMENT_BOUNDARY_REASON = 'This role grants permissions you do not hold.';

/** Whether `actor` may see the administrator role (SUPER_ADMIN) in a role list: only the system. The SUPER_ADMIN is the installation's ONE fixed top-level administrator — a predefined identity, not an
 *  ordinary manageable role — so it is listed to NO signed-in user, a super administrator included (docs/PLATFORM_RBAC.md). With no actor at all, `whenNoActor` decides (the pickers hide it — the safe
 *  answer — while a plain list call without a viewer is unchanged). */
const mayListAdministratorRoles = (actor: Actor | undefined, whenNoActor: boolean): boolean => (actor === undefined ? whenNoActor : actor.kind === ACTOR_KIND.SYSTEM);

// Correlated subqueries behind the sortable count columns — selected as aliases (never joined) so a page
// still holds one row per role.
const ASSIGNED_USER_COUNT_SQL = `(
  SELECT COUNT(*)
  FROM user_roles ur_count
  WHERE ur_count.role_id = role.id AND ur_count.deleted_at IS NULL
)`;
const POLICY_COUNT_SQL = `(
  SELECT COUNT(*)
  FROM role_policies rp_count
  WHERE rp_count.roleId = role.id AND rp_count.deleted_at IS NULL
)`;

@Injectable()
export class RoleService {
  constructor(
    @InjectRepository(Role)
    private readonly roles: Repository<Role>,

    private readonly lovService: LovService,

    private readonly audit: AuditService,

    private readonly userRoleService: UserRoleService,

    // Raw COUNT checks only (workflow_approval_levels / workflow_definition_levels /
    // workflow_instance_steps), in remove() below — avoids importing Workflow's entities into this
    // module just for an existence check, and the risk of a circular module dependency that would
    // bring (Role -> Workflow -> ... -> Role already depends on Role the other way).
    private readonly dataSource: DataSource,

    // The assignment boundary: which roles the signed-in user may hand out (the pickers' `assignable` flag). UserRoleService enforces
    // the same rule on the write — this only lets the screen say so up front.
    private readonly assignmentBoundary: AssignmentBoundaryService,

    // The RBAC scope registry (global module, docs/PLATFORM_RBAC.md): which roles are PLATFORM roles. Optional so a unit test can build the service without it — absent, SUPER_ADMIN is the
    // only platform role (by its name) and nobody can create a platform role, which is how the service behaved before the scopes.
    @Optional() private readonly rbacScope?: RbacScopeService,
  ) { }

  /** The ids of the PLATFORM roles; empty when no registry is present. */
  private async platformRoleIdSet(): Promise<ReadonlySet<number>> {
    return this.rbacScope ? this.rbacScope.systemRoleIds() : new Set<number>();
  }

  /** Whether `role` is a platform role: SUPER_ADMIN and SYSTEM_ADMIN by their exact names, any other by the scope registry. */
  private async isSystemScopeRole(role: Pick<Role, 'id' | 'roleName'>): Promise<boolean> {
    return isSystemProtectedRoleName(role.roleName) || (this.rbacScope ? this.rbacScope.isSystemScopeRoleId(role.id) : false);
  }

  /**
   * Creates a role. The role is born in the WORKING scope of the ACTOR (workingScope): a platform-only administrator creates a PLATFORM role (recorded in the scope registry, in the same
   * transaction), a business administrator (or a business role) a BUSINESS role, and the SUPER_ADMIN — the one cross-scope identity — the scope its request names (`?scope=`; the platform when it
   * names none). Nothing in the BODY chooses the scope, so no payload can mint a role in a scope the caller does not work in. A platform role can be created only once the scope table exists (503
   * otherwise). SUPER_ADMIN, SYSTEM_ADMIN and BUSINESS_ADMIN — and any look-alike of them — are reserved names: no role is ever created as one.
   */
  async create(
    dto: CreateRoleDto,
    actorId?: number,
    actor?: Actor,
  ) {
    const roleName = dto.roleName.trim();
    if (isReservedRoleName(roleName)) {
      throw new ForbiddenException(
        `"${roleName}" is a reserved system role name and cannot be created.`,
      );
    }
    const scope: RbacScope = (actor !== undefined ? workingScope(actor) : undefined) ?? RBAC_SCOPE.BUSINESS;
    if (scope === RBAC_SCOPE.SYSTEM) await this.rbacScope?.assertInstalled();

    const existingRole =
      await this.roles.findOne({
        where: {
          roleName,
        },
      });

    if (existingRole) {
      throw new ConflictException(
        ERROR_MESSAGES.ROLE_ALREADY_EXISTS,
      );
    }

    const role = this.roles.create({
      roleName,
      roleDescription:
        dto.roleDescription,
      userCategoryId:
        dto.userCategoryId,
      canBeReportingManager:
        dto.canBeReportingManager ??
        false,
    });

    // A deleted role keeps its name reserved at the database index; release it so the name is reusable.
    const saved = await this.dataSource.transaction(async (manager) => {
      await releaseSoftDeletedUnique(manager, Role, 'roleName', roleName);
      const created = await manager.getRepository(Role).save(role);
      // A platform role is recorded as one in the same transaction as the role itself: it is never, even for an instant, a business role.
      if (scope === RBAC_SCOPE.SYSTEM) await this.rbacScope?.markSystemScope(RBAC_ENTITY_KIND.ROLE, created.id, manager);
      return created;
    });

    await this.audit.record({
      moduleName: AUDIT_MODULE.ROLES,
      entityId: saved.id,
      action: AUDIT_ACTION.CREATE,
      newValue: { ...saved, scope },
      performedBy: actorId,
    });

    return saved;
  }

  /** Roles list: searched, filtered by User Category / created date, sorted and paged here. The counts are
   *  correlated subqueries exposed as selected aliases (one row per role, and an alias is what TypeORM can
   *  order a skip/take page by). `isSystem` / `deleteBlockedReason` are the server's own rules, so the client
   *  never decides from a role's name whether it may be deleted. The User Category filter's options ride along
   *  in `meta` so the client never hardcodes which categories exist. */
  async RoleLists(
    query: RoleQueryDto,
    actor?: Actor,
  ) {
    const qb = this.roles
      .createQueryBuilder("role")
      .leftJoinAndSelect("role.userCategory", "userCategory")
      .addSelect(ASSIGNED_USER_COUNT_SQL, "assigned_user_count")
      .addSelect(POLICY_COUNT_SQL, "policy_count");

    // The two scopes never see each other's roles: a viewer is listed the roles of its WORKING scope only (a platform-only administrator the PLATFORM roles, everyone else the business roles, the
    // SUPER_ADMIN the scope it names with `?scope=`) — the rule holds at the source.
    await this.hideAdministratorRoles(qb, actor, true);

    applySearch(qb, ROLE_SEARCH_COLUMNS, query.search);

    if (query.userCategoryId) {
      qb.andWhere(
        "role.userCategoryId = :userCategoryId",
        { userCategoryId: query.userCategoryId },
      );
    }

    if (query.createdAt) {
      qb.andWhere(
        "DATE(role.createdAt) = :createdAt",
        { createdAt: query.createdAt },
      );
    }

    // ORDER BY only ever from the allowlist; ties fall back to the name so the order never jumps between requests.
    applySort(qb, ROLE_LIST_SORT_EXPRESSIONS, query, { key: "createdAt" }, "role.roleName");

    const [result, userCategories] = await Promise.all([
      paginate(qb, query),
      this.lovService.findByCategory(LOV_CATEGORY.USER_CATEGORY),
    ]);

    // One grouped query per count for the whole page, not one per row — see
    // UserRoleService.getUserCountsByRoleIds's own doc comment on why this avoids N+1.
    const roleIds = result.items.map((role) => role.id);
    const [userCounts, policyCounts] = await Promise.all([
      this.userRoleService.getUserCountsByRoleIds(roleIds),
      this.getPolicyCountsByRoleIds(roleIds),
    ]);

    return {
      items: result.items.map((role) => {
        const assignedUserCount = userCounts.get(role.id) ?? 0;
        return {
          roleId: role.id,
          roleName: role.roleName,
          roleDescription: role.roleDescription,
          userCategoryType: role.userCategory?.label ?? null,
          created: role.createdAt,
          assignedUserCount,
          policyCount: policyCounts.get(role.id) ?? 0,
          isSystem: this.isSystemRole(role),
          deleteBlockedReason: this.deleteBlockedReason(role, assignedUserCount),
        };
      }),
      pagination: result.pagination,
      meta: { userCategoryOptions: this.toCategoryOptions(userCategories) },
    };
  }

  /** A system-managed (predefined) role — SUPER_ADMIN, SYSTEM_ADMIN or BUSINESS_ADMIN: the guards and the boot-time grant reconciliation match them by exact name, so they can be neither renamed
   *  nor deleted. */
  private isSystemRole(role: Pick<Role, "roleName">): boolean {
    return isReservedRoleName(role.roleName);
  }

  /** Whether the signed-in user may hand this role out in Create User / Assign Roles. SUPER_ADMIN is only ever LISTED to a super administrator
   *  (hideAdministratorRoles); the flag below is the second line of defence, the same rule UserRoleService enforces on the write — should an
   *  administrator role reach the list for anyone else, it is shown unassignable instead of letting a request fail. */
  private assignability(
    role: Pick<Role, "id" | "roleName">,
    actor?: Actor,
    excessCodes?: readonly string[],
    systemRoleIds?: ReadonlySet<number>,
  ): { assignable: boolean; assignableReason: string | null } {
    // An administrator role is handed out only by a super administrator — the same rule UserRoleService enforces on the write. The pickers
    // do not even list it to anyone else; a delegated administrator ("ADMIN") can never see or assign it.
    const restricted = isAdministratorRoleName(role.roleName);
    const mayAssign = actor !== undefined && isSuperAdminActor(actor);
    if (restricted && !mayAssign) return { assignable: false, assignableReason: `Only ${role.roleName} can assign this role.` };
    // SYSTEM_ADMIN and any other platform role are handed out by a platform administrator (or the system) only — never by a business administrator or a business role.
    if (!restricted && (isSystemAdministratorRoleName(role.roleName) || systemRoleIds?.has(role.id)) && !(actor !== undefined && (isSuperAdminActor(actor) || isSystemScopeActor(actor)))) {
      return { assignable: false, assignableReason: 'Only a platform administrator can assign a platform role.' };
    }
    // The assignment boundary: a role that grants anything the signed-in user does not hold cannot be handed out by them.
    if (excessCodes && excessCodes.length > 0) return { assignable: false, assignableReason: ASSIGNMENT_BOUNDARY_REASON };
    return { assignable: true, assignableReason: null };
  }

  /** For a delegated administrator: per role, the permissions it grants that the actor does not hold (the assignment boundary) — one lookup
   *  for the whole list. `undefined` for a super administrator and the system, which are unbounded. */
  private async boundaryExcess(roleIds: number[], actor?: Actor): Promise<Map<number, string[]> | undefined> {
    if (!actor || isSuperAdminActor(actor) || roleIds.length === 0) return undefined;
    const held = await this.assignmentBoundary.codesHeldBy(actor);
    return this.assignmentBoundary.excessOf(roleIds, held);
  }

  /** Keeps every role the viewer is not entitled to see OUT of a role list: the roles of the other scope, and the administrator role (SUPER_ADMIN) for every signed-in user — it is a fixed identity, not a manageable role. The comparison is
   *  BINARY — the exact stored name, like every other administrator-role check — so a look-alike role of a different spelling is an ordinary role and stays listed. */
  // `whenNoActor`: whether the role may be listed when there is NO viewer at all — false for the pickers (the safe answer: SUPER_ADMIN is not offered),
  // true for the plain list an internal caller reads without a viewer (nothing hidden). A viewer who is given always decides.
  private async hideAdministratorRoles(qb: SelectQueryBuilder<Role>, actor: Actor | undefined, whenNoActor: boolean): Promise<void> {
    const systemRoleIds = [...(await this.platformRoleIdSet())];
    const wanted = actor !== undefined ? workingScope(actor) : undefined;
    // A viewer working on the PLATFORM — a platform-only administrator (SYSTEM_ADMIN, any other platform role), or the SUPER_ADMIN on the platform side — is listed the PLATFORM roles and no other: the
    // business's roles — Billing Manager, Finance Officer, the predefined BUSINESS_ADMIN, ... — are the business administrator's and are not in a platform list, picker or count.
    if (wanted === RBAC_SCOPE.SYSTEM) {
      if (systemRoleIds.length > 0) qb.andWhere('(BINARY role.roleName IN (:...platformRoleNames) OR role.id IN (:...systemRoleIds))', { platformRoleNames: [...SYSTEM_PROTECTED_ROLE_NAMES], systemRoleIds });
      else qb.andWhere('BINARY role.roleName IN (:...platformRoleNames)', { platformRoleNames: [...SYSTEM_PROTECTED_ROLE_NAMES] });
      // ...but never the SUPER_ADMIN role: the owner is a fixed, predefined identity, not a role the System Administration area manages — it is in no list, for anybody
      ADMINISTRATOR_ROLES.forEach((name, index) => qb.andWhere(`BINARY role.roleName <> :administratorRole${index}`, { [`administratorRole${index}`]: name }));
      return;
    }
    // A viewer working on the BUSINESS (a business administrator, a delegated business role, or the SUPER_ADMIN on the business side) is never shown a platform role — SUPER_ADMIN and SYSTEM_ADMIN included.
    // The viewer decides alone: with NO viewer (an internal caller) `whenNoActor` does.
    if (wanted === undefined && mayListAdministratorRoles(actor, whenNoActor)) return;
    SYSTEM_PROTECTED_ROLE_NAMES.forEach((name, index) => qb.andWhere(`BINARY role.roleName <> :platformProtectedRole${index}`, { [`platformProtectedRole${index}`]: name }));
    if (systemRoleIds.length > 0) qb.andWhere('role.id NOT IN (:...systemRoleIds)', { systemRoleIds });
  }

  /** The owner role (SUPER_ADMIN) is not an option in a role PICKER or DROPDOWN — those exist to hand roles out, and the owner role is not handed out through them, to anybody (a SYSTEM_ADMIN
   *  account is created with SYSTEM_ADMIN and, optionally, other platform roles; docs/PLATFORM_RBAC.md). The Roles LIST and the role filter do not list it either (hideAdministratorRoles): the owner is a fixed identity. */
  private hideOwnerRole(qb: SelectQueryBuilder<Role>): void {
    ADMINISTRATOR_ROLES.forEach((name, index) => qb.andWhere(`BINARY role.roleName <> :ownerRole${index}`, { [`ownerRole${index}`]: name }));
  }

  /** 404 (not 403 — the role's existence is not confirmed) for a role the viewer is not entitled to know exists: the SUPER_ADMIN role for anybody but a super administrator, and a role of the other
   *  scope — a business role for a platform-only administrator, a platform role for a business viewer. The super administrator (and the system) reaches both scopes. With NO viewer a platform role is
   *  never found (the safe answer). */
  private async assertVisibleTo(role: Pick<Role, 'id' | 'roleName'>, actor: Actor | undefined): Promise<void> {
    const mayReachBothScopes = actor !== undefined && isSuperAdminActor(actor);
    // the SUPER_ADMIN role is the owner's fixed identity, not a manageable role: it exists for role management for nobody but the system
    if (isAdministratorRoleName(role.roleName) && !(actor !== undefined && actor.kind === ACTOR_KIND.SYSTEM)) throw new NotFoundException(ERROR_MESSAGES.ROLE_NOT_FOUND);
    // The boot-time system is unbounded. A signed-in super administrator reaches the roles of its ACTIVE CONTEXT only (below), like the administrator that area belongs to.
    if (mayReachBothScopes && actor.kind !== ACTOR_KIND.USER) return;
    const platformRole = await this.isSystemScopeRole(role);
    if (mayReachBothScopes) {
      if (!withinActiveContext(actor, platformRole ? RBAC_SCOPE.SYSTEM : RBAC_SCOPE.BUSINESS)) throw new NotFoundException(ERROR_MESSAGES.ROLE_NOT_FOUND);
      return;
    }
    // the platform side sees the platform roles only, everybody else the business roles only (and no viewer at all, no platform role)
    if (platformRole !== (actor !== undefined && isSystemScopeActor(actor))) throw new NotFoundException(ERROR_MESSAGES.ROLE_NOT_FOUND);
  }

  /** Why this role can't be deleted from the list, or null when it can be tried. The delete itself still
   *  enforces every rule (see remove) — this only lets the list say so up front. */
  private deleteBlockedReason(role: Pick<Role, "roleName">, assignedUserCount: number): string | null {
    if (this.isSystemRole(role)) return `${role.roleName} is a system role and can't be deleted.`;
    if (assignedUserCount > 0) {
      return `Assigned to ${assignedUserCount} user${assignedUserCount === 1 ? "" : "s"} — reassign them to a different role first.`;
    }
    return null;
  }

  private toCategoryOptions(categories: { id: number; label: string }[]) {
    return categories
      .map((category) => ({ value: category.id, label: category.label }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }

  /** Policies attached per role, for a page of roles — one grouped query. Roles with none are absent. */
  private async getPolicyCountsByRoleIds(roleIds: number[]): Promise<Map<number, number>> {
    if (roleIds.length === 0) return new Map();
    const rows: { roleId: number; count: string }[] = await this.dataSource.query(
      `SELECT roleId AS roleId, COUNT(*) AS count FROM role_policies WHERE deleted_at IS NULL AND roleId IN (${roleIds.map(() => "?").join(",")}) GROUP BY roleId`,
      roleIds,
    );
    return new Map(rows.map((row) => [Number(row.roleId), Number(row.count)]));
  }


  async getRoleDropdown(
    userCategoryId?: number,
    actor?: Actor,
  ) {
    const qb = this.roles
      .createQueryBuilder('role')
      .leftJoinAndSelect('role.userCategory', 'userCategory');

    if (userCategoryId) {
      qb.andWhere('role.userCategoryId = :userCategoryId', { userCategoryId });
    }
    // A platform role is not an option at all for a viewer working on the business (and a business role not for one working on the platform) — not even a disabled one. (The `assignable` flag
    // below stays as a second line of defence: should such a row ever reach this list, it is still flagged unassignable.) The owner role (SUPER_ADMIN) is never an option here.
    await this.hideAdministratorRoles(qb, actor, false);
    this.hideOwnerRole(qb);

    const roles = await qb.orderBy('role.roleName', SORT_ORDER.ASC).getMany();

    // The Roles picker on Create / Edit User shows how many users hold each role. Same batched count the Roles
    // list uses for "Assigned Users" — one grouped query for the whole list, never one per role.
    const userCounts = await this.userRoleService.getUserCountsByRoleIds(roles.map((role) => role.id));
    const excess = await this.boundaryExcess(roles.map((role) => role.id), actor);
    const systemRoleIds = await this.platformRoleIdSet();

    return roles.map((role) => ({
      id: role.id,
      name: role.roleName,
      // Additive field — Create User's "Set permissions" step shows this short description when
      // picking a role (AWS IAM-inspired redesign). Deliberately extending this already-reachable-
      // by-this-page dropdown endpoint rather than adding a call to a more restrictively-guarded
      // one (GET /roles/:id needs VIEW_ROLE, which not everyone who can open Create / Edit User holds, and the
      // role-policies endpoints are SUPER_ADMIN-only), so this keeps working for
      // whichever role the page's own CREATE_USER/EDIT_USER permission is actually granted to.
      description: role.roleDescription ?? null,
      userCategoryId: role.userCategoryId,
      userCategoryLabel: role.userCategory?.label ?? null,
      canBeReportingManager: role.canBeReportingManager,
      assignedUserCount: userCounts.get(role.id) ?? 0,
      ...this.assignability(role, actor, excess?.get(role.id), systemRoleIds),
    }));
  }

  /** The Roles picker on Create / Edit User: the same rows as getRoleDropdown, but searched, filtered by
   *  User Category, sorted and paged here — the web client sends only the query and renders the page. The
   *  "Filter by Type" options ride along in `meta` so the client never hardcodes which categories exist.
   *  The user count is a correlated subquery exposed as a selected alias (one row per role, and an alias
   *  is what TypeORM can order a skip/take page by). Each row says whether the signed-in user may assign
   *  it (`assignable`). The SUPER_ADMIN role is never listed here (see hideOwnerRole); a role of the other scope is not listed either. */
  async getRolePicker(query: RolePickerQueryDto, actor?: Actor) {
    const qb = this.roles
      .createQueryBuilder('role')
      .leftJoinAndSelect('role.userCategory', 'userCategory')
      .addSelect(ASSIGNED_USER_COUNT_SQL, 'assigned_user_count');

    applySearch(qb, ROLE_SEARCH_COLUMNS, query.search);
    if (query.userCategoryId) {
      qb.andWhere('role.userCategoryId = :userCategoryId', { userCategoryId: query.userCategoryId });
    }
    // Same rule as the dropdown: a viewer working on the platform is offered the platform roles — and only them (SUPER_ADMIN is never offered) — one working on the business the business roles.
    await this.hideAdministratorRoles(qb, actor, false);
    this.hideOwnerRole(qb);

    // ORDER BY only ever from the allowlist; ties fall back to the name so the order never jumps between requests.
    applySort(qb, ROLE_PICKER_SORT_EXPRESSIONS, query, { key: 'name', order: SORT_ORDER.ASC }, 'role.roleName');

    const [page, userCategories] = await Promise.all([
      paginate(qb, query),
      this.lovService.findByCategory(LOV_CATEGORY.USER_CATEGORY),
    ]);

    const userCounts = await this.userRoleService.getUserCountsByRoleIds(page.items.map((role) => role.id));
    const excess = await this.boundaryExcess(page.items.map((role) => role.id), actor);
    const systemRoleIds = await this.platformRoleIdSet();

    return {
      items: page.items.map((role) => ({
        id: role.id,
        name: role.roleName,
        description: role.roleDescription ?? null,
        userCategoryId: role.userCategoryId,
        userCategoryLabel: role.userCategory?.label ?? null,
        canBeReportingManager: role.canBeReportingManager,
        assignedUserCount: userCounts.get(role.id) ?? 0,
        ...this.assignability(role, actor, excess?.get(role.id), systemRoleIds),
      })),
      pagination: page.pagination,
      meta: { typeOptions: this.toCategoryOptions(userCategories) },
    };
  }

  async getRoleFilter(actor?: Actor) {
    const qb = this.roles
      .createQueryBuilder("role")
      .select([
        "role.id",
        "role.roleName",
      ]);
    await this.hideAdministratorRoles(qb, actor, false);
    const roles = await qb
      .orderBy(
        "role.roleName",
        SORT_ORDER.ASC,
      )
      .getMany();

    return roles.map((role) => ({
      id: role.id,
      name: role.roleName,
    }));
  }

  async getFilterMetadata() {
    const userCategories = await this.lovService.findByCategory(LOV_CATEGORY.USER_CATEGORY);

    return {
      userCategories: userCategories.map((lv) => ({ id: lv.id, name: lv.label })),
    };
  }


  async findOne(id: number) {
    const role =
      await this.roles.findOne({
        where: {
          id,
        },
      });

    if (!role) {
      throw new NotFoundException(
        ERROR_MESSAGES.ROLE_NOT_FOUND,
      );
    }

    return role;
  }

  /** Same lookup as `findOne`, keyed by `roleName` instead of numeric id — for callers that need to
   *  resolve a well-known role by its name constant (e.g. `ROLES.SUPER_ADMIN`) without first knowing
   *  its id. Unlike `findOne`, returns `null` rather than throwing when no such role exists — an
   *  install that has no SUPER_ADMIN role at all (should not happen in practice, but not this
   *  method's place to assert that) is a valid "nothing to resolve" outcome for a caller, not an
   *  error. */
  async findByName(roleName: string): Promise<Role | null> {
    // EXACT name (administrator-roles.ts, layer 2): the database also matches a look-alike ("SÜPER_ADMIN" for 'SUPER_ADMIN'), and a well-known role must never resolve to one.
    return this.roles.findOne({
      where: {
        roleName: exactRoleName(roleName),
      },
    });
  }

  /** `findOne` for a ROUTE: the same role, but the administrator role (SUPER_ADMIN) is not found by a viewer who may not see it. Internal
   *  callers keep using `findOne`, which has no viewer. */
  async findOneVisibleTo(id: number, actor: Actor | undefined) {
    const role = await this.findOne(id);
    await this.assertVisibleTo(role, actor);
    return role;
  }

  /** The Role Detail page's own read — same role lookup as `findOne`, plus the two facts that page
   *  needs beyond the plain entity: how many users currently hold this role, and its user-facing
   *  display fields (userCategoryType label, matching RoleLists' own projection). Kept separate from
   *  `findOne` rather than folding this into it, since `findOne`'s other two callers
   *  (RoleController's plain GET and UserService.create/addRoles's existence check) don't need this
   *  extra query on every call — this is deliberately only for the one screen that does. */
  async findOneWithDetails(id: number, actor?: Actor) {
    // userCategory is `eager: true` on the entity, so a plain findOne already joins it — no
    // explicit `relations` needed here (same reason RoleLists' own leftJoinAndSelect would be
    // redundant, if this read ever switched to a query builder).
    const role = await this.roles.findOne({ where: { id } });
    if (!role) {
      throw new NotFoundException(ERROR_MESSAGES.ROLE_NOT_FOUND);
    }
    // The details name the holders of a role — never shown for SUPER_ADMIN to a viewer who may not see that role.
    if (actor !== undefined) await this.assertVisibleTo(role, actor);

    const assignedUsers = await this.userRoleService.getUsersByRoleId(id);

    return {
      roleId: role.id,
      roleName: role.roleName,
      roleDescription: role.roleDescription,
      userCategoryId: role.userCategoryId,
      userCategoryType: role.userCategory?.label ?? null,
      canBeReportingManager: role.canBeReportingManager,
      canBeFieldInspector: role.canBeFieldInspector,
      isSystem: this.isSystemRole(role),
      assignedUserCount: assignedUsers.length,
      createdAt: role.createdAt,
      updatedAt: role.updatedAt,
    };
  }

  async update(
    id: number,
    dto: UpdateRoleDto,
    actor: Actor,
  ) {
    const role =
      await this.findOne(id);
    // A role of the OTHER scope is not found (404): a business administrator cannot edit a platform role and a platform administrator cannot edit a business role. SUPER_ADMIN keeps its own,
    // more specific refusal just below.
    if (!isAdministratorRoleName(role.roleName)) await this.assertVisibleTo(role, actor);
    // The name that will be stored: trimmed (defence in depth — the DTO already trims requests).
    const requestedName = dto.roleName?.trim();

    // The reserved system role (SUPER_ADMIN — the only predefined role) is matched BY NAME throughout
    // the system — RolesGuard's bypass and the ensureAdminPolicyGrants/ensureAdminGrants reconciliation queries — and
    // PATCH /roles/:id is a route reachable independently of the Edit Role screen's own save flow. So its name can
    // never change, and (because EDIT_ROLE is a delegable permission) only a super administrator may edit it at all.
    if (isReservedRoleName(role.roleName)) {
      const mayEdit = isSuperAdminActor(actor);
      if (!mayEdit) {
        // SUPER_ADMIN, SYSTEM_ADMIN and BUSINESS_ADMIN are all reserved, and the ONE actor allowed to edit any of them is a super administrator — never the role's own holders (a SYSTEM_ADMIN or a
        // BUSINESS_ADMIN cannot edit the role that makes it what it is).
        throw new ForbiddenException(`${role.roleName} is a system-managed role — only a super administrator (${ADMINISTRATOR_ROLES[0]}) can edit it.`);
      }
      if (requestedName !== undefined && requestedName !== role.roleName) {
        throw new ConflictException(
          `${role.roleName}'s role name is relied on throughout the system and cannot be changed.`,
        );
      }
    }
    // ...and no other role may be renamed INTO the reserved name (or a look-alike of it): RolesGuard's bypass and the
    // boot-time reconciliation recognise SUPER_ADMIN by name, so that rename would be a privilege escalation.
    if (
      requestedName !== undefined &&
      isReservedRoleName(requestedName) &&
      canonicalRoleName(requestedName) !== canonicalRoleName(role.roleName)
    ) {
      throw new ForbiddenException(`"${requestedName}" is a reserved system role name.`);
    }

    const oldValue = {
      ...role,
    };

    const exists =
      await this.roles.findOne({
        where: {
          roleName:
            requestedName ??
            role.roleName,
        },
      });

    if (
      exists &&
      exists.id !== role.id
    ) {
      throw new ConflictException(
        ERROR_MESSAGES.ROLE_ALREADY_EXISTS,
      );
    }

    role.roleName =
      requestedName ??
      role.roleName;

    role.roleDescription =
      dto.roleDescription ??
      role.roleDescription;

    role.userCategoryId =
      dto.userCategoryId ??
      role.userCategoryId;

    role.canBeReportingManager =
      dto.canBeReportingManager ??
      role.canBeReportingManager;

    const saved = await this.dataSource.transaction(async (manager) => {
      // Free the new name if a deleted role still holds it at the unique index.
      await releaseSoftDeletedUnique(manager, Role, 'roleName', role.roleName, { exceptId: id });
      return manager.getRepository(Role).save(role);
    });

    await this.audit.record({
      moduleName: AUDIT_MODULE.ROLES,
      entityId: id,
      action: AUDIT_ACTION.UPDATE,
      oldValue,
      newValue: saved,
      performedBy: actorUserId(actor),
    });

    return saved;
  }

  /**
   * Guards against every EXTERNAL dependent before deleting — a role's own grants
   * (role_permissions/role_policies) are NOT checked here and are expected to go away with it,
   * same as a Policy's own statements disappear with that Policy (see IamService.removePolicy's
   * identical "blocked only by what else depends on it" convention). What IS checked, each with
   * its own clear error rather than a raw FK violation:
   *   - user_roles: a user actually holding this role today.
   *   - workflow_approval_levels / workflow_definition_levels: this role configured as an approver.
   *   - workflow_instance_steps: an in-progress workflow step referencing this role (also the one
   *     case the DB's own FK — RESTRICT, not CASCADE — would otherwise have caught, just as a raw,
   *     unexplained SQL error instead of this message).
   * Soft-deleted (softRemove), not the hard remove() this replaced — that hard delete combined with
   * every other FK here being ON DELETE CASCADE meant deleting a role with users still assigned to
   * it silently deleted their user_roles rows too (instant, unexplained, unrecoverable lockout) the
   * moment it slipped past a guard. Soft delete never triggers those cascades at all, so this is a
   * second, independent layer of safety under the explicit checks above, not a replacement for them.
   */
  async remove(
    id: number,
    actorId?: number,
    actor?: Actor,
  ) {
    const role =
      await this.findOne(id);
    // A role of the OTHER scope is not found (404) — SUPER_ADMIN keeps its own refusal just below.
    if (actor !== undefined && !isAdministratorRoleName(role.roleName)) await this.assertVisibleTo(role, actor);

    // SUPER_ADMIN is the system's one protected platform role — the setup routes name it in @Roles(...) (there is NO blanket
    // bypass for it: common/guards/roles.guard.ts), and ensureAdminPolicyGrants/
    // ensureAdminGrants re-grant it every platform permission it may hold on every boot by this exact name. Deleting
    // it (even with zero assigned users, e.g. right after reassigning the bootstrap admin elsewhere)
    // would permanently remove the one role those mechanisms depend on existing, with nothing left to
    // reconcile into on the next restart. None of the checks below would have caught this on their own.
    // It is the ONLY predefined role, hence the only reserved one.
    if (isReservedRoleName(role.roleName)) {
      throw new ConflictException(
        `${role.roleName} is a system-managed role and cannot be deleted.`,
      );
    }

    const assignedUsers = await this.userRoleService.getUsersByRoleId(id);
    if (assignedUsers.length > 0) {
      throw new ConflictException(
        `This role is assigned to ${assignedUsers.length} user${assignedUsers.length === 1 ? '' : 's'} — reassign them to a different role before deleting it.`,
      );
    }

    const [{ count: approverCount }] = await this.dataSource.query(
      `SELECT
         (SELECT COUNT(*) FROM workflow_approval_levels WHERE roleId = ?) +
         (SELECT COUNT(*) FROM workflow_definition_levels WHERE roleId = ?) AS count`,
      [id, id],
    );
    if (Number(approverCount) > 0) {
      throw new ConflictException(
        'This role is configured as an approver in one or more approval workflows — remove it from those workflows before deleting it.',
      );
    }

    const [{ count: stepCount }] = await this.dataSource.query(
      `SELECT COUNT(*) AS count FROM workflow_instance_steps WHERE roleId = ?`,
      [id],
    );
    if (Number(stepCount) > 0) {
      throw new ConflictException(
        'This role is referenced by an in-progress workflow step and cannot be deleted while that workflow is active.',
      );
    }

    // softRemove is an UPDATE (sets deleted_at), never a DELETE — so the table's own ON DELETE
    // CASCADE foreign keys (the exact thing this method exists to avoid triggering) never fire.
    // That also means role_policies/role_permissions rows are NOT auto-cleaned by the database, so
    // they're explicitly removed here, in the same transaction as the soft-delete: left alone, a
    // deleted role would keep showing up as a real, attached entity on every Policy it still held
    // (IamService.getRolesForPolicy's LEFT JOIN has no reason to filter out a soft-deleted Role).
    // Hard-deleted, not soft — these are pure junction/grant rows with nothing else pointing at
    // them, the role's own config rather than a record of anything else, same as a Policy's own
    // statements are expected to go away with it.
    await this.dataSource.transaction(async (manager) => {
      await manager.query(`DELETE FROM role_policies WHERE roleId = ?`, [id]);
      await manager.query(`DELETE FROM role_permissions WHERE roleId = ?`, [id]);
      // The role's OWN inline policies (and, through the FK cascade, their statements) belong to it alone:
      // left behind they would be orphaned rows pointing at a deleted role.
      await manager.query(`DELETE FROM role_inline_policies WHERE roleId = ?`, [id]);
      await manager.getRepository(Role).softRemove(role);
      // A deleted platform role KEEPS its scope row on purpose: the role is soft-deleted (its id is never reused), and the audit trail still has to tell the rows about it — created, edited, deleted —
      // for the PLATFORM trail only (audit-scope.ts reads the registry), which it could not once the row was gone.
    });

    await this.audit.record({
      moduleName: AUDIT_MODULE.ROLES,
      entityId: id,
      action: AUDIT_ACTION.DELETE,
      oldValue: role,
      performedBy: actorId,
    });

    return {
      message:
        'Role deleted successfully',
    };
  }
}