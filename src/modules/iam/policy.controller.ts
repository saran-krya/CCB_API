import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Permission } from '../../common/decorators/permission.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { actorFrom, isSuperAdminActor } from '../../common/security/actor';
import { isAdministratorRoleName } from '../../common/security/administrator-roles';
import { IamService } from './iam.service';
import { PolicyAccessService } from './policy-access.service';
import { CreatePolicyDto, UpdatePolicyDto, AttachPolicyDto } from './dto/policy.dto';
import { RolePoliciesQueryDto } from './dto/role-policies-query.dto';
import { PolicyListQueryDto } from './dto/policy-list-query.dto';
import { PolicyAttachedRolesQueryDto } from './dto/policy-attached-roles-query.dto';
import { PolicyPermissionActionsQueryDto, PolicyPermissionsQueryDto } from './dto/policy-permissions-query.dto';
import { PolicyQueryService } from './policy-query.service';
import { PolicyPermissionsService } from './policy-permissions.service';

// Spelled out (not destructured) so each code is referenced as `ACTION_CODES.<CODE>` in runtime code (permission-codes-retirement.spec).
const VIEW_POLICY = ACTION_CODES.VIEW_POLICY;
const CREATE_POLICY = ACTION_CODES.CREATE_POLICY;
const EDIT_POLICY = ACTION_CODES.EDIT_POLICY;
const DELETE_POLICY = ACTION_CODES.DELETE_POLICY;
const VIEW_ROLE = ACTION_CODES.VIEW_ROLE;
const EDIT_ROLE = ACTION_CODES.EDIT_ROLE;

/**
 * Policy administration for BOTH administration areas behind one set of routes (docs/PLATFORM_RBAC.md) — what the Business roles can do, and what the System roles can do. A Policy IS "what a role can
 * do", so these routes are as escalation-sensitive as granting permissions directly; they are guarded in four layers:
 *   1. `@Permission(...)` — ONE set of codes for both areas: the common POLICY / ROLE permissions (administration-permissions.ts). There is no platform twin: the predefined BUSINESS_ADMIN and
 *      SYSTEM_ADMIN hold them through their system policies, SUPER_ADMIN through its own fixed, protected one, and any role they let manage policies holds them through a policy of its own scope.
 *      The code says WHETHER the caller may use these routes — never WHICH scope they reach.
 *   2. The ACTOR'S SCOPE — a System administrator (SYSTEM_ADMIN, any other platform role) lists, reads, creates, edits, deletes, attaches and detaches System policies and roles only; a Business
 *      administrator (and every business role) Business ones only. A policy or a role of the other scope is not in a list and is a 404 (PolicyAccessService.assertPolicyVisibleTo / loadRoleFor,
 *      PolicyQueryService, IamService.findAllPolicies). SUPER_ADMIN — the one cross-scope identity, authorised by its fixed, protected role and never by a managed policy — reaches both: a list or
 *      a create works in the scope the request names (`?scope=`, System when it names none), and one policy or role is simply the one it is, whichever scope it belongs to. Its own role and
 *      system policy are its identity, not entities of IAM: no signed-in user is listed or can open them.
 *   3. PolicyAccessService — the POLICY SCOPE: a delegated administrator authors, changes, deletes, attaches and detaches a policy only within the permissions it holds itself, and never touches a
 *      protected role (SUPER_ADMIN, SYSTEM_ADMIN, BUSINESS_ADMIN) or a policy attached to one.
 *   4. IamService — the absolute rules, whoever asks: a system-managed policy is immutable; a System policy lists System and common permissions only and a Business policy Business and common
 *      ones only (validateStatements); a policy attaches only to a role of its own scope (attachPolicyToRole); the BUSINESS_ADMIN role's system policy can be neither changed nor detached.
 * Reading the system permission CATALOGUE (resources, actions) is System Administration's (resource.controller.ts), apart from the one read the policy editors need (`iam/resources/with-actions`,
 * which gives each editor the resources of its own scope).
 */
@ApiBearerAuth()
@ApiTags('IAM Policies')
@RouteScope(ROUTE_SCOPE.SHARED)
@Controller({ path: 'iam/policies', version: '1' })
export class PolicyController {
  constructor(
    private readonly iam: IamService,
    private readonly policyQuery: PolicyQueryService,
    private readonly access: PolicyAccessService,
    private readonly policyPermissions: PolicyPermissionsService,
  ) {}

  @Get()
  @Permission(VIEW_POLICY)
  findAll(@CurrentUser() user: AuthenticatedUser) {
    return this.iam.findAllPolicies(actorFrom(user));
  }

  // The searchable / filterable / sortable / paged list behind the Policies page and the policy combobox.
  // A literal segment, registered before ':id' like role-counts below.
  @Get('list')
  @Permission(VIEW_POLICY, EDIT_ROLE)
  list(@Query() query: PolicyListQueryDto, @CurrentUser() user: AuthenticatedUser) {
    return this.policyQuery.list(query, actorFrom(user));
  }

  // Registered before ':id' — a literal segment must come first or Nest would try to match
  // "role-counts" against :id (ParseIntPipe would then 400 it instead of routing here).
  @Get('role-counts')
  @Permission(VIEW_POLICY)
  getPolicyCountsByRole(@CurrentUser() user: AuthenticatedUser) {
    return this.iam.getPolicyCountsByRole(actorFrom(user));
  }

  // Same ordering requirement as role-counts above — mirror direction (per-POLICY count of
  // attached roles), used by the Policies list's "Attached roles" column.
  @Get('attached-role-counts')
  @Permission(VIEW_POLICY)
  getRoleCountsByPolicy(@CurrentUser() user: AuthenticatedUser) {
    return this.iam.getRoleCountsByPolicy(actorFrom(user));
  }

  @Get(':id')
  @Permission(VIEW_POLICY, EDIT_ROLE)
  async findOne(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthenticatedUser) {
    await this.access.assertPolicyVisibleTo(actorFrom(user), id);
    return this.iam.findOnePolicy(id);
  }

  // The Permissions tab of a policy: the resources it covers, and the actions it grants on one of them — each searched / sorted / paged
  // by the server. Both show what `GET :id` already returns to the same VIEW_POLICY holders, nothing more.
  @Get(':id/permissions/list')
  @Permission(VIEW_POLICY)
  async findPermissionsPage(@Param('id', ParseIntPipe) id: number, @Query() query: PolicyPermissionsQueryDto, @CurrentUser() user: AuthenticatedUser) {
    await this.access.assertPolicyVisibleTo(actorFrom(user), id);
    return this.policyPermissions.listResources(id, query);
  }

  @Get(':id/permissions/:resourceId/actions/list')
  @Permission(VIEW_POLICY)
  async findPermissionActionsPage(
    @Param('id', ParseIntPipe) id: number,
    @Param('resourceId', ParseIntPipe) resourceId: number,
    @Query() query: PolicyPermissionActionsQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    await this.access.assertPolicyVisibleTo(actorFrom(user), id);
    return this.policyPermissions.listActions(id, resourceId, query);
  }

  // "roles/list" sits before ':id/roles' so the two never read as one another.
  @Get(':id/roles/list')
  @Permission(VIEW_POLICY)
  async findAttachedRolesPage(@Param('id', ParseIntPipe) id: number, @Query() query: PolicyAttachedRolesQueryDto, @CurrentUser() user: AuthenticatedUser) {
    const actor = actorFrom(user);
    await this.access.assertPolicyVisibleTo(actor, id);
    return this.policyQuery.attachedRoles(id, query, actor);
  }

  // The roles the policy is NOT attached to (the Attach page) — a literal segment, like "roles/list" above.
  @Get(':id/roles/available/list')
  @Permission(VIEW_POLICY, EDIT_ROLE)
  async findAvailableRolesPage(@Param('id', ParseIntPipe) id: number, @Query() query: PolicyAttachedRolesQueryDto, @CurrentUser() user: AuthenticatedUser) {
    const actor = actorFrom(user);
    await this.access.assertPolicyVisibleTo(actor, id);
    return this.policyQuery.availableRoles(id, query, actor);
  }

  @Get(':id/roles')
  @Permission(VIEW_POLICY)
  async findAttachedRoles(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthenticatedUser) {
    const actor = actorFrom(user);
    await this.access.assertPolicyVisibleTo(actor, id);
    const roles = await this.iam.getRolesForPolicy(id);
    // the SUPER_ADMIN role is not listed to anyone but a super administrator, like every other role list
    return isSuperAdminActor(actor) ? roles : roles.filter((role) => !isAdministratorRoleName(role.roleName));
  }

  @Post()
  @Permission(CREATE_POLICY)
  async create(@Body() dto: CreatePolicyDto, @CurrentUser() user: AuthenticatedUser) {
    const actor = actorFrom(user);
    await this.access.assertMayAuthor(actor, dto.statements, 'create this policy');
    // The policy is born in the WORKING scope of the signed-in user (workingScope): a System administrator creates a System policy, a Business administrator a Business policy, and the super
    // administrator the scope its request names — a `?scope=business` create makes a Business policy.
    return this.iam.createPolicy(dto, user.sub, actor);
  }

  @Patch(':id')
  @Permission(EDIT_POLICY)
  async update(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdatePolicyDto, @CurrentUser() user: AuthenticatedUser) {
    await this.access.assertMayChangePolicy(actorFrom(user), id, 'change this policy', dto.statements);
    return this.iam.updatePolicy(id, dto, user.sub);
  }

  @Delete(':id')
  @Permission(DELETE_POLICY)
  async remove(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthenticatedUser) {
    await this.access.assertMayChangePolicy(actorFrom(user), id, 'delete this policy');
    return this.iam.removePolicy(id, user.sub);
  }
}

/**
 * Role <-> Policy attachment, kept as its own controller (not added to role.controller.ts) so
 * RoleModule never needs to import IamModule — IamService depends on Role (to validate a roleId
 * exists) but RoleModule/RoleController have zero dependency back onto Iam, avoiding any circular
 * import between the two. Attaching a Policy to a Role is equivalent in sensitivity to granting
 * permissions directly, so it passes the same layers as PolicyController (see above): the
 * common ROLE permissions here (one set for both administration areas), the actor's scope and the policy scope and the protected roles in
 * PolicyAccessService, and the absolute rules in IamService (a policy attaches only to a role of its own scope).
 */
@ApiBearerAuth()
@ApiTags('IAM Role Policies')
@RouteScope(ROUTE_SCOPE.SHARED)
@Controller({ path: 'roles/:roleId/policies', version: '1' })
export class RolePolicyController {
  constructor(
    private readonly iam: IamService,
    private readonly access: PolicyAccessService,
  ) {}

  // A literal segment, declared before anything keyed by :policyId.
  @Get('list')
  @Permission(VIEW_ROLE)
  async findAttachedPage(@Param('roleId', ParseIntPipe) roleId: number, @Query() query: RolePoliciesQueryDto, @CurrentUser() user: AuthenticatedUser) {
    await this.access.loadRoleFor(actorFrom(user), roleId);
    // the viewer decides whether the role's inline policies (business-administrator-only everywhere else) are part of the list
    return this.iam.getPoliciesForRolePage(roleId, query, user);
  }

  @Get()
  @Permission(VIEW_ROLE)
  async findAttached(@Param('roleId', ParseIntPipe) roleId: number, @CurrentUser() user: AuthenticatedUser) {
    await this.access.loadRoleFor(actorFrom(user), roleId);
    return this.iam.getPoliciesForRole(roleId);
  }

  @Post()
  @Permission(EDIT_ROLE)
  async attach(@Param('roleId', ParseIntPipe) roleId: number, @Body() dto: AttachPolicyDto, @CurrentUser() user: AuthenticatedUser) {
    await this.access.assertMayChangeRolePolicies(actorFrom(user), roleId, dto.policyId, 'attach this policy');
    return this.iam.attachPolicyToRole(roleId, dto.policyId, user.sub);
  }

  @Delete(':policyId')
  @Permission(EDIT_ROLE)
  async detach(
    @Param('roleId', ParseIntPipe) roleId: number,
    @Param('policyId', ParseIntPipe) policyId: number,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    await this.access.assertMayChangeRolePolicies(actorFrom(user), roleId, policyId, 'detach this policy');
    return this.iam.detachPolicyFromRole(roleId, policyId, user.sub);
  }
}
