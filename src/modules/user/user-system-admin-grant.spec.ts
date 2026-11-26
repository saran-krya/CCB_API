import { ForbiddenException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { AuditService } from '../../audit/audit.service';
import { RBAC_SCOPE_MESSAGE } from '../../common/constants/rbac-scope.constants';
import { actorFrom, PLATFORM_ADMIN_SCOPE_MESSAGE, SUPER_ADMIN_ASSIGN_MESSAGE, SUPER_ADMIN_FIXED_MESSAGE, SYSTEM_ACTOR } from '../../common/security/actor';
import { AttributeService } from '../attribute/attribute.service';
import { RbacScopeService } from '../iam/rbac-scope.service';
import { LovService } from '../lov/lov.service';
import { RolePermissionsService } from '../role-permissions/role-permissions.service';
import { RoleService } from '../role/role.service';
import { UserRoleService } from '../user-role/user-role.service';
import { User } from './entities/user.entity';
import { UserService } from './user.service';

/**
 * WHO MAY CREATE A SYSTEM ADMINISTRATOR ACCOUNT — the real UserService.create, which every path that makes an account goes through (Create User, an invitation, the initial setup). The roles
 * of the request are judged BEFORE anything is written (assertMayGrant): a business administrator — or any business role holding CREATE_USER — can never give an account the SYSTEM_ADMIN role,
 * a platform administrator hands out platform roles only (never a business role, never SUPER_ADMIN), the super administrator creates either scope's accounts (never both scopes on one account,
 * never SUPER_ADMIN), and the system (the initial setup, on the super administrator's behalf) is not scoped at all.
 *
 * "Reached the write" is proved with a transaction that fails on purpose: an actor that passes every rule runs into it; one that is refused never gets there.
 */
describe('UserService.create — who may give an account the SYSTEM_ADMIN role', () => {
  const SUPER_ADMIN_ROLE = { id: 1, roleName: 'SUPER_ADMIN' };
  const SYSTEM_ADMIN_ROLE = { id: 2, roleName: 'SYSTEM_ADMIN' };
  const BUSINESS_ADMIN_ROLE = { id: 3, roleName: 'BUSINESS_ADMIN' };
  const BILLING_MANAGER = { id: 4, roleName: 'Billing Manager' }; // a business role
  const PLATFORM_AUDITOR = { id: 5, roleName: 'Platform Auditor' }; // another platform role (scope registry)
  const ROLE_TABLE = [SUPER_ADMIN_ROLE, SYSTEM_ADMIN_ROLE, BUSINESS_ADMIN_ROLE, BILLING_MANAGER, PLATFORM_AUDITOR];
  const PLATFORM_IDS = new Set([SUPER_ADMIN_ROLE.id, SYSTEM_ADMIN_ROLE.id, PLATFORM_AUDITOR.id]);

  const principalOf = (roleName: string, platformScope = false) => ({ sub: 9, roleId: 1, roleName, roleIds: [1], roleNames: [roleName], type: 'staff', ...(platformScope ? { platformScope: true } : {}) });
  const SUPER_ADMIN = actorFrom(principalOf('SUPER_ADMIN') as never);
  const SYSTEM_ADMIN = actorFrom(principalOf('SYSTEM_ADMIN', true) as never);
  const BUSINESS_ADMIN = actorFrom(principalOf('BUSINESS_ADMIN') as never);
  /** A delegated administrator: an ordinary dynamic role that holds CREATE_USER — the permission is not the authority. */
  const DELEGATED_ADMIN = actorFrom(principalOf('ADMIN') as never);

  let service: UserService;
  let usersRepo: { findOne: jest.Mock; manager: { transaction: jest.Mock } };
  let userRoles: { addRolesToUser: jest.Mock };
  let audit: { record: jest.Mock };

  const REACHED_THE_WRITE = 'reached the write';
  const accountWith = (roleIds: number[]) => ({ firstName: 'Sara', lastName: 'Haddad', email: 'sara@example.com', roleIds }) as never;

  beforeEach(async () => {
    usersRepo = { findOne: jest.fn().mockResolvedValue(null), manager: { transaction: jest.fn().mockRejectedValue(new Error(REACHED_THE_WRITE)) } };
    userRoles = { addRolesToUser: jest.fn() };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    const roles = {
      findOne: jest.fn(async (id: number) => {
        const role = ROLE_TABLE.find((candidate) => candidate.id === id);
        if (!role) throw new Error('Role not found');
        return role;
      }),
    };
    const scope = { isSystemScopeRoleId: jest.fn(async (id: number) => PLATFORM_IDS.has(id)), systemRoleIds: jest.fn(async () => new Set(PLATFORM_IDS)) };

    const moduleRef = await Test.createTestingModule({
      providers: [
        UserService,
        { provide: getRepositoryToken(User), useValue: usersRepo },
        { provide: RoleService, useValue: roles },
        { provide: RolePermissionsService, useValue: {} },
        { provide: AttributeService, useValue: { isMandatory: jest.fn().mockResolvedValue(false) } },
        { provide: LovService, useValue: {} },
        { provide: AuditService, useValue: audit },
        { provide: UserRoleService, useValue: userRoles },
        { provide: RbacScopeService, useValue: scope },
      ],
    }).compile();
    service = moduleRef.get(UserService);
  });

  const expectRefused = async (actor: ReturnType<typeof actorFrom>, roleIds: number[], message: string) => {
    await expect(service.create(accountWith(roleIds), actor)).rejects.toThrow(new ForbiddenException(message));
    // refused before anything was written
    expect(usersRepo.manager.transaction).not.toHaveBeenCalled();
    expect(userRoles.addRolesToUser).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  };

  const expectAllowed = async (actor: Parameters<UserService['create']>[1], roleIds: number[]) => {
    await expect(service.create(accountWith(roleIds), actor)).rejects.toThrow(REACHED_THE_WRITE);
    expect(usersRepo.manager.transaction).toHaveBeenCalledTimes(1);
  };

  describe('a business administrator, or any business role — however many Users permissions it holds — cannot create a system administrator', () => {
    it.each([
      ['a BUSINESS_ADMIN', BUSINESS_ADMIN],
      ['a delegated administrator holding CREATE_USER', DELEGATED_ADMIN],
    ])('%s is refused the SYSTEM_ADMIN role', async (_who, actor) => {
      await expectRefused(actor, [SYSTEM_ADMIN_ROLE.id], RBAC_SCOPE_MESSAGE.BUSINESS_ACTOR_SYSTEM_TARGET);
    });

    it.each([
      ['a BUSINESS_ADMIN', BUSINESS_ADMIN],
      ['a delegated administrator holding CREATE_USER', DELEGATED_ADMIN],
    ])('%s is refused any platform role, and any request that mixes a platform role with a business one', async (_who, actor) => {
      await expectRefused(actor, [PLATFORM_AUDITOR.id], RBAC_SCOPE_MESSAGE.BUSINESS_ACTOR_SYSTEM_TARGET);
      usersRepo.manager.transaction.mockClear();
      await expect(service.create(accountWith([SYSTEM_ADMIN_ROLE.id, BILLING_MANAGER.id]), actor)).rejects.toBeInstanceOf(ForbiddenException);
      expect(usersRepo.manager.transaction).not.toHaveBeenCalled();
    });

    it('is refused SUPER_ADMIN too — the owner is never handed out through Create User', async () => {
      await expectRefused(BUSINESS_ADMIN, [SUPER_ADMIN_ROLE.id], SUPER_ADMIN_ASSIGN_MESSAGE);
    });

    it('still creates its OWN, business accounts: a business role passes (the refusal is about the platform role, not the actor)', async () => {
      await expectAllowed(BUSINESS_ADMIN, [BILLING_MANAGER.id]);
    });
  });

  describe('a SYSTEM_ADMIN creates platform administrators only', () => {
    it('may hand out SYSTEM_ADMIN and another platform role', async () => {
      await expectAllowed(SYSTEM_ADMIN, [SYSTEM_ADMIN_ROLE.id]);
      usersRepo.manager.transaction.mockClear();
      await expectAllowed(SYSTEM_ADMIN, [SYSTEM_ADMIN_ROLE.id, PLATFORM_AUDITOR.id]);
    });

    it('is refused a business role — an arbitrary business role cannot be put on a system administrator', async () => {
      await expectRefused(SYSTEM_ADMIN, [BILLING_MANAGER.id], PLATFORM_ADMIN_SCOPE_MESSAGE);
      usersRepo.manager.transaction.mockClear();
      await expectRefused(SYSTEM_ADMIN, [BUSINESS_ADMIN_ROLE.id], PLATFORM_ADMIN_SCOPE_MESSAGE);
    });

    it('is refused a mix of scopes on one account', async () => {
      await expectRefused(SYSTEM_ADMIN, [SYSTEM_ADMIN_ROLE.id, BILLING_MANAGER.id], RBAC_SCOPE_MESSAGE.MIXED_SCOPES);
    });

    it('is refused SUPER_ADMIN — it can never mint a super administrator', async () => {
      await expectRefused(SYSTEM_ADMIN, [SUPER_ADMIN_ROLE.id], SUPER_ADMIN_ASSIGN_MESSAGE);
    });
  });

  describe('the super administrator', () => {
    it('creates a system administrator — and, in the business scope, a business account', async () => {
      await expectAllowed(SUPER_ADMIN, [SYSTEM_ADMIN_ROLE.id]);
      usersRepo.manager.transaction.mockClear();
      await expectAllowed(SUPER_ADMIN, [BILLING_MANAGER.id]);
    });

    it('never puts both scopes on one account', async () => {
      await expectRefused(SUPER_ADMIN, [SYSTEM_ADMIN_ROLE.id, BILLING_MANAGER.id], RBAC_SCOPE_MESSAGE.MIXED_SCOPES);
    });

    it('does not hand out SUPER_ADMIN either — the installation has ONE fixed owner, created at first launch', async () => {
      await expectRefused(SUPER_ADMIN, [SUPER_ADMIN_ROLE.id], SUPER_ADMIN_FIXED_MESSAGE);
    });
  });

  describe('the initial setup (the system, on the super administrator\'s behalf)', () => {
    it('creates the system administrator with the predefined role', async () => {
      await expectAllowed(SYSTEM_ACTOR, [SYSTEM_ADMIN_ROLE.id]);
    });
  });
});
