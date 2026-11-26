import { ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Role } from '../role/entities/role.entity';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { isAdministratorRoleName, isBusinessAdministratorRoleName, isSystemProtectedRoleName } from '../../common/security/administrator-roles';
import { Actor, isSystemScopeActor, isSystemOnlyActor, isSuperAdminActor, withinActiveContext } from '../../common/security/actor';
import { RBAC_SCOPE } from '../../common/constants/rbac-scope.constants';
import { ACTOR_KIND } from '../../common/constants/auth.constants';
import { AssignmentBoundaryService } from './assignment-boundary.service';
import { IamService } from './iam.service';
import { RbacScopeService } from './rbac-scope.service';

/**
 * WHO MAY TOUCH WHICH POLICY — the actor-aware rules in front of the Policy routes, which the SYSTEM_ADMIN, the BUSINESS_ADMIN (and any role either
 * lets manage policies) and the SUPER_ADMIN can call — with ONE set of permission codes (there is no platform twin: the code says whether the caller
 * may use the routes, never which scope it reaches). IamService still owns every write and every absolute rule (system policies are immutable, a policy
 * lists the codes of its own scope only, the BUSINESS_ADMIN role's policy can be neither changed nor detached); what lives here is what depends
 * on WHO is asking:
 *
 *   - the ACTOR'S SCOPE: a System administrator (SYSTEM_ADMIN, any other platform role) reaches System policies and roles only, a Business administrator
 *     (and every business role) Business ones only — the other scope's is a 404 (assertPolicyVisibleTo, loadRoleFor). The SUPER_ADMIN, authorised by its
 *     fixed, protected role and never by a managed policy, reaches both; its OWN role and system policy are its identity and are found by nobody;
 *   - the POLICY SCOPE: a delegated administrator can author a policy, change or delete one, and attach or detach one only within the
 *     permissions it holds itself (AssignmentBoundaryService.assertCodesWithinScope) — so no policy route is a way to hand out, or to reach for, more
 *     than the caller already has, and a policy that grants more than the caller holds is simply out of reach;
 *   - the PROTECTED ROLES: the SUPER_ADMIN role does not exist for anyone but a super administrator (404, like every role route), and no policy of
 *     a delegated administrator is ever attached to, or detached from, an administrator role or the predefined BUSINESS_ADMIN role, whose
 *     permissions are theirs alone;
 *   - a policy that is attached to such a protected role is out of reach for a delegated administrator, however narrow its own codes are: editing it
 *     would change a protected role's permissions.
 *
 * A super administrator passes every check here (the absolute rules above still apply to it inside IamService); every method runs BEFORE anything is
 * written, so a refusal changes nothing. Reads are not bounded here — which policies and roles a viewer SEES is the query layer's job.
 */
@Injectable()
export class PolicyAccessService {
  constructor(
    private readonly iam: IamService,
    private readonly boundary: AssignmentBoundaryService,
    @InjectRepository(Role) private readonly roles: Repository<Role>,
    // The RBAC scope registry (global module, docs/PLATFORM_RBAC.md). Optional so a unit test can build the service without it — absent, only SUPER_ADMIN is a platform role (by its name).
    @Optional() private readonly rbacScope?: RbacScopeService,
  ) {}

  /** The role, or 404 — also for a role of the OTHER scope that `actor` is not entitled to know exists: a platform role for a business actor (SUPER_ADMIN for anyone but a super
   *  administrator), a business role for a platform-only administrator. The super administrator — the one cross-scope identity — finds a role of either scope (the system too). */
  async loadRoleFor(actor: Actor, roleId: number): Promise<Role> {
    const role = await this.roles.findOne({ where: { id: roleId } });
    // SUPER_ADMIN is the owner's fixed identity, not a role whose policies are managed: for a signed-in user — a super administrator included — it is not found (nothing attaches to it or detaches from it).
    if (!role || (isAdministratorRoleName(role.roleName) && actor.kind !== ACTOR_KIND.SYSTEM)) throw new NotFoundException(ERROR_MESSAGES.ROLE_NOT_FOUND);
    if (this.rbacScope && actor.kind === ACTOR_KIND.USER) {
      const platformRole = await this.rbacScope.isSystemScopeRole(role);
      if (isSystemOnlyActor(actor) ? !platformRole : !isSystemScopeActor(actor) && platformRole) throw new NotFoundException(ERROR_MESSAGES.ROLE_NOT_FOUND);
      // the super administrator reaches the roles of its ACTIVE CONTEXT only
      if (!withinActiveContext(actor, platformRole ? RBAC_SCOPE.SYSTEM : RBAC_SCOPE.BUSINESS)) throw new NotFoundException(ERROR_MESSAGES.ROLE_NOT_FOUND);
    }
    return role;
  }

  /** 404 for a policy of the OTHER scope: a platform policy is not found by a business actor and a business policy not by a platform-only administrator (the system and the super
   *  administrator see both). */
  async assertPolicyVisibleTo(actor: Actor, policyId: number): Promise<void> {
    // The owner's system policy ("SUPER_ADMIN Policy") belongs to the SUPER_ADMIN's fixed identity: for a signed-in user — a super administrator included — it is not a policy IAM manages, so it is not found.
    if (actor.kind === ACTOR_KIND.USER && (await this.iam.isOwnerPolicyId(policyId))) throw new NotFoundException(ERROR_MESSAGES.POLICY_NOT_FOUND);
    if (!this.rbacScope || actor.kind !== ACTOR_KIND.USER) return;
    const platformPolicy = await this.rbacScope.isSystemScopePolicyId(policyId);
    if (isSystemOnlyActor(actor) ? !platformPolicy : !isSystemScopeActor(actor) && platformPolicy) throw new NotFoundException(ERROR_MESSAGES.POLICY_NOT_FOUND);
    // the super administrator reaches the policies of its ACTIVE CONTEXT only
    if (!withinActiveContext(actor, platformPolicy ? RBAC_SCOPE.SYSTEM : RBAC_SCOPE.BUSINESS)) throw new NotFoundException(ERROR_MESSAGES.POLICY_NOT_FOUND);
  }

  /** The predefined, system-managed roles: SUPER_ADMIN, SYSTEM_ADMIN and BUSINESS_ADMIN. */
  private isProtectedRole(role: Pick<Role, 'roleName'>): boolean {
    return isSystemProtectedRoleName(role.roleName) || isBusinessAdministratorRoleName(role.roleName);
  }

  /** Create (or the new statements of an update): every code the statements list must be one the actor holds. */
  async assertMayAuthor(actor: Actor, statements: ReadonlyArray<{ actionCodes: readonly string[] }>, what: string): Promise<void> {
    await this.boundary.assertCodesWithinScope(
      actor,
      statements.flatMap((statement) => statement.actionCodes),
      what,
    );
  }

  /**
   * Change or delete an existing policy: the codes it holds NOW must be within the actor's scope, it must not be attached to a protected role, and —
   * for an update — neither may the codes it is about to hold.
   */
  async assertMayChangePolicy(actor: Actor, policyId: number, what: string, newStatements?: ReadonlyArray<{ actionCodes: readonly string[] }>): Promise<void> {
    await this.assertPolicyVisibleTo(actor, policyId);
    if (isSuperAdminActor(actor)) return;
    const attachedRoles = await this.iam.getRolesForPolicy(policyId);
    if (attachedRoles.some((role) => this.isProtectedRole(role))) {
      throw new ForbiddenException(`Cannot ${what}: it is attached to a system-managed role, whose permissions are kept by the system and cannot be changed here.`);
    }
    await this.boundary.assertCodesWithinScope(actor, await this.iam.getPolicyActionCodes(policyId), what);
    if (newStatements) await this.assertMayAuthor(actor, newStatements, what);
  }

  /** Attach or detach `policyId` on `roleId`: the role must be visible and unprotected, and the policy within the actor's scope. Returns the role. */
  async assertMayChangeRolePolicies(actor: Actor, roleId: number, policyId: number, what: string): Promise<Role> {
    const role = await this.loadRoleFor(actor, roleId);
    await this.assertPolicyVisibleTo(actor, policyId);
    if (!isSuperAdminActor(actor) && this.isProtectedRole(role)) {
      throw new ForbiddenException(`Cannot ${what}: ${role.roleName} is a system-managed role, whose permissions are kept by the system and cannot be changed here.`);
    }
    await this.boundary.assertCodesWithinScope(actor, await this.iam.getPolicyActionCodes(policyId), what);
    return role;
  }
}
