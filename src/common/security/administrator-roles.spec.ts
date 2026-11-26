import { ROLES } from '../constants/global';
import {
  Actor,
  SUPER_ADMIN_ASSIGN_MESSAGE,
  SUPER_ADMIN_MODIFY_MESSAGE,
  SYSTEM_ACTOR,
  actorUserId,
  initialSuperAdminProtectedMessage,
  isSuperAdminActor,
} from './actor';
import {
  ADMINISTRATOR_ROLES,
  administratorRolesAmong,
  canonicalRoleName,
  exactRoleName,
  isAdministratorRoleName,
  isBusinessAdministratorRoleName,
  isOwnerPolicyName,
  isReservedRoleName,
  isReservedRoleNameLookAlike,
  OWNER_POLICY_NAME,
  PREDEFINED_ROLE_NAMES,
} from './administrator-roles';

// Pure logic only: no database, no server, no file system. Written to be RUN LATER, by the people who will verify the implementation.
// A customer's CCB installation has ONE administrator role: SUPER_ADMIN, the customer's own highest administrator. A delegated
// administrator (an "ADMIN") is an ordinary dynamic role — it is never part of the administrator list and never a super administrator.

const staff = (id: number): Actor => ({ kind: 'user', id, roleNames: ['USER_MANAGER'] });
const superAdmin = (id: number): Actor => ({ kind: 'user', id, roleNames: ['SUPER_ADMIN'] });
/** A delegated administrator: a role that happens to be called ADMIN. */
const delegatedAdmin = (id: number): Actor => ({ kind: 'user', id, roleNames: ['ADMIN'] });

describe('the administrator role', () => {
  it('has exactly three predefined roles — SUPER_ADMIN (the one fixed owner, both areas), SYSTEM_ADMIN (System Administration) and BUSINESS_ADMIN (Business Administration) — and only SUPER_ADMIN is the ADMINISTRATOR role; no GLOBAL_ADMIN and no CLIENT_ADMIN exist', () => {
    expect(ROLES).toEqual({ SUPER_ADMIN: 'SUPER_ADMIN', SYSTEM_ADMIN: 'SYSTEM_ADMIN', BUSINESS_ADMIN: 'BUSINESS_ADMIN' });
    expect(ADMINISTRATOR_ROLES).toEqual(['SUPER_ADMIN']);
  });

  it("names the owner's system policy by the EXACT stored name — a look-alike is an ordinary policy", () => {
    expect(OWNER_POLICY_NAME).toBe('SUPER_ADMIN Policy');
    expect(isOwnerPolicyName('SUPER_ADMIN Policy')).toBe(true);
    for (const lookAlike of ['super_admin policy', 'SUPER_ADMIN policy', 'SYSTEM_ADMIN Policy', 'BUSINESS_ADMIN Policy', ' SUPER_ADMIN Policy', '', null, undefined]) {
      expect(isOwnerPolicyName(lookAlike)).toBe(false);
    }
  });

  it('is recognised by EXACT name only — the database compares role names loosely, so a look-alike must never pass as an administrator', () => {
    expect(isAdministratorRoleName('SUPER_ADMIN')).toBe(true);
    for (const lookAlike of ['super_admin', 'Super_Admin', ' SUPER_ADMIN', 'SUPER_ADMIN ', 'SUPER_ADMİN', 'SUPER-ADMIN', 'SUPERADMIN', 'GLOBAL_ADMIN', 'CLIENT_ADMIN', 'ADMIN', 'FINANCE', '']) {
      expect(isAdministratorRoleName(lookAlike)).toBe(false);
    }
    expect(isAdministratorRoleName(null)).toBe(false);
    expect(isAdministratorRoleName(undefined)).toBe(false);
  });

  it('is picked out of a list of role names, once, ignoring every other role', () => {
    expect(administratorRolesAmong(['ADMIN', 'FINANCE', 'SUPER_ADMIN', 'SUPER_ADMIN'])).toEqual(['SUPER_ADMIN']);
    expect(administratorRolesAmong(['ADMIN', 'OPERATIONS'])).toEqual([]);
    expect(administratorRolesAmong([])).toEqual([]);
  });
});

describe('who may manage the SUPER_ADMIN role (isSuperAdminActor)', () => {
  it('a SUPER_ADMIN and the boot-time system may — nobody else', () => {
    expect(isSuperAdminActor(superAdmin(1))).toBe(true);
    expect(isSuperAdminActor(SYSTEM_ACTOR)).toBe(true);
  });

  it('a delegated administrator ("ADMIN") may NOT, however many user-management permissions it holds — those are delegable, this is not', () => {
    expect(isSuperAdminActor(delegatedAdmin(2))).toBe(false);
    expect(isSuperAdminActor(staff(3))).toBe(false);
  });

  it('holding SUPER_ADMIN as ONE of several roles is enough', () => {
    expect(isSuperAdminActor({ kind: 'user', id: 4, roleNames: ['FINANCE', 'SUPER_ADMIN'] })).toBe(true);
  });

  it('a look-alike role name does not make an actor a super administrator', () => {
    expect(isSuperAdminActor({ kind: 'user', id: 5, roleNames: ['super_admin'] })).toBe(false);
    expect(isSuperAdminActor({ kind: 'user', id: 5, roleNames: ['GLOBAL_ADMIN'] })).toBe(false);
    expect(isSuperAdminActor({ kind: 'user', id: 5, roleNames: ['CLIENT_ADMIN'] })).toBe(false);
  });

  it('the refusal messages name the role', () => {
    expect(SUPER_ADMIN_ASSIGN_MESSAGE).toBe('Only SUPER_ADMIN can assign the SUPER_ADMIN role.');
    expect(SUPER_ADMIN_MODIFY_MESSAGE).toBe('Only SUPER_ADMIN can modify a SUPER_ADMIN account.');
  });

  it('the INITIAL-administrator refusal completes "Cannot …", says why the account is protected and points at the maintenance tool', () => {
    for (const action of ['delete', 'deactivate', 'demote', 'disable the sign-in access of']) {
      const message = initialSuperAdminProtectedMessage(action);

      expect(message.startsWith(`Cannot ${action} the initial SUPER_ADMIN account`)).toBe(true);
      expect(message).toContain('an installation can never lose its owner by accident');
      expect(message).toContain('server maintenance tool');
      expect(message).toContain('docs/ON_PREMISE_SUPER_ADMIN.md');
    }
  });

  it('the audit user id is the signed-in user, never the system', () => {
    expect(actorUserId(superAdmin(7))).toBe(7);
    expect(actorUserId(SYSTEM_ACTOR)).toBeUndefined();
  });
});

// isReservedRoleName/canonicalRoleName are the HOMOGLYPH-RESISTANT counterpart to isAdministratorRoleName above: unlike
// that exact-match check, this one is deliberately broader, because its job is to catch a look-alike BEFORE it is ever
// written as a role name — not to decide whether an already-stored row is the real SUPER_ADMIN. Shared by every write
// path that can create or rename a role (RoleService.create/update and RolePermissionsService's legacy tree editor),
// so a look-alike is rejected identically wherever a role name can be set.
describe('isReservedRoleName / canonicalRoleName — the reserved-name check every role-creating write path shares', () => {
  it('matches the exact reserved name', () => {
    expect(isReservedRoleName('SUPER_ADMIN')).toBe(true);
  });

  it('matches case, accent, full-width and invisible-character look-alikes', () => {
    for (const lookAlike of ['super_admin', 'Super_Admin', 'SUPER_ADMİN', 'super_admín', ' SUPER_ADMIN', 'SUPER_ADMIN ', 'ＳＵＰＥＲ＿ＡＤＭＩＮ']) {
      expect(isReservedRoleName(lookAlike)).toBe(true);
    }
  });

  it('does not match an unrelated or merely similar-looking name', () => {
    for (const name of ['ADMIN', 'GLOBAL_ADMIN', 'CLIENT_ADMIN', 'FINANCE', 'SUPERADMIN', 'SUPER-ADMIN', 'BUSINESSADMIN', 'BUSINESS-ADMIN', '']) {
      expect(isReservedRoleName(name)).toBe(false);
    }
  });

  it('reserves BUSINESS_ADMIN, the predefined business administrator, and its look-alikes exactly like SUPER_ADMIN', () => {
    for (const name of ['BUSINESS_ADMIN', 'business_admin', 'Business_Admin', ' BUSINESS_ADMIN ', 'BUSINESS_ADMİN', 'ＢＵＳＩＮＥＳＳ＿ＡＤＭＩＮ']) {
      expect(isReservedRoleName(name)).toBe(true);
    }
  });

  it('BUSINESS_ADMIN is NOT an administrator role: it bypasses no @Roles check and is matched on the exact name only', () => {
    expect(isAdministratorRoleName('BUSINESS_ADMIN')).toBe(false);
    expect(isBusinessAdministratorRoleName('BUSINESS_ADMIN')).toBe(true);
    expect(isBusinessAdministratorRoleName('business_admin')).toBe(false);
    expect(isBusinessAdministratorRoleName('SUPER_ADMIN')).toBe(false);
    expect(isBusinessAdministratorRoleName(undefined)).toBe(false);
    expect(administratorRolesAmong(['BUSINESS_ADMIN'])).toEqual([]);
    expect(PREDEFINED_ROLE_NAMES).toEqual(['SUPER_ADMIN', 'SYSTEM_ADMIN', 'BUSINESS_ADMIN']);
  });

  it('is false for undefined (a create/rename with no requested name at all)', () => {
    expect(isReservedRoleName(undefined)).toBe(false);
  });

  it('canonicalRoleName folds every look-alike spelling of the reserved name onto the same key', () => {
    const key = canonicalRoleName('SUPER_ADMIN');
    for (const lookAlike of ['super_admin', 'SUPER_ADMİN', 'super_admín', ' SUPER_ADMIN ']) {
      expect(canonicalRoleName(lookAlike)).toBe(key);
    }
  });
});

// THE ONE MECHANISM (see the top of administrator-roles.ts): identity is exact, a by-name lookup is exact, and only a write that would CREATE or RENAME into a name is compared on the normalised form.
// A stored look-alike is therefore an ordinary business role — never a platform role, never protected — and the audit names it so an administrator can rename it.
describe('isReservedRoleNameLookAlike — a stored name that reads like a reserved one without being it', () => {
  it('names a case, accent, full-width or padded look-alike of either predefined role', () => {
    for (const stored of ['super_admin', 'Super_Admin', 'SUPER_ADMİN', ' SUPER_ADMIN', 'ＳＵＰＥＲ＿ＡＤＭＩＮ', 'business_admin', 'Business_Admin']) {
      expect(isReservedRoleNameLookAlike(stored)).toBe(true);
    }
  });

  it('is false for the reserved names themselves and for every unrelated or merely similar name — no fuzzy matching, so no business role is taken for a protected one', () => {
    for (const stored of ['SUPER_ADMIN', 'BUSINESS_ADMIN', 'ADMIN', 'FINANCE', 'Super Admin Assistant', 'SUPER_ADMIN_ASSISTANT', 'SUPER-ADMIN', 'SUPERADMIN', 'Billing Admin', '']) {
      expect(isReservedRoleNameLookAlike(stored)).toBe(false);
    }
    expect(isReservedRoleNameLookAlike(undefined)).toBe(false);
  });

  it('a look-alike is NOT an administrator by identity — the exact checks refuse it', () => {
    for (const stored of ['super_admin', 'SUPER_ADMİN', 'ＳＵＰＥＲ＿ＡＤＭＩＮ']) {
      expect(isReservedRoleNameLookAlike(stored)).toBe(true);
      expect(isAdministratorRoleName(stored)).toBe(false);
      expect(isBusinessAdministratorRoleName(stored)).toBe(false);
    }
  });
});

describe('exactRoleName — the lookup of a protected role by name is exact, whatever the database collation', () => {
  it('is a BINARY comparison that carries the name', () => {
    const operator = exactRoleName('SUPER_ADMIN');
    expect(operator.type).toBe('raw');
    expect(operator.objectLiteralParameters).toEqual({ exactRoleName: 'SUPER_ADMIN' });
    expect(operator.getSql?.('role.roleName')).toBe('BINARY role.roleName = :exactRoleName');
  });
});
