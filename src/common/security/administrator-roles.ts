import { FindOperator, Raw } from 'typeorm';
import { ROLES } from '../constants/global';

/**
 * ADMINISTRATOR ROLES — the one place that says which role name means "this installation's super administrator" (and which names are the other predefined roles).
 *
 * CCB is on-premises software: each customer runs its own installation with its own database and its own users. Its highest
 * administrator is the SUPER_ADMIN (common/constants/global.ts) — the OWNER of the installation and the ONE cross-scope role: System Administration
 * AND Business Administration. Below it sit the SYSTEM_ADMIN (System Administration only) and the BUSINESS_ADMIN (Business Administration only). Everything that has to
 * recognise a predefined role by name goes through this module (PermissionGuard's @BusinessOnly refusal, the scope and privilege rules in UserRoleService /
 * UserService / RoleService, the boot-time policy sync, the business-approval exclusion, the workflow-approver exclusion), so a change of name is made in exactly one
 * place. A look-alike never counts: the match is exact, because the database compares role names case- and accent-insensitively.
 *
 * THE ONE MECHANISM — a reserved role name (SUPER_ADMIN, SYSTEM_ADMIN, BUSINESS_ADMIN) is asked about in exactly three ways, and every check in the code base is one of them:
 *   1. IDENTITY — "is this STORED role the protected one?" → isAdministratorRoleName / isSystemAdministratorRoleName / isBusinessAdministratorRoleName: an EXACT string match. A stored row
 *      named "super_admin", "Super_Admin", "system_admin" or "SÜPER_ADMIN" is NOT the protected role: it is an ordinary business role, holds no platform power, and is never classified as a platform
 *      role (the platform scope is the two predefined platform names, matched exactly, plus the scope registry's rows — never a guess from a name). Everything that decides power — guards, scopes,
 *      the permission resolver (SUPER_ADMIN's cross-scope exception is granted to exactly this identity), the initial-administrator rule — asks this.
 *   2. LOOKUP — "find the protected role in the database" → the database would also return a look-alike (it compares names case- and accent-insensitively), so a by-name lookup is either
 *      exactRoleName(...) in the query (a BINARY comparison) or reads the candidates and keeps the exact one — never "the first row the database returns".
 *   3. COLLISION — "may a role be CREATED or RENAMED into this name?" → isReservedRoleName: the NFKD-normalised, accent-stripped, case-folded comparison (canonicalRoleName), applied by every
 *      path that can write a role name (RoleService.create / update, the permission-tree editor). Deliberately a little broader than 1 (a case variant, an accent, a full-width or composed
 *      spelling, an invisible character, stray spaces) — and deliberately NOT fuzzy: no edit-distance, no substring, no separator folding, no look-alike alphabet table. A name is reserved when,
 *      once normalised, it EQUALS a reserved name — so "Super Admin Assistant" and "Billing Admin" are ordinary names and "SUPER_ADMIN" in any spelling of the same letters is not.
 * A stored look-alike that predates these guards is reported by scripts/maintenance/audit-iam-rbac.ts (isReservedRoleNameLookAlike) and has to be renamed by an administrator — nothing renames it for them.
 *
 * A DELEGATED administrator (an "ADMIN") is NOT in this list and never becomes part of it: it is an ordinary dynamic role whose Policies
 * grant administrative permissions. The roles listed here are exactly the ones that nobody outside them may hand out, edit or take over
 * (actor.ts) and whose last active holder can never be removed. SUPER_ADMIN passes only the @Roles routes that NAME it — RolesGuard has no bypass.
 */

/** The roles that ADMINISTER an installation, in the order locks are taken on them. */
export const ADMINISTRATOR_ROLES = [ROLES.SUPER_ADMIN] as const;
export type AdministratorRole = (typeof ADMINISTRATOR_ROLES)[number];

/** Exact match only — the database compares role names case- and accent-insensitively, so a look-alike must never pass as an administrator. */
export const isAdministratorRoleName = (roleName: string | null | undefined): roleName is AdministratorRole =>
  roleName === ROLES.SUPER_ADMIN;

/** The administrator roles among `roleNames`, in ADMINISTRATOR_ROLES order, each once. */
export const administratorRolesAmong = (roleNames: readonly string[]): AdministratorRole[] =>
  ADMINISTRATOR_ROLES.filter((role) => roleNames.includes(role));

/**
 * The comparison key of a role name: Unicode-normalised (a full-width spelling or a composed/decomposed
 * accent is the same string), accents and invisible/control characters removed, trimmed, upper-cased. The
 * database compares role names case- and accent-insensitively and the boot-time reconciliation looks the
 * system role up by name IN SQL, so a look-alike such as "SUPER_ADMİN" or "super_admín" would be taken for
 * SUPER_ADMIN there — it must count as reserved here. Deliberately a little broader than the database, never
 * narrower.
 *
 * Lives here (not in RoleService, where it originated) so it is the ONE definition every write path that
 * can create a role or rename one INTO a new name shares — RoleService.create/update, and the legacy Role
 * Permissions tree editor's own create/rename (RolePermissionsService.savePermissions/updateRolePermissions)
 * — rather than each keeping its own copy that could silently drift apart.
 */
export const canonicalRoleName = (name: string): string =>
  name.normalize('NFKD').replace(/[\p{M}\p{Cc}\p{Cf}]/gu, '').trim().toUpperCase();

/**
 * The predefined BUSINESS administrator role — the business's own administrator (see common/constants/global.ts). It is NOT an
 * "administrator role" in the sense of ADMINISTRATOR_ROLES above: it bypasses no @Roles check, may never hold a platform permission, and
 * everything it can do is granted through its system-managed policy (BusinessAdminProvisioningService). What it shares with SUPER_ADMIN
 * is protection: the name is reserved (no other role may be created as, or renamed into, it or a look-alike), it can never be renamed or
 * deleted, and only an actor that passes isBusinessAdminActor (actor.ts) may hand out, edit or take over its record and its accounts.
 */
export const BUSINESS_ADMINISTRATOR_ROLE = ROLES.BUSINESS_ADMIN;

/** Exact match only, like isAdministratorRoleName — the stored row either is the predefined business administrator role or it is not. */
export const isBusinessAdministratorRoleName = (roleName: string | null | undefined): roleName is typeof ROLES.BUSINESS_ADMIN =>
  roleName === ROLES.BUSINESS_ADMIN;

/**
 * The predefined SYSTEM administrator role — the platform's own administrator (see common/constants/global.ts): System Administration ONLY. Like BUSINESS_ADMIN it is NOT an "administrator role"
 * in the sense of ADMINISTRATOR_ROLES above (it is not the owner, bypasses nothing, and is never the last-holder-protected identity): it is a PLATFORM role whose every permission comes from its
 * system-managed policy (SystemAdminProvisioningService, platform ∪ common codes). What it shares with the other predefined roles is protection: the name is reserved (no other role may be created
 * as, or renamed into, it or a look-alike), it can never be renamed or deleted, nothing but its system policy is ever attached to it, and it is a platform role by its exact name — so it is
 * recognised as one even before the scope registry table exists.
 */
export const SYSTEM_ADMINISTRATOR_ROLE = ROLES.SYSTEM_ADMIN;

/** Exact match only, like isAdministratorRoleName — the stored row either is the predefined system administrator role or it is not. */
export const isSystemAdministratorRoleName = (roleName: string | null | undefined): roleName is typeof ROLES.SYSTEM_ADMIN => roleName === ROLES.SYSTEM_ADMIN;

/** The predefined PLATFORM roles, matched by their EXACT names: SUPER_ADMIN and SYSTEM_ADMIN. They are platform roles without any row in the scope registry (the registry holds only the platform roles
 *  an administrator creates), which is what keeps the hierarchy working on a database the staged scope migration has not reached. Never a fuzzy match: a look-alike is a business role. */
export const SYSTEM_PROTECTED_ROLE_NAMES = [...ADMINISTRATOR_ROLES, SYSTEM_ADMINISTRATOR_ROLE] as const;

export const isSystemProtectedRoleName = (roleName: string | null | undefined): boolean => isAdministratorRoleName(roleName) || isSystemAdministratorRoleName(roleName);

/** The system-managed roles whose own policy is the ONLY policy they ever hold and which can never be renamed, deleted, re-scoped or given another policy: SYSTEM_ADMIN and BUSINESS_ADMIN
 *  (SUPER_ADMIN is protected in the same ways, by the administrator-role rules). */
export const isSystemManagedRoleName = (roleName: string | null | undefined): boolean => isSystemAdministratorRoleName(roleName) || isBusinessAdministratorRoleName(roleName);

/** The predefined role names — the ones no write path may create or rename a role into. */
export const PREDEFINED_ROLE_NAMES = [...ADMINISTRATOR_ROLES, SYSTEM_ADMINISTRATOR_ROLE, BUSINESS_ADMINISTRATOR_ROLE] as const;

const RESERVED_CANONICAL_NAMES: ReadonlySet<string> = new Set(PREDEFINED_ROLE_NAMES.map(canonicalRoleName));

/** Whether `name` IS a reserved predefined role name (SUPER_ADMIN, SYSTEM_ADMIN or BUSINESS_ADMIN) or a Unicode look-alike of one — what no role may
 *  ever be created as, or renamed into, through ANY write path (the predefined roles themselves are provisioned by the boot-time
 *  reconciliation and the initial setup, never through these paths). Deliberately broader than isAdministratorRoleName above:
 *  that one answers "is this already-stored row actually SUPER_ADMIN" (exact match, since the row either is or isn't);
 *  this one answers "would creating/renaming to this name collide with SUPER_ADMIN" (NFKD-normalised, since a look-alike
 *  must never be allowed to slip in in the first place — see canonicalRoleName's own doc comment). */
export const isReservedRoleName = (name: string | undefined): boolean =>
  name !== undefined && RESERVED_CANONICAL_NAMES.has(canonicalRoleName(name));

/**
 * Whether a STORED role name is a LOOK-ALIKE of a predefined one: it normalises to a reserved name (isReservedRoleName) but is not that name, character for character. By identity such a row is an
 * ordinary business role (isAdministratorRoleName / isBusinessAdministratorRoleName are exact, so it never counts as SUPER_ADMIN, platform or protected); it exists only so the audit can name the
 * legacy rows an administrator should rename before they are mistaken for the protected role.
 */
export const isReservedRoleNameLookAlike = (storedName: string | undefined): boolean =>
  storedName !== undefined && isReservedRoleName(storedName) && !PREDEFINED_ROLE_NAMES.some((reserved) => reserved === storedName);

/**
 * LAYER 2 of the mechanism (see the top of this file): a TypeORM `where` value for `role_name` that matches the EXACT stored name only — a BINARY comparison, so the database's case- and
 * accent-insensitive collation can never hand back "SÜPER_ADMIN" for 'SUPER_ADMIN'. Use it wherever a protected role is looked up by name and the first row would be trusted
 * (`findOne({ where: { roleName: exactRoleName(ROLES.SUPER_ADMIN) } })`); a lookup that reads every candidate and filters with isAdministratorRoleName is equally exact.
 */
export const exactRoleName = (name: string): FindOperator<string> => Raw((alias) => `BINARY ${alias} = :exactRoleName`, { exactRoleName: name });

/**
 * The stored name of the OWNER's system policy — "SUPER_ADMIN Policy", synced from the catalogue on every start (IamService.ensureAdminPolicyGrants).
 *
 * The SUPER_ADMIN is the installation's ONE fixed top-level administrator: its identity and its permissions are predefined and enforced by the application (the resolver's exact-name rule), not
 * configured through IAM. So neither the SUPER_ADMIN role nor this policy is an ordinary, manageable role / policy: IAM management (the Roles and Policies lists, pickers and detail pages of BOTH
 * scopes, attaching, detaching, assigning) never lists, opens or changes them — for anybody. A look-alike name is an ordinary policy: the match is exact.
 */
export const OWNER_POLICY_NAME = `${ROLES.SUPER_ADMIN} Policy`;
export const isOwnerPolicyName = (name: string | null | undefined): boolean => name === OWNER_POLICY_NAME;

/**
 * SQL for "the policy aliased `alias` is the OWNER's system policy" — for the places that filter in the database (the Policies list page, Global Search). It is the owner's policy when it carries the
 * exact name above, OR when it is a SYSTEM-MANAGED policy ATTACHED TO THE EXACT SUPER_ADMIN ROLE: an installation whose owner role was once called GLOBAL_ADMIN keeps its system policy under the old
 * name ("GLOBAL_ADMIN Policy" — a system policy cannot be renamed through the API, and the boot-time sync works on whatever policy the role holds, IamService.syncAdministratorPolicy), and a check by
 * name alone would list that policy — with every permission it grants — to the business administrator. Binds `:ownerPolicyName` and `:ownerPolicyRoleName` (ownerPolicyParams). Use as `NOT (${sql})`.
 */
export const ownerPolicySql = (alias: string): string =>
  `(BINARY ${alias}.name = :ownerPolicyName OR (${alias}.is_system = 1 AND EXISTS (SELECT 1 FROM role_policies owner_rp INNER JOIN roles owner_r ON owner_r.id = owner_rp.roleId AND owner_r.deleted_at IS NULL WHERE owner_rp.policyId = ${alias}.id AND owner_rp.deleted_at IS NULL AND BINARY owner_r.role_name = :ownerPolicyRoleName)))`;
export const ownerPolicyParams = (): { ownerPolicyName: string; ownerPolicyRoleName: string } => ({ ownerPolicyName: OWNER_POLICY_NAME, ownerPolicyRoleName: ROLES.SUPER_ADMIN });
