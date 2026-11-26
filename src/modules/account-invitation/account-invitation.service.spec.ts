import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { ADMINISTRATOR_ROLES } from '../../common/security/administrator-roles';
import { INVITATION_MESSAGE, INVITATION_PRINCIPAL } from './account-invitation.constants';
import { AccountInvitationService } from './account-invitation.service';
import { InviteStaffDto } from './dto/account-invitation.dto';

/**
 * Staff invitations follow the Users permissions: creating one takes CREATE_USER, re-sending or cancelling takes EDIT_USER (and RESET_USER_PASSWORD to
 * send a link to an existing account), listing takes VIEW_USER — for a super administrator and for the business administrator alike. What stops a
 * delegated caller from reaching further is NOT a role test here but the rules of the account itself, which stay where they were: the assignment
 * boundary and the "never SUPER_ADMIN" rule inside UserService.create, and UserRoleService.assertActorMayModifyUser / assertActorMayTakeOverAccount
 * for an existing account. These tests show each entry point refuses a caller without the code before it touches anything else, and lets one who
 * holds it through to those rules.
 */

const SUPER_ADMIN = ADMINISTRATOR_ROLES[0];
const everyUserCode = [ACTION_CODES.CREATE_USER, ACTION_CODES.EDIT_USER, ACTION_CODES.VIEW_USER, ACTION_CODES.RESET_USER_PASSWORD, ACTION_CODES.VIEW_CUSTOMER, ACTION_CODES.EDIT_CUSTOMER];

const principal = (roleNames: string[]): AuthenticatedUser => ({
  sub: 7,
  email: 'someone@example.com',
  roleId: 1,
  roleName: roleNames[0],
  roleIds: [1],
  roleNames,
  type: 'staff',
});

function build(options: { invitation?: { id: number; principalType: string; principalId: number }; codes?: string[] } = {}) {
  const used: string[] = [];
  // Any dependency other than the two stubbed below fails the test if it is called at all.
  const untouchable = new Proxy(
    {},
    {
      get: (_target, property) => () => {
        used.push(String(property));
        throw new Error(`unexpected use of a dependency: ${String(property)}`);
      },
    },
  );
  const iam = { getActionCodesGrantedByPoliciesForRoles: jest.fn().mockResolvedValue(new Set(options.codes ?? everyUserCode)) };
  const invitations = { findOne: jest.fn().mockResolvedValue(options.invitation ?? null) };
  const service = new AccountInvitationService(
    invitations as never, // invitations repository
    untouchable as never, // user rows
    untouchable as never, // data source
    untouchable as never, // config
    untouchable as never, // mail
    untouchable as never, // templates
    untouchable as never, // dispatch
    untouchable as never, // audit
    untouchable as never, // users
    untouchable as never, // user roles
    untouchable as never, // customers
    iam as never,
  );
  return { service, iam, invitations, used };
}

const details = { firstName: 'Sara', lastName: 'Ahmed', email: 'sara@example.com', roleIds: [12] } as InviteStaffDto;
const businessAdmin = principal(['BUSINESS_ADMIN']);
const staffInvitation = { id: 5, principalType: INVITATION_PRINCIPAL.STAFF, principalId: 9 };

describe('AccountInvitationService — staff invitations follow the Users permissions', () => {
  it('refuses to create a staff invitation without CREATE_USER, before touching anything else', async () => {
    const { service, used } = build({ codes: [ACTION_CODES.VIEW_USER, ACTION_CODES.EDIT_USER] });
    await expect(service.inviteStaff(details, businessAdmin)).rejects.toThrow(new ForbiddenException(INVITATION_MESSAGE.MAY_NOT_MANAGE));
    expect(used).toEqual([]);
  });

  it('lets a caller who holds CREATE_USER past the gate — the account rules (assignment boundary, never SUPER_ADMIN) apply next, inside UserService.create', async () => {
    const { service, used } = build();
    // past the permission gate it runs into the first dependency the test does not provide — anything but a refusal proves the gate let it through
    await expect(service.inviteStaff(details, businessAdmin)).rejects.not.toBeInstanceOf(ForbiddenException);
    expect(used).toEqual([]);
  });

  it('a super administrator passes the gate without any permission lookup', async () => {
    const { service, iam } = build({ codes: [] });
    await expect(service.inviteStaff(details, principal([SUPER_ADMIN]))).rejects.not.toBeInstanceOf(ForbiddenException);
    expect(iam.getActionCodesGrantedByPoliciesForRoles).not.toHaveBeenCalled();
  });

  it('refuses to send an invitation to an existing staff account without EDIT_USER and RESET_USER_PASSWORD', async () => {
    const { service, used } = build({ codes: [ACTION_CODES.EDIT_USER] });
    await expect(service.inviteExistingStaff(9, businessAdmin)).rejects.toThrow(new ForbiddenException(INVITATION_MESSAGE.MAY_NOT_ISSUE_STAFF_LINK));
    expect(used).toEqual([]);
  });

  it('refuses to re-send a staff invitation without EDIT_USER and RESET_USER_PASSWORD', async () => {
    const { service, used } = build({ invitation: staffInvitation, codes: [ACTION_CODES.VIEW_USER] });
    await expect(service.resend(5, businessAdmin)).rejects.toThrow(new ForbiddenException(INVITATION_MESSAGE.MAY_NOT_ISSUE_STAFF_LINK));
    expect(used).toEqual([]);
  });

  it('refuses to cancel a staff invitation without EDIT_USER', async () => {
    const { service, used } = build({ invitation: staffInvitation, codes: [ACTION_CODES.VIEW_USER] });
    await expect(service.cancel(5, businessAdmin)).rejects.toThrow(new ForbiddenException(INVITATION_MESSAGE.MAY_NOT_MANAGE));
    expect(used).toEqual([]);
  });

  it('does not list staff invitations without VIEW_USER (nor customer ones without VIEW_CUSTOMER)', async () => {
    const { service, used } = build({ codes: [ACTION_CODES.EDIT_USER] });
    await expect(service.list({ page: 1, limit: 10, principalType: INVITATION_PRINCIPAL.STAFF }, businessAdmin)).rejects.toThrow(
      new ForbiddenException(INVITATION_MESSAGE.MAY_NOT_VIEW),
    );
    expect(used).toEqual([]);
  });

  // The first business administrator's invitation is managed from the Initial setup page by the platform administrator ALONE — not by a business administrator, and not by anyone
  // who merely holds the Users permissions (the setup routes are @Roles(SUPER_ADMIN) as well; this is the same rule held again where the invitation changes).
  describe('the initial business administrator\'s invitation', () => {
    const methods = ['resendForInitialAdministrator', 'cancelForInitialAdministrator', 'reissueForInitialAdministrator'] as const;
    const everyone = [businessAdmin, principal(['MANAGER']), principal(['super_admin']), principal(['BUSINESS_ADMIN', 'MANAGER'])];

    it.each(methods)('%s refuses everyone but a super administrator — whatever permissions they hold — before touching anything', async (method) => {
      for (const who of everyone) {
        const { service, used, iam } = build({ invitation: staffInvitation });
        await expect(service[method](9, who)).rejects.toThrow(new ForbiddenException(INVITATION_MESSAGE.PLATFORM_ADMIN_ONLY));
        expect(used).toEqual([]);
        expect(iam.getActionCodesGrantedByPoliciesForRoles).not.toHaveBeenCalled();
      }
    });

    it('lets a super administrator through to the invitation itself (a missing invitation is a 404, nothing is created)', async () => {
      const { service } = build();
      await expect(service.cancelForInitialAdministrator(9, principal([SUPER_ADMIN]))).rejects.toThrow(new NotFoundException(INVITATION_MESSAGE.NOT_FOUND));
    });

    it('reads nothing for an empty list of accounts', async () => {
      const { service } = build();
      await expect(service.viewsForStaff([])).resolves.toEqual(new Map());
    });
  });

  it('recognises a SUPER_ADMIN by the live role name, exact match (what the invitation list and the account rules key on)', () => {
    const { service } = build();
    const isSuper = (who: AuthenticatedUser) => (service as unknown as { isSuperAdmin(p: AuthenticatedUser): boolean }).isSuperAdmin(who);
    expect(isSuper(principal([SUPER_ADMIN]))).toBe(true);
    expect(isSuper(principal(['MANAGER', SUPER_ADMIN]))).toBe(true);
    expect(isSuper(principal(['super_admin']))).toBe(false);
    expect(isSuper(principal(['BUSINESS_ADMIN']))).toBe(false);
  });
});

// "Create System Administrator" (System Administration → System users): the API always assigns the predefined SYSTEM_ADMIN role; the request cannot name another role except further PLATFORM roles.
// Who may use it is decided BEFORE the role is provisioned or any account exists: a business administrator can neither reach nor use it.
describe('AccountInvitationService.inviteSystemAdministrator', () => {
  const SYSTEM_ADMIN_ROLE = { id: 70, roleName: 'SYSTEM_ADMIN' };
  const ROLE_TABLE = [
    { id: 1, roleName: 'SUPER_ADMIN' },
    SYSTEM_ADMIN_ROLE,
    { id: 4, roleName: 'Billing Manager' }, // a business role
    { id: 5, roleName: 'Platform Auditor' }, // another platform role, known to the scope registry
  ];
  const PLATFORM_IDS = new Set([1, 70, 5]);
  const personDto = { firstName: 'Sara', lastName: 'Haddad', email: 'sara@example.com' };

  const platformAdmin = (roleName: string) => ({ ...principal([roleName]), platformScope: true }) as AuthenticatedUser;

  function buildForSystemAdmin(options: { provisioned?: { state: string; role: { id: number; roleName: string } } | null } = {}) {
    const systemAdmins =
      options.provisioned === null
        ? undefined
        : { ensureSystemAdminRole: jest.fn().mockResolvedValue(options.provisioned ?? { state: 'synced', role: SYSTEM_ADMIN_ROLE, policy: { id: 71 }, grantedCodeCount: 120 }) };
    const dataSource = { getRepository: () => ({ find: jest.fn(async ({ where }: { where: { id: { value: number[] } } }) => ROLE_TABLE.filter((role) => where.id.value.includes(role.id))) }) };
    const rbacScope = { isSystemScopeRoleId: jest.fn(async (id: number) => PLATFORM_IDS.has(id)) };
    const untouchable = new Proxy({}, { get: (_target, property) => () => { throw new Error(`unexpected use of a dependency: ${String(property)}`); } });
    const service = new AccountInvitationService(
      untouchable as never, // invitations repository
      untouchable as never, // user rows
      dataSource as never,
      untouchable as never, // config
      untouchable as never, // mail
      untouchable as never, // templates
      untouchable as never, // dispatch
      untouchable as never, // audit
      untouchable as never, // users
      untouchable as never, // user roles
      untouchable as never, // customers
      untouchable as never, // iam
      rbacScope as never,
      systemAdmins as never,
    );
    // the ordinary staff-invitation path (UserService.create, the token, the e-mail) is not under test: its call is what is observed
    const inviteStaff = jest.spyOn(service, 'inviteStaff').mockResolvedValue({ sent: true, user: { id: 90, firstName: 'Sara', lastName: 'Haddad', email: 'sara@example.com' } } as never);
    return { service, systemAdmins, inviteStaff };
  }

  it.each([
    ['a business administrator', principal(['BUSINESS_ADMIN'])],
    ['a delegated administrator holding every Users permission', principal(['ADMIN'])],
    ['a business user', principal(['Billing Manager'])],
  ])('refuses %s — before the role is provisioned and before any account is created', async (_who, who) => {
    const { service, systemAdmins, inviteStaff } = buildForSystemAdmin();

    await expect(service.inviteSystemAdministrator(personDto as never, who)).rejects.toThrow(new ForbiddenException(INVITATION_MESSAGE.MAY_NOT_MANAGE));

    expect(systemAdmins!.ensureSystemAdminRole).not.toHaveBeenCalled();
    expect(inviteStaff).not.toHaveBeenCalled();
  });

  it.each([
    ['the SUPER_ADMIN', principal([SUPER_ADMIN])],
    ['a SYSTEM_ADMIN', platformAdmin('SYSTEM_ADMIN')],
  ])('%s is let through — the predefined role is verified first and is the account\'s role', async (_who, who) => {
    const { service, systemAdmins, inviteStaff } = buildForSystemAdmin();

    const result = await service.inviteSystemAdministrator(personDto as never, who);

    expect(systemAdmins!.ensureSystemAdminRole).toHaveBeenCalledWith({ actorId: 7 });
    expect(inviteStaff).toHaveBeenCalledWith(expect.objectContaining({ ...personDto, roleIds: [70] }), who);
    expect(result.roleIds).toEqual([70]);
    expect(systemAdmins!.ensureSystemAdminRole.mock.invocationCallOrder[0]).toBeLessThan(inviteStaff.mock.invocationCallOrder[0]);
  });

  it('adds further PLATFORM roles after SYSTEM_ADMIN, once each — and asking for SYSTEM_ADMIN again changes nothing', async () => {
    const { service, inviteStaff } = buildForSystemAdmin();

    const result = await service.inviteSystemAdministrator({ ...personDto, additionalRoleIds: [5, 5, 70] } as never, principal([SUPER_ADMIN]));

    expect(result.roleIds).toEqual([70, 5]);
    expect(inviteStaff).toHaveBeenCalledWith(expect.objectContaining({ roleIds: [70, 5] }), expect.anything());
    // the payload's own field never reaches the account
    expect(inviteStaff.mock.calls[0][0]).not.toHaveProperty('additionalRoleIds');
  });

  it.each([
    ['SUPER_ADMIN', [1]],
    ['a business role', [4]],
    ['a platform role together with a business role', [5, 4]],
  ])('cannot be asked for %s — a payload cannot mint a super administrator or give a platform account business access', async (_what, additionalRoleIds) => {
    const { service, inviteStaff } = buildForSystemAdmin();

    await expect(service.inviteSystemAdministrator({ ...personDto, additionalRoleIds } as never, principal([SUPER_ADMIN]))).rejects.toThrow(new ForbiddenException(INVITATION_MESSAGE.PLATFORM_ROLES_ONLY));
    expect(inviteStaff).not.toHaveBeenCalled();
  });

  it('refuses an additional role that does not exist (400) and creates nothing', async () => {
    const { service, inviteStaff } = buildForSystemAdmin();

    await expect(service.inviteSystemAdministrator({ ...personDto, additionalRoleIds: [999] } as never, principal([SUPER_ADMIN]))).rejects.toThrow(INVITATION_MESSAGE.ADDITIONAL_ROLE_NOT_FOUND);
    expect(inviteStaff).not.toHaveBeenCalled();
  });

  it('is refused (409) — and creates nothing — while a role of that name exists that is not system-managed', async () => {
    const { service, inviteStaff } = buildForSystemAdmin({ provisioned: { state: 'needs-adoption', role: { id: 7, roleName: 'SYSTEM_ADMIN' } } });

    await expect(service.inviteSystemAdministrator(personDto as never, principal([SUPER_ADMIN]))).rejects.toThrow(INVITATION_MESSAGE.SYSTEM_ADMIN_ROLE_UNAVAILABLE);
    expect(inviteStaff).not.toHaveBeenCalled();
  });

  it('is refused (409) when the provisioning is not available at all', async () => {
    const { service, inviteStaff } = buildForSystemAdmin({ provisioned: null });

    await expect(service.inviteSystemAdministrator(personDto as never, principal([SUPER_ADMIN]))).rejects.toThrow(INVITATION_MESSAGE.SYSTEM_ADMIN_ROLE_UNAVAILABLE);
    expect(inviteStaff).not.toHaveBeenCalled();
  });
});
