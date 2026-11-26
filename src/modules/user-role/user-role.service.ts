import { ForbiddenException, Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, Repository } from 'typeorm';
import { ROLES } from '@app/common/constants/global';
import { Actor, actorUserId, BUSINESS_ADMIN_ASSIGN_MESSAGE, BUSINESS_ADMIN_MODIFY_MESSAGE, initialSuperAdminProtectedMessage, isBusinessAdminActor, isSystemScopeActor, isSystemOnlyActor, PLATFORM_ADMIN_SCOPE_MESSAGE, SUPER_ADMIN_ASSIGN_MESSAGE, SUPER_ADMIN_FIXED_MESSAGE, SUPER_ADMIN_MODIFY_MESSAGE, isSuperAdminActor, withinActiveContext } from '../../common/security/actor';
import { ADMINISTRATOR_ROLES, exactRoleName, isAdministratorRoleName, isBusinessAdministratorRoleName, isSystemProtectedRoleName } from '../../common/security/administrator-roles';
import { AssignmentBoundaryService } from '../iam/assignment-boundary.service';
import { RbacScopeService } from '../iam/rbac-scope.service';
import { RBAC_SCOPE, RBAC_SCOPE_MESSAGE } from '../../common/constants/rbac-scope.constants';
import { UserRole } from './entities/user-role.entity';
import { Role } from '../role/entities/role.entity';
import { AuditService } from '../../audit/audit.service';
import { MYSQL_ERROR_CODE, LOCK_MODE } from '../../common/constants/database.constants';
import { SORT_ORDER } from '../../common/constants/sort.constants';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { AUDIT_MODULE } from '../../audit/audit.constants';
import { ACTOR_KIND } from '../../common/constants/auth.constants';

// Same MySQL duplicate-key idiom MeterService/IngestionService use for their own unique-index races.
const isDuplicateKeyError = (err: unknown): boolean =>
  /duplicate entry/i.test(err instanceof Error ? err.message : '') || (err as { code?: string })?.code === MYSQL_ERROR_CODE.DUP_ENTRY;

/**
 * The SINGLE source of truth for "which roles does this user hold" — `users.role_id` no longer
 * exists (removed per the user_roles migration; see UserRole entity's own doc comment). Every
 * consumer that used to read `user.role`/`user.roleId` directly goes through this service instead,
 * including the non-RBAC business lookups (Field Inspection eligibility, Reporting Manager/Field
 * Inspector pickers, the Users dashboard) that were migrated alongside the RBAC path.
 *
 * A user holds one or more roles, ordered by `id ASC` (assignment order). The first is the PRIMARY
 * role — what `getPrimaryRoleId`/`getPrimaryRole` return, kept only for the signed JWT payload and
 * the legacy singular `role` fields. Anything that DECIDES access must use the whole set instead
 * (`getRoleIds`/`getRolesForUser`): effective permissions are the union over every role, and the set
 * must be re-read from here on every request, never trusted from a token (see JwtStrategy.validate).
 *
 * Writes are `addRolesToUser` (additive, idempotent) and `removeRoleFromUser` (one role at a time,
 * with the lock-out and privilege rules enforced under row locks). There is deliberately no blind "replace
 * all of a user's roles" — a replace would silently drop roles that were granted elsewhere. The one
 * declarative form, `setRolesForUser`, is opt-in (a request must name the complete set) and is computed as a
 * DIFFERENCE and applied through those two writes, so it can never do what they would refuse.
 *
 * Both writes take the `Actor` performing them and enforce the PRIVILEGE rules here, in the one place
 * every role change goes through: only a super administrator (a SUPER_ADMIN, see
 * common/security/administrator-roles.ts — or the system) may grant the SUPER_ADMIN
 * role, and only one may change the roles of a user who holds it. The CREATE_USER / EDIT_USER
 * permissions (adding or removing roles is gated by EDIT_USER; "ASSIGN_ROLE" is only the name of the audit
 * row) deliberately carry no such authority: a delegated administrator ("ADMIN") can assign every
 * ordinary role it is allowed to, but can never mint, demote or take over a super administrator. The last
 * active holder of an administrator role can never be removed, deactivated or deleted, so the installation
 * always keeps someone who can administer it — and neither can the INITIAL administrator (the oldest active
 * holder), however many others there are. Every grant is also held to the ASSIGNMENT BOUNDARY: an actor may
 * hand out only roles whose permissions it holds itself (iam/assignment-boundary.service.ts) — and so is
 * taking over an account by resetting its password (assertActorMayTakeOverAccount).
 */
@Injectable()
export class UserRoleService {
  constructor(
    @InjectRepository(UserRole)
    private readonly userRoles: Repository<UserRole>,

    private readonly audit: AuditService,

    private readonly boundary: AssignmentBoundaryService,

    // The RBAC scope registry (global module, docs/PLATFORM_RBAC.md). Optional so a unit test can build the service without it — absent, SUPER_ADMIN is the only platform role (by its name),
    // which is exactly how the rules below behaved before the scopes.
    @Optional() private readonly rbacScope?: RbacScopeService,
  ) {}

  /** Whether `role` is a platform role: SUPER_ADMIN and SYSTEM_ADMIN by their exact names, any other by the scope registry (read on `manager` when inside a transaction). */
  private async isSystemScopeRoleRef(role: Pick<Role, 'id' | 'roleName'>, manager?: EntityManager): Promise<boolean> {
    return isSystemProtectedRoleName(role.roleName) || (this.rbacScope ? await this.rbacScope.isSystemScopeRoleId(role.id, manager) : false);
  }

  /** The id and name of the live roles `userId` currently holds (inside `manager`'s transaction when given). */
  private async heldRoleRefs(userId: number, manager?: EntityManager): Promise<Array<{ id: number; roleName: string }>> {
    const repo = (manager ?? this.userRoles.manager).getRepository(UserRole);
    const rows = await repo.find({ where: { userId }, relations: { role: true } });
    return rows.filter((row) => !!row.role).map((row) => ({ id: row.role.id, roleName: row.role.roleName }));
  }

  async getPrimaryRoleId(userId: number): Promise<number | null> {
    const row = await this.userRoles.findOne({ where: { userId }, order: { id: SORT_ORDER.ASC } });
    return row?.roleId ?? null;
  }

  /** Resolves BOTH `roleId` and `roleName` of the PRIMARY role in one query (joins Role) — this is
   *  what AuthService's JWT-issuing login()/refresh() call, since the signed payload needs both (and
   *  carries the primary role only). Returns null if the user has no role row at all (should not
   *  happen for any active staff account, but handled explicitly rather than assumed — see the call
   *  sites' own null-check). */
  async getPrimaryRole(userId: number): Promise<{ roleId: number; roleName: string } | null> {
    const row = await this.userRoles.findOne({ where: { userId }, order: { id: SORT_ORDER.ASC }, relations: { role: true } });
    if (!row) return null;
    return { roleId: row.roleId, roleName: row.role.roleName };
  }

  /** Every role id this user holds, in assignment order — the set authorization decisions use. */
  async getRoleIds(userId: number): Promise<number[]> {
    const rows = await this.userRoles.find({ where: { userId }, order: { id: SORT_ORDER.ASC } });
    return rows.map((r) => r.roleId);
  }

  /** Full Role entities for a user, ordered the same deterministic way as getPrimaryRole/getRoleIds
   *  (so the first is the primary). Replaces the old `user.role` eager relation for call sites that
   *  need the whole Role object (e.g. a detail-screen response), not just the id/name pair
   *  getPrimaryRole returns. */
  async getRolesForUser(userId: number): Promise<Role[]> {
    const rows = await this.userRoles.find({ where: { userId }, order: { id: SORT_ORDER.ASC }, relations: { role: true } });
    // A role soft-deleted after it was assigned joins to null. It grants nothing, and this feeds the
    // principal JwtStrategy builds on every request — skipping it keeps one stale row from turning
    // every request by that user into a TypeError.
    return rows.map((r) => r.role).filter((role): role is Role => !!role);
  }

  /** The id and name of every live role this user holds, in assignment order, as ONE lean query (no
   *  eager relations) — what JwtStrategy resolves on every authenticated request. Same semantics as
   *  getRolesForUser, minus the Role columns and joins a per-request permission check never reads. */
  async getRoleRefsForUser(userId: number): Promise<Array<{ id: number; roleName: string }>> {
    const rows = await this.userRoles
      .createQueryBuilder('ur')
      .innerJoin(Role, 'role', 'role.id = ur.roleId AND role.deletedAt IS NULL')
      .where('ur.userId = :userId', { userId })
      .select('role.id', 'id')
      .addSelect('role.roleName', 'roleName')
      .orderBy('ur.id', SORT_ORDER.ASC)
      .getRawMany<{ id: number | string; roleName: string }>();
    return rows.map((row) => ({ id: Number(row.id), roleName: row.roleName }));
  }

  /** The batched equivalent of getRolesForUser — for the Users list, which needs every row's roles
   *  across a whole page in one query instead of one per row (N+1). Keyed by user id; each list is in
   *  assignment order (first = primary), a user with no assignment is simply absent. Deliberately a
   *  plain join rather than `relations: { role: true }`: that would also pull each role's eager
   *  `userCategory`, which the list never showed. */
  async getRolesForUsers(userIds: number[]): Promise<Map<number, Role[]>> {
    const rolesByUser = new Map<number, Role[]>();
    if (userIds.length === 0) return rolesByUser;

    const rows = await this.userRoles
      .createQueryBuilder('ur')
      .innerJoinAndSelect('ur.role', 'role')
      .where('ur.userId IN (:...userIds)', { userIds })
      .orderBy('ur.id', SORT_ORDER.ASC)
      .getMany();

    for (const row of rows) {
      const roles = rolesByUser.get(row.userId);
      if (roles) roles.push(row.role);
      else rolesByUser.set(row.userId, [row.role]);
    }
    return rolesByUser;
  }

  /** Single-user capability check — does ANY role this user holds have `capability` set? Written
   *  against `getRoleIds`, so a secondary role counts exactly like the primary one. */
  async hasRoleCapability(userId: number, capability: 'canBeReportingManager' | 'canBeFieldInspector'): Promise<boolean> {
    const roleIds = await this.getRoleIds(userId);
    if (roleIds.length === 0) return false;
    const count = await this.userRoles.manager
      .createQueryBuilder(Role, 'role')
      .where('role.id IN (:...roleIds)', { roleIds })
      .andWhere(`role.${capability} = :flag`, { flag: true })
      .getCount();
    return count > 0;
  }

  /** The batched equivalent of hasRoleCapability — for list endpoints (Reporting Manager picker,
   *  Field Inspector picker, Users dashboard) that need "every active user whose role has this
   *  capability", in one join query instead of one hasRoleCapability call per user (N+1). Returns
   *  one row per (user, role) pair, so a user holding several qualifying roles appears once per role,
   *  in assignment order (`user_roles.id ASC`) — callers that want one entry per user keep the first. */
  async getUsersByRoleCapability(
    capability: 'canBeReportingManager' | 'canBeFieldInspector',
  ): Promise<Array<{ userId: number; roleId: number; roleName: string }>> {
    const rows = await this.userRoles
      .createQueryBuilder('ur')
      .innerJoin(Role, 'role', 'role.id = ur.roleId')
      .where(`role.${capability} = :flag`, { flag: true })
      .select('ur.userId', 'userId')
      .addSelect('ur.roleId', 'roleId')
      .addSelect('role.roleName', 'roleName')
      .orderBy('ur.id', SORT_ORDER.ASC)
      .getRawMany();
    return rows.map((r) => ({ userId: Number(r.userId), roleId: Number(r.roleId), roleName: r.roleName }));
  }

  /** Every user that still exists (not soft-deleted) and currently holds a specific roleId — the reverse
   *  of getRoleIds (which resolves a user's roles; this resolves a role's users). A soft-deleted user's
   *  leftover assignment row is not an assigned user, so it neither inflates counts nor blocks deleting
   *  the role. `activeOnly` additionally drops deactivated accounts — what
   *  WorkflowSlaSchedulerService needs to find who to notify when a workflow level's approver role
   *  breaches its SLA; role counts and the role-delete guard keep deactivated users, since reactivating
   *  one must not leave them holding a deleted role. */
  async getUsersByRoleId(roleId: number, activeOnly = false): Promise<Array<{ userId: number }>> {
    const qb = this.userRoles
      .createQueryBuilder('ur')
      .innerJoin('ur.user', 'user', 'user.deletedAt IS NULL')
      .where('ur.roleId = :roleId', { roleId })
      .select('ur.userId', 'userId');
    if (activeOnly) qb.andWhere('user.active = :active', { active: true });
    const rows = await qb.getRawMany<{ userId: number | string }>();
    return rows.map((r) => ({ userId: Number(r.userId) }));
  }

  /** The batched equivalent of `getUsersByRoleId().length` — for the Roles list screen, which needs
   *  an "assigned users" count per role across a whole page of roles in one query, not one count
   *  query per row (N+1). A role with zero assigned users is simply absent from the result map —
   *  callers default to 0 via `?? 0`, never treat a missing entry as an error. Counts only users who
   *  still exist (a soft-deleted user's leftover assignment row is not an assigned user). */
  async getUserCountsByRoleIds(roleIds: number[]): Promise<Map<number, number>> {
    if (roleIds.length === 0) return new Map();
    const rows = await this.userRoles
      .createQueryBuilder('ur')
      .innerJoin('ur.user', 'user', 'user.deletedAt IS NULL')
      .where('ur.roleId IN (:...roleIds)', { roleIds })
      .select('ur.roleId', 'roleId')
      .addSelect('COUNT(*)', 'count')
      .groupBy('ur.roleId')
      .getRawMany();
    return new Map(rows.map((r) => [Number(r.roleId), Number(r.count)]));
  }

  /** The names of the live roles this user currently holds (inside `manager`'s transaction when given). */
  async getRoleNamesForUser(userId: number, manager?: EntityManager): Promise<string[]> {
    const repo = (manager ?? this.userRoles.manager).getRepository(UserRole);
    const rows = await repo.find({ where: { userId }, relations: { role: true } });
    return rows.map((row) => row.role?.roleName).filter((name): name is string => !!name);
  }

  /** True when the user holds the administrator role (SUPER_ADMIN). What the workflow engine asks: an
   *  administrator role administers the system and never acts at an approval level. */
  async holdsAdministratorRole(userId: number, manager?: EntityManager): Promise<boolean> {
    return (await this.getRoleNamesForUser(userId, manager)).some(isAdministratorRoleName);
  }

  /** A SUPER_ADMIN account may only be modified (profile, deactivation, deletion, role change,
   *  credentials, sessions) by a super administrator — EDIT_USER, DELETE_USER and RESET_USER_PASSWORD are
   *  delegable permissions and must never be a path to taking over, locking out or removing the
   *  accounts that sit above them. Beyond that the SCOPES decide who may touch which account (docs/PLATFORM_RBAC.md):
   *    - a PLATFORM-ONLY administrator (SYSTEM_ADMIN, any other platform role) modifies PLATFORM accounts only — those that hold a platform role: a business user's account — the customer
   *      organisation's own employee — is the business administrator's, so for any write on it (profile, deactivation, deletion, role change, credentials, sessions, an invitation) it is refused;
   *    - a business administrator and a delegated business role modify business accounts only — never a platform account;
   *    - the super administrator — the one cross-scope identity — reaches an account of either scope, EXCEPT the account of a BUSINESS_ADMIN: once it exists that account belongs to the business, which
   *      administers it. The super administrator creates it and handles its invitation (`options.invitation`: resend, cancel, reissue) and nothing more; for any other write on it it is refused;
   *    - the boot-time system is unbounded.
   *  Throws 403 otherwise. */
  async assertActorMayModifyUser(actor: Actor, targetUserId: number, manager?: EntityManager, options: { invitation?: boolean } = {}): Promise<void> {
    const held = await this.heldRoleRefs(targetUserId, manager);
    // The protected SUPER_ADMIN account is modified by a super administrator only — a platform role that merely holds the platform-admin permissions cannot take it over.
    if (!isSuperAdminActor(actor) && held.some((role) => isAdministratorRoleName(role.roleName))) throw new ForbiddenException(SUPER_ADMIN_MODIFY_MESSAGE);
    if (actor.kind !== ACTOR_KIND.USER) return;
    const holdsBusinessAdminRole = held.some((role) => isBusinessAdministratorRoleName(role.roleName));
    if (isSuperAdminActor(actor)) {
      // A BUSINESS_ADMIN's account is the business's own: the super administrator creates it and handles its invitation, it does not manage it as an internal user.
      if (holdsBusinessAdminRole && !options.invitation) throw new ForbiddenException(RBAC_SCOPE_MESSAGE.BUSINESS_ADMIN_ACCOUNT_OWNED_BY_BUSINESS);
      // The handover invitation of a BUSINESS_ADMIN (resend, cancel, reissue) is the one thing the super administrator does on that account, and it lists it in System Administration (the
      // invitations list shows the handover invitations there): it is not held to the business context.
      if (holdsBusinessAdminRole) return;
      // ...and it works in ONE area at a time: an account of the other area is out of its ACTIVE CONTEXT.
      const accountIsSystem = (await Promise.all(held.map((role) => this.isSystemScopeRoleRef(role, manager)))).some(Boolean);
      if (!withinActiveContext(actor, accountIsSystem ? RBAC_SCOPE.SYSTEM : RBAC_SCOPE.BUSINESS)) throw new ForbiddenException(RBAC_SCOPE_MESSAGE.OUTSIDE_ACTIVE_CONTEXT);
      return;
    }
    const platformAccount = (await Promise.all(held.map((role) => this.isSystemScopeRoleRef(role, manager)))).some(Boolean);
    // A platform-ONLY administrator modifies PLATFORM accounts only — those that hold a platform role.
    if (isSystemOnlyActor(actor)) {
      if (!platformAccount) throw new ForbiddenException(PLATFORM_ADMIN_SCOPE_MESSAGE);
      return;
    }
    // Any other platform account is the platform administrators' as well: a business administrator or a delegated business role (EDIT_USER, DELETE_USER, RESET_USER_PASSWORD are delegable)
    // can neither modify it nor take it over.
    if (platformAccount) throw new ForbiddenException(RBAC_SCOPE_MESSAGE.BUSINESS_ACTOR_SYSTEM_TARGET);
    // The BUSINESS administrator's account is protected the same way from everyone below it: a delegated "Admin" (EDIT_USER / DELETE_USER / RESET_USER_PASSWORD are delegable) can neither
    // take it over, lock it out nor strip its role. Only another business administrator can (the super administrator hands it out, above, but does not manage it).
    if (!isBusinessAdminActor(actor) && holdsBusinessAdminRole) {
      throw new ForbiddenException(BUSINESS_ADMIN_MODIFY_MESSAGE);
    }
  }

  /**
   * Resetting someone's credentials hands the actor a working login for that account, which is a grant of everything the account can do —
   * so it is held to the same ASSIGNMENT BOUNDARY as handing out a role: a delegated administrator may take over an account only if every
   * permission the account holds is one the administrator holds itself. Without this, RESET_USER_PASSWORD (a delegable permission) would be
   * a way around the boundary on addRolesToUser: reset a more privileged user's password, then sign in as them. A super administrator and
   * the system are unbounded, and nobody is "beyond" their own account. `action` completes "Cannot …" ("reset the password of"). 403 otherwise.
   * Only taking over is bounded: ordinary edits, deactivation, deletion and ending sessions stay governed by their own permissions.
   */
  async assertActorMayTakeOverAccount(actor: Actor, targetUserId: number, action: string, manager?: EntityManager): Promise<void> {
    await this.boundary.assertAccountWithinBoundary(actor, targetUserId, action, manager);
  }

  /** The ids of every ACTIVE, non-deleted holder of the administrator role `roleName`, read with a pessimistic write
   *  lock inside `tx`. A deactivated or soft-deleted holder is not a usable administrator, so it must
   *  not count toward "someone can still grant this back". Held to commit: two admins removing each
   *  other at the same moment queue on this lock, so the second reads the first's result (and is
   *  refused) instead of both passing the check. */
  async lockActiveHolders(tx: EntityManager, roleName: string): Promise<number[]> {
    // EXACT name (administrator-roles.ts, layer 2): the lock must be taken on the holders of the protected role itself, never of a look-alike the database also matches.
    const role = await tx.getRepository(Role).findOne({
      where: { roleName: exactRoleName(roleName) },
      select: { id: true },
      loadEagerRelations: false,
    });
    if (!role) return [];
    const rows = await tx
      .getRepository(UserRole)
      .createQueryBuilder('ur')
      .innerJoin('ur.user', 'user', 'user.active = :active AND user.deletedAt IS NULL', { active: true })
      .where('ur.roleId = :roleId', { roleId: role.id })
      .setLock(LOCK_MODE.PESSIMISTIC_WRITE)
      .getMany();
    return rows.map((row) => row.userId);
  }

  /** Refuses (403) an operation that would leave the installation with no active administrator: if `userId` is the last ACTIVE holder of SUPER_ADMIN,
   *  they cannot be deleted, deactivated, demoted or have their sign-in disabled — an installation must always keep someone who can
   *  administer it. This is also what keeps the initial SUPER_ADMIN from being removed by accident: while it is the only one, nothing in
   *  the application can take the role away. Only the administrator roles the user actually holds are locked (a user who holds none cannot
   *  be the last administrator), in ADMINISTRATOR_ROLES order so two concurrent checks never take the locks in opposite orders. The
   *  message names the stored role. Must run inside the same transaction as the change it guards. */
  async assertNotLastActiveAdministrator(userId: number, tx: EntityManager, action: string): Promise<void> {
    const heldRoleNames = await this.getRoleNamesForUser(userId, tx);
    for (const roleName of ADMINISTRATOR_ROLES) {
      if (!heldRoleNames.includes(roleName)) continue;
      const holders = await this.lockActiveHolders(tx, roleName);
      if (holders.includes(userId) && !holders.some((holder) => holder !== userId)) {
        throw new ForbiddenException(`Cannot ${action} the last active ${roleName} — at least one active user must hold this role.`);
      }
      // The INITIAL administrator is protected even while others exist (see initialAdministratorId).
      if (userId === this.initialAdministratorId(holders)) {
        throw new ForbiddenException(initialSuperAdminProtectedMessage(action));
      }
    }
  }

  /**
   * The installation's INITIAL administrator: the lowest-id ACTIVE, non-deleted holder of SUPER_ADMIN — the account the first-start seed
   * (or the maintenance tool) created first, because user ids only ever grow. It is derived from the data, so it needs no marker column
   * and moves on by itself if that account is ever retired through the server maintenance tool (the next-oldest active administrator
   * becomes the initial one). `null` when nobody holds the role.
   */
  initialAdministratorId(activeHolderIds: readonly number[]): number | null {
    return activeHolderIds.length === 0 ? null : Math.min(...activeHolderIds);
  }

  /**
   * Refuses (403) an action that would delete, deactivate, demote, lock out, or TAKE OVER the credentials of the INITIAL administrator
   * (see initialAdministratorId) — for the paths that are not already guarded inside a locking transaction (disabling someone's sign-in and
   * resetting their password are two). Read-only, no lock. The transactional paths get the same rule from
   * assertNotLastActiveAdministrator / removeRoleFromUser. Resetting the password (AuthService.adminResetPassword) is included (M10): the normal
   * assignment boundary (assertActorMayTakeOverAccount) exempts every SUPER_ADMIN actor, including a PEER administrator with no relationship to
   * the installation's owner account — without this, any one of several co-equal SUPER_ADMINs could silently hand itself a working login to
   * the owner's own account, which is a takeover, not merely "looking after them". It is still NOT a rule against changing the initial
   * administrator's other, non-credential details (profile fields, for example) — only losing control of the owner account is guarded.
   */
  async assertNotInitialAdministrator(userId: number, action: string, manager?: EntityManager): Promise<void> {
    const holders = await this.activeAdministratorIds(manager);
    if (userId === this.initialAdministratorId(holders)) throw new ForbiddenException(initialSuperAdminProtectedMessage(action));
  }

  /** The ids of every ACTIVE, non-deleted SUPER_ADMIN holder, read WITHOUT a lock (callers that need the lock use lockActiveHolders). */
  private async activeAdministratorIds(manager?: EntityManager): Promise<number[]> {
    const db = manager ?? this.userRoles.manager;
    // EXACT name (administrator-roles.ts, layer 2): the database also matches a look-alike, and the first row it returned would decide who "the initial administrator" is.
    const role = await db.getRepository(Role).findOne({ where: { roleName: exactRoleName(ROLES.SUPER_ADMIN) }, select: { id: true }, loadEagerRelations: false });
    if (!role) return [];
    const rows = await db
      .getRepository(UserRole)
      .createQueryBuilder('ur')
      .innerJoin('ur.user', 'user', 'user.active = :active AND user.deletedAt IS NULL', { active: true })
      .where('ur.roleId = :roleId', { roleId: role.id })
      .getMany();
    return rows.map((row) => row.userId);
  }

  /** Grants `roleIds` to `userId` — ADDITIVE and idempotent: ids the user already holds are skipped
   *  (never an error, never an update), nothing is ever removed, and the ids actually granted are
   *  returned in grant order. A request that changes nothing writes nothing — no insert, no audit row.
   *  Callers validate that every role exists (a 404) beforehand; the FK is only the backstop.
   *
   *  `manager` is the caller's own open transaction (UserService.create, BootstrapService's seed), so
   *  the grant and its audit row commit or roll back together with the caller's User row. Without one,
   *  this opens its own, so a multi-role grant and its single ASSIGN_ROLE audit row are atomic either
   *  way. The boot-time seed passes SYSTEM_ACTOR; every request-driven call passes the signed-in user.
   *
   *  Privilege rules, enforced HERE (not by the callers) against the rows read inside this transaction:
   *   - a signed-in platform-ONLY administrator (SYSTEM_ADMIN, any other platform role) grants PLATFORM roles only, and only to a platform administrator or to the account being created —
   *     never a business role, never onto a business user (PLATFORM_ADMIN_SCOPE_MESSAGE). The super administrator — the one cross-scope identity — hands out the roles of either scope; the
   *     system (boot seed, setup provisioning) is not scoped at all;
   *   - one account, one scope: after the grant an account holds the roles of ONE scope (platform or business), never a mix — whoever grants;
   *   - a BUSINESS_ADMIN's EXISTING account is the business's own: the super administrator hands the role out when it creates the account and does not change that account's roles afterwards;
   *   - only a super administrator actor (SUPER_ADMIN, or the system) may grant an administrator role —
   *     a 403 with SUPER_ADMIN_ASSIGN_MESSAGE for anyone else (a delegated "ADMIN" included), whatever else is in the request, so a
   *     manipulated payload cannot smuggle it in;
   *   - only a super administrator actor may change the roles of a user who already holds an administrator role;
   *   - an actor may not grant roles to their OWN user (self-escalation with no second party
   *     accountable for it), yet a request that adds nothing is a no-op and stays allowed;
   *   - the ASSIGNMENT BOUNDARY: a delegated administrator may hand out only roles whose permissions it holds ITSELF — a role that grants
   *     anything the actor lacks refuses the whole request (AssignmentBoundaryService). A super administrator and the system are unbounded.
   *  Granting can only grow the set, so unlike removal it needs no row locks: the unique (user_id,
   *  role_id) key already makes a duplicate grant impossible. A locking read here would also be harmful —
   *  over a brand-new user's still-empty range (UserService.create) it only takes a gap lock, and two
   *  concurrent creations would then deadlock on each other's gap lock when both insert. */
  async addRolesToUser(userId: number, roleIds: number[], manager: EntityManager | undefined, actor: Actor): Promise<number[]> {
    const requested = [...new Set(roleIds)];
    if (requested.length === 0) return [];

    return this.inTransaction(manager, async (tx) => {
      const repo = tx.getRepository(UserRole);
      const heldRoleIds = (await repo.find({ where: { userId }, order: { id: SORT_ORDER.ASC } })).map((row) => row.roleId);
      const missing = requested.filter((roleId) => !heldRoleIds.includes(roleId));
      if (missing.length === 0) return [];

      // A BUSINESS_ADMIN's existing account is the business's own: a signed-in super administrator hands the role out when it CREATES the account (which holds no role yet) and does not change the
      // roles of one afterwards — the business administrator does.
      if (actor.kind === ACTOR_KIND.USER && isSuperAdminActor(actor) && heldRoleIds.length > 0) {
        const heldRoles = await tx.getRepository(Role).find({ where: { id: In(heldRoleIds) }, select: { id: true, roleName: true }, loadEagerRelations: false });
        if (heldRoles.some((role) => isBusinessAdministratorRoleName(role.roleName))) throw new ForbiddenException(RBAC_SCOPE_MESSAGE.BUSINESS_ADMIN_ACCOUNT_OWNED_BY_BUSINESS);
      }

      // A signed-in platform-ONLY administrator hands out PLATFORM roles only, and only to a platform administrator or to the account it is creating right now (which holds no role yet):
      // never a business role, and never onto a business user's account. The business's roles and users are the business administrator's (the super administrator, the one cross-scope identity,
      // hands out either scope's roles).
      // ONE account, ONE scope: after the grant the account must hold the roles of one scope only (needs the scope registry; without it only SUPER_ADMIN and SYSTEM_ADMIN are known to be platform roles).
      if (this.rbacScope || isSystemScopeActor(actor)) {
        const named = await tx.getRepository(Role).find({
          where: { id: In([...heldRoleIds, ...missing]) },
          select: { id: true, roleName: true },
          loadEagerRelations: false,
        });
        // The SUPER_ADMIN role is the installation's ONE fixed administrator (created at first launch by the system): a signed-in user never hands it out — a super administrator included.
        if (actor.kind === ACTOR_KIND.USER && named.some((role) => missing.includes(role.id) && isAdministratorRoleName(role.roleName))) throw new ForbiddenException(SUPER_ADMIN_FIXED_MESSAGE);
        const isPlatform = new Map<number, boolean>();
        for (const role of named) isPlatform.set(role.id, await this.isSystemScopeRoleRef(role, tx));
        // The super administrator hands out the roles of its ACTIVE CONTEXT only (a System role in System Administration, a business role in Business Administration).
        if (actor.kind === ACTOR_KIND.USER && isSuperAdminActor(actor) && named.some((role) => missing.includes(role.id) && !withinActiveContext(actor, isPlatform.get(role.id) ? RBAC_SCOPE.SYSTEM : RBAC_SCOPE.BUSINESS))) {
          throw new ForbiddenException(RBAC_SCOPE_MESSAGE.OUTSIDE_ACTIVE_CONTEXT);
        }
        const grantsBusinessRole = named.some((role) => missing.includes(role.id) && !isPlatform.get(role.id));
        const targetIsBusinessUser = heldRoleIds.length > 0 && !named.some((role) => heldRoleIds.includes(role.id) && isPlatform.get(role.id));
        if (isSystemOnlyActor(actor) && (grantsBusinessRole || targetIsBusinessUser)) throw new ForbiddenException(PLATFORM_ADMIN_SCOPE_MESSAGE);
        // A platform role other than SUPER_ADMIN (whose own refusal follows below) is handed out by a platform administrator or the system only — never by a business administrator.
        if (
          this.rbacScope &&
          !isSuperAdminActor(actor) &&
          !isSystemScopeActor(actor) &&
          named.some((role) => missing.includes(role.id) && isPlatform.get(role.id) && !isAdministratorRoleName(role.roleName))
        ) {
          throw new ForbiddenException(RBAC_SCOPE_MESSAGE.BUSINESS_ACTOR_SYSTEM_TARGET);
        }
        if (this.rbacScope) {
          const finalRoles = named.filter((role) => heldRoleIds.includes(role.id) || missing.includes(role.id));
          const platformCount = finalRoles.filter((role) => isPlatform.get(role.id)).length;
          if (platformCount > 0 && platformCount < finalRoles.length) throw new ForbiddenException(RBAC_SCOPE_MESSAGE.MIXED_SCOPES);
        }
      }

      let involved: Role[] = [];
      if (!isSuperAdminActor(actor)) {
        involved = await tx.getRepository(Role).find({
          where: { id: In([...heldRoleIds, ...missing]) },
          select: { id: true, roleName: true },
          loadEagerRelations: false,
        });
        // Matched on the EXACT stored name (isAdministratorRoleName), never on what the database would also match. Handing an
        // administrator role out is refused first; merely touching the roles of someone who already holds one is refused second.
        // (A super administrator actor and the system skip this whole block.)
        const administrators = involved.filter((role) => isAdministratorRoleName(role.roleName));
        if (administrators.some((role) => missing.includes(role.id))) throw new ForbiddenException(SUPER_ADMIN_ASSIGN_MESSAGE);
        if (administrators.length > 0) throw new ForbiddenException(SUPER_ADMIN_MODIFY_MESSAGE);
        // The same for the BUSINESS_ADMIN role, one rung down: only a super administrator or a business administrator hands it out or touches the roles of one of its holders.
        if (!isBusinessAdminActor(actor)) {
          const businessAdministrators = involved.filter((role) => isBusinessAdministratorRoleName(role.roleName));
          if (businessAdministrators.some((role) => missing.includes(role.id))) throw new ForbiddenException(BUSINESS_ADMIN_ASSIGN_MESSAGE);
          if (businessAdministrators.length > 0) throw new ForbiddenException(BUSINESS_ADMIN_MODIFY_MESSAGE);
        }
      }

      if (actor.kind === ACTOR_KIND.USER && actor.id === userId) {
        throw new ForbiddenException(ERROR_MESSAGES.CANNOT_CHANGE_OWN_ROLES);
      }

      // The assignment boundary: only what the actor holds itself may be handed on. Checked before anything is written, so a refused
      // request changes nothing; a super administrator (and the system) is unbounded and skips the lookup.
      if (!isSuperAdminActor(actor)) {
        await this.boundary.assertWithinBoundary(
          actor,
          involved.filter((role) => missing.includes(role.id)),
          tx,
        );
      }

      const added: number[] = [];
      for (const roleId of missing) {
        try {
          await repo.save(repo.create({ userId, roleId }));
          added.push(roleId);
        } catch (err) {
          // An identical grant committed between the read above and this insert (a double-submit):
          // the role IS held now, which is all idempotency promises — it is just not ours to report.
          if (!isDuplicateKeyError(err)) throw err;
        }
      }
      if (added.length === 0) return [];

      await this.audit.record(
        {
          moduleName: AUDIT_MODULE.USER_ROLES,
          entityId: userId,
          action: 'ASSIGN_ROLE',
          oldValue: { roleIds: heldRoleIds },
          newValue: { roleIds: [...heldRoleIds, ...added] },
          performedBy: actorUserId(actor),
        },
        tx,
      );
      return added;
    });
  }

  /** Revokes ONE role from a user — idempotent: a role the user does not hold is a no-op (returns
   *  false, writes nothing). Returns true when a row was removed. The row is HARD-deleted, never
   *  soft-deleted: the unique key is (user_id, role_id) without `deleted_at`, so a soft-deleted row
   *  would keep that pair occupied and block re-granting the role.
   *
   *  Rules, all ForbiddenException, all evaluated inside THIS transaction against rows locked
   *  with pessimistic_write (a check made before the transaction could be invalidated by a concurrent
   *  change before the delete lands), in this order:
   *    1. Privilege — only a super administrator actor may change the roles of a user who holds an administrator
   *       role (which includes removing that role itself).
   *    2. No self-change — an actor cannot revoke roles from their own user; role changes must be
   *       made by someone else so a second party is always accountable. A no-op is still allowed.
   *    3. Last role — a user must keep at least one. Login and JwtStrategy both reject a role-less
   *       user, so removing the last role is an instant lock-out of that account.
   *    4. Last active SUPER_ADMIN — the role RolesGuard bypasses on and the bootstrap grant reconciliation
   *       keys on must always keep at least one ACTIVE, non-deleted holder, or every admin-only surface
   *       (including user/role management itself) is left with no one able to grant it back.
   *    5. The INITIAL administrator (the oldest active holder) can never be demoted, even while others exist.
   *
   *  Lock order: the SUPER_ADMIN holders' rows (only when revoking SUPER_ADMIN) are locked BEFORE the
   *  user's own rows. Two admins demoting each other's SUPER_ADMIN at the same moment then queue up on
   *  that shared lock and the second one reads the first one's committed result — and is refused —
   *  instead of each holding the other's row and deadlocking. The locks are held to commit, so two
   *  concurrent removals can never both pass the last-SUPER_ADMIN check. */
  async removeRoleFromUser(userId: number, roleId: number, manager: EntityManager | undefined, actor: Actor): Promise<boolean> {
    return this.inTransaction(manager, async (tx) => {
      const repo = tx.getRepository(UserRole);

      const role = await tx.getRepository(Role).findOne({
        where: { id: roleId },
        select: { id: true, roleName: true },
        loadEagerRelations: false,
      });
      const removedRoleName = role?.roleName;
      // Only an administrator role carries the last-holder protection (exact stored name).
      const removedAdministratorRole = isAdministratorRoleName(removedRoleName) ? removedRoleName : null;

      const activeAdministratorHolders = removedAdministratorRole ? await this.lockActiveHolders(tx, removedAdministratorRole) : [];
      const held = await this.lockRowsOfUser(repo, userId);

      if (!held.some((row) => row.roleId === roleId)) return false;

      await this.assertActorMayModifyUser(actor, userId, tx);

      if (actor.kind === ACTOR_KIND.USER && actor.id === userId) {
        throw new ForbiddenException(ERROR_MESSAGES.CANNOT_CHANGE_OWN_ROLES);
      }
      if (held.length <= 1) {
        throw new ForbiddenException('A user must hold at least one role.');
      }
      if (
        removedAdministratorRole &&
        activeAdministratorHolders.includes(userId) &&
        !activeAdministratorHolders.some((holder) => holder !== userId)
      ) {
        throw new ForbiddenException(`Cannot remove the last active ${removedAdministratorRole} — at least one active user must hold this role.`);
      }
      if (removedAdministratorRole && userId === this.initialAdministratorId(activeAdministratorHolders)) {
        throw new ForbiddenException(initialSuperAdminProtectedMessage('demote'));
      }

      await repo.delete({ userId, roleId });
      await this.audit.record(
        {
          moduleName: AUDIT_MODULE.USER_ROLES,
          entityId: userId,
          action: 'REVOKE_ROLE',
          oldValue: { roleIds: held.map((row) => row.roleId) },
          newValue: { roleIds: held.filter((row) => row.roleId !== roleId).map((row) => row.roleId) },
          performedBy: actorUserId(actor),
        },
        tx,
      );
      return true;
    });
  }

  /**
   * Makes `userId` hold exactly `roleIds` — the DECLARATIVE form of the two writes above, for a caller that names the COMPLETE set
   * (PATCH /users/:id with `roleIds`, the edit-user form). It is opt-in: nothing calls it unless a request names a role list, so an update
   * that leaves `roleIds` out never touches a role.
   *
   * It is NOT delete-and-reinsert and it adds no rule of its own. The requested set is compared with the rows the user holds and only the
   * DIFFERENCE is written, by the two existing writes, in the caller's transaction:
   *   1. the roles to ADD, in one `addRolesToUser` (one ASSIGN_ROLE audit row);
   *   2. each role to REMOVE, by `removeRoleFromUser` (locked rows, one REVOKE_ROLE audit row each).
   * So every rule of those writes applies unchanged — the privilege rules, one account / one scope, no change of your own roles, the
   * assignment boundary, the last-role and last-SUPER_ADMIN protections — and a refusal rolls the whole unit of work back (the profile save
   * that travelled with it included). Adding BEFORE removing means the user never holds fewer roles than the final set at any step, so
   * "a user keeps at least one role" cannot trip on a swap; an unchanged set writes nothing.
   *
   * An EMPTY list is refused here as well as by the DTO: it would be "remove every role", which is a lock-out, never a way to clear roles.
   * Unchanged roles are never rewritten, so their assignment order — and with it the PRIMARY role — only moves when the primary itself is removed.
   * The roles must exist (callers check, as for the other writes). Returns the ids actually added and removed, in the order they were written.
   */
  async setRolesForUser(userId: number, roleIds: number[], manager: EntityManager | undefined, actor: Actor): Promise<{ added: number[]; removed: number[] }> {
    const desired = [...new Set(roleIds)];
    if (desired.length === 0) throw new ForbiddenException('A user must hold at least one role.');

    return this.inTransaction(manager, async (tx) => {
      const held = (await tx.getRepository(UserRole).find({ where: { userId }, order: { id: SORT_ORDER.ASC } })).map((row) => row.roleId);
      const toAdd = desired.filter((roleId) => !held.includes(roleId));
      const toRemove = held.filter((roleId) => !desired.includes(roleId));

      const added = await this.addRolesToUser(userId, toAdd, tx, actor);
      const removed: number[] = [];
      for (const roleId of toRemove) {
        if (await this.removeRoleFromUser(userId, roleId, tx, actor)) removed.push(roleId);
      }
      return { added, removed };
    });
  }

  /** A `manager` passed in is the caller's already-open transaction and is used as-is (this codebase's
   *  convention for every manager-threaded write — see AuditService.record, CustomerService.
   *  createWithManager); without one, this call is its own unit of work. */
  private inTransaction<T>(manager: EntityManager | undefined, work: (tx: EntityManager) => Promise<T>): Promise<T> {
    return manager ? work(manager) : this.userRoles.manager.transaction(work);
  }

  private lockRowsOfUser(repo: Repository<UserRole>, userId: number): Promise<UserRole[]> {
    return repo
      .createQueryBuilder('ur')
      .setLock(LOCK_MODE.PESSIMISTIC_WRITE)
      .where('ur.userId = :userId', { userId })
      .orderBy('ur.id', SORT_ORDER.ASC)
      .getMany();
  }
}
