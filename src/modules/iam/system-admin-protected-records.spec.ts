import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { actorFrom } from '../../common/security/actor';
import { Action } from '../actions/entities/action.entity';
import { Role } from '../role/entities/role.entity';
import { RoleService } from '../role/role.service';
import { IamService } from './iam.service';
import { PolicyAccessService } from './policy-access.service';
import { Policy } from './entities/policy.entity';
import { PolicyStatement } from './entities/policy-statement.entity';
import { Resource } from './entities/resource.entity';
import { RolePolicy } from './entities/role-policy.entity';
import { RoleInlinePolicy } from './entities/role-inline-policy.entity';
import { UserInlinePolicy } from './entities/user-inline-policy.entity';

/**
 * THE PROTECTED SYSTEM ADMINISTRATOR RECORDS — the predefined SYSTEM_ADMIN role and its ONE system-managed policy ("SYSTEM_ADMIN Policy") cannot be modified, deleted, re-attached or
 * detached by the people they serve (a SYSTEM_ADMIN), nor by the business (a BUSINESS_ADMIN, a delegated administrator). Each rule is asked of the REAL service that enforces it:
 *   - IamService      — the ABSOLUTE rules, which no caller escapes (the super administrator included): a system-managed policy is never edited or deleted, nothing is attached to or
 *                       detached from a system-managed role;
 *   - PolicyAccessService — the rules that depend on WHO asks: a platform-only administrator is refused on the protected records, a business actor does not even find them;
 *   - RoleService     — the role's own record: reserved name, never deleted, edited by a super administrator alone.
 * A fixed set of collaborators stands in for the database; nothing else is substituted.
 */
describe('the protected SYSTEM_ADMIN role and policy', () => {
  const SYSTEM_ROLE = 2;
  const BUSINESS_ROLE = 3;
  const CUSTOM_ROLE = 4;
  const SYSTEM_POLICY = 102;
  const CUSTOM_SYSTEM_POLICY = 104; // an ordinary policy of the System scope
  const CUSTOM_POLICY = 105; // an ordinary policy of the Business scope
  const roleRows = [
    { id: 1, roleName: 'SUPER_ADMIN' },
    { id: SYSTEM_ROLE, roleName: 'SYSTEM_ADMIN' },
    { id: BUSINESS_ROLE, roleName: 'BUSINESS_ADMIN' },
    { id: CUSTOM_ROLE, roleName: 'Billing Manager' },
  ];
  const systemRoleIds = new Set([1, SYSTEM_ROLE]);
  const systemPolicyIds = new Set([SYSTEM_POLICY, CUSTOM_SYSTEM_POLICY]);

  const principalOf = (roleName: string, platformScope = false) => ({ sub: 9, roleId: 1, roleName, roleIds: [1], roleNames: [roleName], type: 'staff', ...(platformScope ? { platformScope: true } : {}) });
  const SUPER_ADMIN = actorFrom(principalOf('SUPER_ADMIN') as never);
  const SYSTEM_ADMIN = actorFrom(principalOf('SYSTEM_ADMIN', true) as never);
  const BUSINESS_ADMIN = actorFrom(principalOf('BUSINESS_ADMIN') as never);
  const DELEGATED_ADMIN = actorFrom(principalOf('ADMIN') as never);

  let iam: IamService;
  let access: PolicyAccessService;
  let roleService: RoleService;
  let policiesRepo: { findOne: jest.Mock };
  let rolePoliciesRepo: { findOne: jest.Mock; save: jest.Mock; create: jest.Mock; remove: jest.Mock; find: jest.Mock };
  let statementsRepo: { find: jest.Mock; delete: jest.Mock; save: jest.Mock };
  let rolesRepo: { findOne: jest.Mock; find: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let userRoleService: { getUsersByRoleId: jest.Mock };
  let audit: { record: jest.Mock };

  beforeEach(async () => {
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    dataSource = { transaction: jest.fn() };
    policiesRepo = {
      findOne: jest.fn(async ({ where }: { where: { id?: number } }) =>
        where.id === SYSTEM_POLICY
          ? { id: SYSTEM_POLICY, name: 'SYSTEM_ADMIN Policy', isSystem: true }
          : where.id === CUSTOM_POLICY || where.id === CUSTOM_SYSTEM_POLICY
            ? { id: where.id, name: 'Readers', isSystem: false }
            : null,
      ),
    };
    rolePoliciesRepo = {
      findOne: jest.fn(async ({ where }: { where: { roleId: number; policyId: number } }) => (where.roleId === SYSTEM_ROLE && where.policyId === SYSTEM_POLICY ? { roleId: SYSTEM_ROLE, policyId: SYSTEM_POLICY } : null)),
      save: jest.fn(),
      create: jest.fn((data) => data),
      remove: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
    };
    statementsRepo = { find: jest.fn().mockResolvedValue([]), delete: jest.fn(), save: jest.fn() };
    rolesRepo = {
      findOne: jest.fn(async ({ where }: { where: { id: number } }) => roleRows.find((role) => role.id === where.id) ?? null),
      find: jest.fn().mockResolvedValue(roleRows),
    };
    userRoleService = { getUsersByRoleId: jest.fn().mockResolvedValue([]) };

    const moduleRef = await Test.createTestingModule({
      providers: [
        IamService,
        { provide: getRepositoryToken(Resource), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: getRepositoryToken(Policy), useValue: policiesRepo },
        { provide: getRepositoryToken(PolicyStatement), useValue: statementsRepo },
        { provide: getRepositoryToken(RolePolicy), useValue: rolePoliciesRepo },
        { provide: getRepositoryToken(UserInlinePolicy), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: getRepositoryToken(RoleInlinePolicy), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: getRepositoryToken(Role), useValue: rolesRepo },
        { provide: getRepositoryToken(Action), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: DataSource, useValue: dataSource },
        { provide: AuditService, useValue: audit },
      ],
    }).compile();
    iam = moduleRef.get(IamService);

    const scope = {
      isSystemScopeRole: jest.fn(async (role: { id: number }) => systemRoleIds.has(role.id)),
      isSystemScopeRoleId: jest.fn(async (id: number) => systemRoleIds.has(id)),
      isSystemScopePolicyId: jest.fn(async (id: number) => systemPolicyIds.has(id)),
      systemRoleIds: jest.fn(async () => new Set(systemRoleIds)),
    };
    const iamFacts = {
      isOwnerPolicyId: async () => false,
      getRolesForPolicy: async (policyId: number) => (policyId === SYSTEM_POLICY ? [roleRows.find((role) => role.id === SYSTEM_ROLE)] : []),
      getPolicyActionCodes: async () => [],
    };
    const boundary = { assertCodesWithinScope: jest.fn().mockResolvedValue(undefined) };
    access = new PolicyAccessService(iamFacts as never, boundary as never, rolesRepo as never, scope as never);
    roleService = new RoleService(rolesRepo as never, {} as never, audit as never, userRoleService as never, dataSource as never, {} as never, scope as never);
  });

  // ── the policy ───────────────────────────────────────────────────────────────────────────────
  describe('"SYSTEM_ADMIN Policy" — system-managed', () => {
    it('can never be edited — whoever calls — and nothing is written', async () => {
      await expect(iam.updatePolicy(SYSTEM_POLICY, { name: 'Renamed', description: 'x', statements: [] } as never, 9)).rejects.toThrow(new ForbiddenException('This policy is system-managed and cannot be edited.'));
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(statementsRepo.delete).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('can never be deleted — whoever calls — and nothing is written', async () => {
      await expect(iam.removePolicy(SYSTEM_POLICY, 9)).rejects.toThrow(new ForbiddenException('This policy is system-managed and cannot be deleted.'));
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('a SYSTEM_ADMIN is refused when it tries to change the policy that gives it its permissions', async () => {
      await expect(access.assertMayChangePolicy(SYSTEM_ADMIN, SYSTEM_POLICY, 'edit this policy')).rejects.toBeInstanceOf(ForbiddenException);
      await expect(access.assertMayChangePolicy(SYSTEM_ADMIN, SYSTEM_POLICY, 'delete this policy')).rejects.toThrow(/attached to a system-managed role/);
    });

    it('a BUSINESS_ADMIN, or any delegated business role, does not even find it — a 404, not a refusal that confirms it exists', async () => {
      for (const actor of [BUSINESS_ADMIN, DELEGATED_ADMIN]) {
        await expect(access.assertMayChangePolicy(actor, SYSTEM_POLICY, 'edit this policy')).rejects.toBeInstanceOf(NotFoundException);
        await expect(access.assertMayChangePolicy(actor, SYSTEM_POLICY, 'delete this policy')).rejects.toBeInstanceOf(NotFoundException);
      }
    });

    it('the super administrator passes the actor-level check — and is stopped by the absolute rule above, which no caller escapes', async () => {
      await expect(access.assertMayChangePolicy(SUPER_ADMIN, SYSTEM_POLICY, 'edit this policy')).resolves.toBeUndefined();
      await expect(iam.updatePolicy(SYSTEM_POLICY, { name: 'x', description: 'x', statements: [] } as never, 9)).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // ── the role ─────────────────────────────────────────────────────────────────────────────────
  describe('the SYSTEM_ADMIN role — protected', () => {
    it('nothing is ever attached to it — not even an ordinary, harmless policy — and nothing is written', async () => {
      await expect(iam.attachPolicyToRole(SYSTEM_ROLE, CUSTOM_POLICY, 9)).rejects.toThrow(/SYSTEM_ADMIN is a system-managed role/);
      expect(rolePoliciesRepo.save).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('its system policy is never detached — nothing is removed', async () => {
      await expect(iam.detachPolicyFromRole(SYSTEM_ROLE, SYSTEM_POLICY, 9)).rejects.toThrow(/Cannot detach a policy from SYSTEM_ADMIN/);
      expect(rolePoliciesRepo.remove).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('a SYSTEM_ADMIN is refused when it tries to attach or detach a policy on its own role', async () => {
      await expect(access.assertMayChangeRolePolicies(SYSTEM_ADMIN, SYSTEM_ROLE, CUSTOM_SYSTEM_POLICY, 'attach this policy')).rejects.toThrow(/system-managed role/);
      await expect(access.assertMayChangeRolePolicies(SYSTEM_ADMIN, SYSTEM_ROLE, SYSTEM_POLICY, 'detach this policy')).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('a BUSINESS_ADMIN, or any delegated business role, does not find the role at all (404)', async () => {
      for (const actor of [BUSINESS_ADMIN, DELEGATED_ADMIN]) {
        await expect(access.assertMayChangeRolePolicies(actor, SYSTEM_ROLE, CUSTOM_POLICY, 'attach this policy')).rejects.toBeInstanceOf(NotFoundException);
        await expect(access.loadRoleFor(actor, SYSTEM_ROLE)).rejects.toBeInstanceOf(NotFoundException);
      }
    });

    it('a SYSTEM_ADMIN cannot edit the role record — only a super administrator may — and nothing is saved', async () => {
      await expect(roleService.update(SYSTEM_ROLE, { roleDescription: 'Everything' } as never, SYSTEM_ADMIN)).rejects.toThrow(
        new ForbiddenException('SYSTEM_ADMIN is a system-managed role — only a super administrator (SUPER_ADMIN) can edit it.'),
      );
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('a BUSINESS_ADMIN, or any delegated business role, cannot find the role to edit it (404)', async () => {
      for (const actor of [BUSINESS_ADMIN, DELEGATED_ADMIN]) {
        await expect(roleService.update(SYSTEM_ROLE, { roleDescription: 'x' } as never, actor)).rejects.toBeInstanceOf(NotFoundException);
      }
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('even the super administrator cannot rename it — the name is relied on by every guard', async () => {
      await expect(roleService.update(SYSTEM_ROLE, { roleName: 'PLATFORM_OWNER' } as never, SUPER_ADMIN)).rejects.toBeInstanceOf(ConflictException);
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('nobody can delete it — the super administrator included — and no assignment or workflow lookup even runs', async () => {
      for (const actor of [SYSTEM_ADMIN, SUPER_ADMIN]) {
        await expect(roleService.remove(SYSTEM_ROLE, 9, actor)).rejects.toThrow(new ConflictException('SYSTEM_ADMIN is a system-managed role and cannot be deleted.'));
      }
      for (const actor of [BUSINESS_ADMIN, DELEGATED_ADMIN]) {
        await expect(roleService.remove(SYSTEM_ROLE, 9, actor)).rejects.toBeInstanceOf(NotFoundException);
      }
      expect(userRoleService.getUsersByRoleId).not.toHaveBeenCalled();
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('no role can be created, or renamed, into the name — the predefined roles are provisioned, never made through the Roles page', async () => {
      await expect(roleService.create({ roleName: 'system_admin' } as never, 9, SUPER_ADMIN)).rejects.toThrow(/reserved system role name/);
      await expect(roleService.create({ roleName: 'SYSTEM_ADMIN' } as never, 9, SYSTEM_ADMIN)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(roleService.update(CUSTOM_ROLE, { roleName: 'SYSTEM_ADMIN' } as never, BUSINESS_ADMIN)).rejects.toBeInstanceOf(ForbiddenException);
    });
  });
});
