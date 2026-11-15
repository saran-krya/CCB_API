import { ROLES } from '../constants/global';

/**
 * ADMINISTRATOR ROLES — the one place that says which role name means "this installation's super administrator".
 *
 * CCB is on-premises software: each customer runs its own installation with its own database and its own users. Its highest
 * administrator is the SUPER_ADMIN (common/constants/global.ts). Everything that has to recognise the administrator by name goes
 * through this module (RolesGuard's bypass, the privilege rules in UserRoleService / UserService / RoleService, the boot-time policy
 * sync, the business-approval exclusion, the workflow-approver exclusion), so a change of name is made in exactly one place. A
 * look-alike never counts: the match is exact, because the database compares role names case- and accent-insensitively.
 *
 * A DELEGATED administrator (an "ADMIN") is NOT in this list and never becomes part of it: it is an ordinary dynamic role whose Policies
 * grant administrative permissions. The roles listed here are exactly the ones that nobody outside them may hand out, edit or take over
 * (actor.ts), that RolesGuard lets through every @Roles check, and whose last active holder can never be removed.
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

const RESERVED_CANONICAL_NAMES: ReadonlySet<string> = new Set(ADMINISTRATOR_ROLES.map(canonicalRoleName));

/** Whether `name` IS the reserved administrator role name (SUPER_ADMIN) or a Unicode look-alike of it — what no role may
 *  ever be created as, or renamed into, through ANY write path. Deliberately broader than isAdministratorRoleName above:
 *  that one answers "is this already-stored row actually SUPER_ADMIN" (exact match, since the row either is or isn't);
 *  this one answers "would creating/renaming to this name collide with SUPER_ADMIN" (NFKD-normalised, since a look-alike
 *  must never be allowed to slip in in the first place — see canonicalRoleName's own doc comment). */
export const isReservedRoleName = (name: string | undefined): boolean =>
  name !== undefined && RESERVED_CANONICAL_NAMES.has(canonicalRoleName(name));
