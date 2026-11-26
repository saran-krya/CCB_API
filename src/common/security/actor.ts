import { AuthPrincipal } from '../../auth/interfaces/authenticated-user.interface';
import { PRINCIPAL_TYPE, ACTOR_KIND } from '../constants/auth.constants';
import { LEGACY_SYSTEM_SCOPE_VALUE, RBAC_SCOPE, RbacScope } from '../constants/rbac-scope.constants';
import { isAdministratorRoleName, isBusinessAdministratorRoleName } from './administrator-roles';

/**
 * Who is performing a privileged write — the identity the protection rules (who may grant SUPER_ADMIN,
 * touch a SUPER_ADMIN account, ...) are decided against. It is built from the request principal, whose
 * `roleNames` JwtStrategy re-reads from user_roles on every request, so it is the user's CURRENT roles —
 * never a role claim from a token.
 *
 * `system` is the boot-time seed/migration path (no signed-in user); only code that runs without a
 * request may pass it, never a controller.
 */
export type Actor =
  | {
      kind: 'user';
      id: number;
      roleNames: string[];
      /** True when the user holds a PLATFORM role (any, not only SUPER_ADMIN) — taken from the principal's `platformScope`, which JwtStrategy re-reads on every request. Absent for a business
       *  user and for an actor built from role names alone (a test, an internal caller): such an actor is a platform actor only when it holds SUPER_ADMIN, by name. */
      platform?: true;
      /** The scope THIS request works in, as the request named it (`?scope=system|business`). Honoured for the super administrator ONLY — the one cross-scope identity — and never taken for anybody
       *  else: every other actor works in its own scope whatever the request says (see workingScope). */
      scope?: RbacScope;
    }
  | { kind: 'system' };

export const SYSTEM_ACTOR: Actor = { kind: ACTOR_KIND.SYSTEM };

/** The Actor for an authenticated STAFF principal. Throws on a missing or customer principal, so a
 *  privileged service call can never be made on behalf of "nobody". `requestedScope` is what the request named (`?scope=`): it is recorded for the super administrator alone and dropped for
 *  every other principal, so a platform-only or a business administrator can never widen its own reach by sending one. */
export function actorFrom(principal: AuthPrincipal | undefined, requestedScope?: RbacScope): Actor {
  if (!principal || principal.type === PRINCIPAL_TYPE.CUSTOMER) {
    throw new Error('A signed-in staff user is required for this operation.');
  }
  const roleNames = principal.roleNames ?? [principal.roleName];
  // The scope the request named: the argument wins, else what PermissionGuard recorded on the principal from `?scope=`.
  const named = requestedScope ?? principal.requestedScope;
  return {
    kind: ACTOR_KIND.USER,
    id: principal.sub,
    roleNames,
    ...(principal.platformScope === true ? { platform: true as const } : {}),
    ...(named !== undefined && roleNames.some(isAdministratorRoleName) ? { scope: named } : {}),
  };
}

/** The scope a request names with `?scope=system|business` (either case), or undefined when it names none or something else — never an error: a value that is not one of the two simply does not
 *  choose a scope. `platform` — the System scope's name until 2026-11-25 — still means SYSTEM, so a cached client or a bookmark keeps working (LEGACY_SYSTEM_SCOPE_VALUE). */
export function parseRequestedScope(value: unknown): RbacScope | undefined {
  const text = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (text === LEGACY_SYSTEM_SCOPE_VALUE) return RBAC_SCOPE.SYSTEM;
  return text === RBAC_SCOPE.SYSTEM || text === RBAC_SCOPE.BUSINESS ? text : undefined;
}

/**
 * Whether the actor is a super administrator of this installation (a holder of SUPER_ADMIN) or the boot-time system. This is THE
 * privilege test for everything that hands out, edits or takes over the administrator role or an administrator's account. Every other
 * actor — a delegated administrator ("ADMIN") with however much CREATE_USER / EDIT_USER / RESET_USER_PASSWORD / EDIT_ROLE it holds — is NOT
 * one: those permissions are delegable and must never be a path to minting a super administrator or taking over one.
 */
export const isSuperAdminActor = (actor: Actor): boolean =>
  actor.kind === ACTOR_KIND.SYSTEM || actor.roleNames.some(isAdministratorRoleName);

/**
 * Whether the actor may hand out, edit or take over the BUSINESS_ADMIN role and its accounts: a super administrator (and the system), or a business administrator itself.
 * Every other actor — a delegated "Admin" with however much CREATE_USER / EDIT_USER / DELETE_USER / RESET_USER_PASSWORD it holds — is not: those permissions are delegable, and must
 * never be a way to give anyone the business administrator's power, or to lock out / take over the account that holds it.
 */
export const isBusinessAdminActor = (actor: Actor): boolean => isSuperAdminActor(actor) || (actor.kind === ACTOR_KIND.USER && actor.roleNames.some(isBusinessAdministratorRoleName));

/**
 * Whether the actor is a SIGNED-IN platform-side administrator: a holder of SUPER_ADMIN or of any other PLATFORM role (SYSTEM_ADMIN, a Platform Auditor, ... — docs/PLATFORM_RBAC.md) acting through a request
 * (never the boot-time system, which stays unbounded). It answers "does this actor stand on the platform side" — what a platform administrator's own permissions, its sign-in and its e-mail
 * visibility depend on — and is TRUE for the super administrator too.
 *
 * It is NOT the test for "this actor's reach is limited to the platform": that is isSystemOnlyActor — the super administrator is the one cross-scope identity and reaches both scopes.
 */
export const isSystemScopeActor = (actor: Actor): boolean => actor.kind === ACTOR_KIND.USER && (actor.platform === true || actor.roleNames.some(isAdministratorRoleName));

/**
 * Whether the actor's reach is the PLATFORM scope ONLY: a holder of a platform role that is NOT the super administrator — SYSTEM_ADMIN or any other platform role.
 *
 * Such an administrator administers the PLATFORM, and among the accounts, roles and policies it administers the PLATFORM's only: the platform administrators (the accounts that hold a platform
 * role), the platform roles and the platform policies. The business's own users, roles and policies — the internal users of the customer organisation, the business roles such as Billing Manager
 * or Finance Officer, the policies attached to them — belong to the BUSINESS_ADMIN, and to a platform-only administrator they do not exist: lists leave them out, a read is a 404 and a write is a
 * 403 (PLATFORM_ADMIN_SCOPE_MESSAGE). Every account / role / policy rule that confines an administrator to the platform asks this — never "is it a platform administrator", which also holds for the
 * super administrator, who is explicitly authorised for both scopes.
 */
export const isSystemOnlyActor = (actor: Actor): boolean => isSystemScopeActor(actor) && !isSuperAdminActor(actor);

/**
 * The scope a COLLECTION request (a list, a create, a picker) works in. A platform-only administrator works in the PLATFORM scope and a business administrator (or a business role) in the BUSINESS
 * scope — whatever the request says. The super administrator — the one cross-scope identity — works in the scope the request names (`?scope=`), and in the PLATFORM scope when it names none (what
 * it was before the three-level hierarchy, so an existing client is unchanged). The system (no signed-in user) works in no scope: it is unbounded.
 *
 * A request for ONE entity (an account, a role, a policy by id) does not choose a scope: the entity has its own, and the super administrator reaches either.
 */
export function workingScope(actor: Actor): RbacScope | undefined {
  if (actor.kind !== ACTOR_KIND.USER) return undefined;
  if (actor.roleNames.some(isAdministratorRoleName)) return actor.scope ?? RBAC_SCOPE.SYSTEM;
  return actor.platform === true ? RBAC_SCOPE.SYSTEM : RBAC_SCOPE.BUSINESS;
}

/**
 * Whether a record that belongs to `entityScope` (an account, a role, a policy — the entities that HAVE a scope) is within the ACTIVE CONTEXT of a signed-in SUPER_ADMIN. The SUPER_ADMIN holds the
 * permissions of both areas, but works in ONE at a time: a record of the other area is out of its reach — by id, in a list, in a search and in a write — exactly as it is for the administrator
 * that area belongs to. For everybody else (and the boot-time system) it is always true: their reach is decided by their own scope rules, which this never replaces.
 */
export function withinActiveContext(actor: Actor, entityScope: RbacScope): boolean {
  if (actor.kind !== ACTOR_KIND.USER || !actor.roleNames.some(isAdministratorRoleName)) return true;
  return workingScope(actor) === entityScope;
}

/** The user id behind the actor (for audit `performedBy`), undefined for the system. */
export const actorUserId = (actor: Actor): number | undefined => (actor.kind === ACTOR_KIND.USER ? actor.id : undefined);

/** The 403 when a platform administrator reaches for something that belongs to the business: a business user's account, a business role or its assignment. */
export const PLATFORM_ADMIN_SCOPE_MESSAGE =
  'A platform administrator manages platform administrator accounts, platform roles and platform policies only. Business users, business roles and business policies belong to the business administrator (BUSINESS_ADMIN).';
export const SUPER_ADMIN_ASSIGN_MESSAGE = 'Only SUPER_ADMIN can assign the SUPER_ADMIN role.';
export const SUPER_ADMIN_MODIFY_MESSAGE = 'Only SUPER_ADMIN can modify a SUPER_ADMIN account.';
/** The SUPER_ADMIN is the installation's ONE fixed top-level administrator, created at first launch by the system: the role is never handed out through role management — by anybody signed in, a super administrator included. */
export const SUPER_ADMIN_FIXED_MESSAGE = 'SUPER_ADMIN is the installation\'s single, fixed administrator: its role is created at first launch and is never assigned through role management.';
export const BUSINESS_ADMIN_ASSIGN_MESSAGE = 'Only SUPER_ADMIN or a BUSINESS_ADMIN can assign the BUSINESS_ADMIN role.';
export const BUSINESS_ADMIN_MODIFY_MESSAGE = 'Only a BUSINESS_ADMIN can modify a BUSINESS_ADMIN account.';

/** The 403 when an action would delete, deactivate, demote or lock out the installation's INITIAL SUPER_ADMIN (the oldest active holder —
 *  UserRoleService.initialAdministratorId). `action` completes "Cannot …" ("delete", "deactivate", "demote", "disable the sign-in access of"). */
export const initialSuperAdminProtectedMessage = (action: string): string =>
  `Cannot ${action} the initial SUPER_ADMIN account — it is protected so that an installation can never lose its owner by accident. ` +
  'To hand it over, use the server maintenance tool (docs/ON_PREMISE_SUPER_ADMIN.md).';
