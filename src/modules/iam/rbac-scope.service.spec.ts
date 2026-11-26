import { ServiceUnavailableException } from '@nestjs/common';
import { RBAC_ENTITY_KIND, RBAC_SCOPE } from '../../common/constants/rbac-scope.constants';
import { RbacScopeService } from './rbac-scope.service';

// THE source of truth for "is this role / policy PLATFORM or BUSINESS" (docs/PLATFORM_RBAC.md). SUPER_ADMIN is platform by its exact name; every other platform role is a row in `rbac_scopes`; a role without
// a row is a business role. The service is tolerant of a database the staged table has not reached (migration 1799200000000-AddRbacScopes): only SUPER_ADMIN and its system policy are then platform, and
// creating a platform role is refused with a 503 that names the migration.
describe('RbacScopeService', () => {
  const SUPER_ADMIN_ROLE = { id: 1, roleName: 'SUPER_ADMIN' };
  const SUPER_ADMIN_POLICY = { id: 100, name: 'SUPER_ADMIN Policy', isSystem: true };
  const missingTable = Object.assign(new Error("Table 'ccb.rbac_scopes' doesn't exist"), { code: 'ER_NO_SUCH_TABLE', errno: 1146 });

  let rows: { entityKind: string; entityId: number; scope: string }[];
  let tableExists: boolean;
  let entries: { find: jest.Mock; findOne: jest.Mock; save: jest.Mock; create: jest.Mock; delete: jest.Mock };
  let roles: { find: jest.Mock };
  let policies: { find: jest.Mock };
  let service: RbacScopeService;

  beforeEach(() => {
    rows = [];
    tableExists = true;
    entries = {
      // answers the query it is asked (`where: { scope: In([...]) }`), like the database — so a row stored under the legacy value is only found when the service asks for it
      find: jest.fn(async ({ where }: { where: { scope: { value: string[] } } }) => {
        if (!tableExists) throw missingTable;
        return rows.filter((row) => where.scope.value.includes(row.scope));
      }),
      findOne: jest.fn(async ({ where }: { where: { entityKind: string; entityId: number } }) => rows.find((row) => row.entityKind === where.entityKind && row.entityId === where.entityId) ?? null),
      save: jest.fn(async (row: { entityKind: string; entityId: number; scope: string }) => {
        rows.push(row);
        return row;
      }),
      create: jest.fn((row: { entityKind: string; entityId: number; scope: string }) => row),
      delete: jest.fn(async () => {
        if (!tableExists) throw missingTable;
      }),
    };
    roles = { find: jest.fn(async () => [SUPER_ADMIN_ROLE]) };
    policies = { find: jest.fn(async () => [SUPER_ADMIN_POLICY]) };
    service = new RbacScopeService(entries as never, roles as never, policies as never);
  });

  describe('what is a platform role / policy', () => {
    it('SUPER_ADMIN and its system policy are platform even before any row exists (matched on the exact name)', async () => {
      const platform = await service.platform();

      expect([...platform.roles]).toEqual([1]);
      expect([...platform.policies]).toEqual([100]);
      expect(platform.installed).toBe(true);
      expect(await service.isSystemScopeRole({ id: 1, roleName: 'SUPER_ADMIN' })).toBe(true);
      expect(await service.scopeOfRole({ id: 1, roleName: 'SUPER_ADMIN' })).toBe(RBAC_SCOPE.SYSTEM);
    });

    it('a role or policy recorded in rbac_scopes is platform; one with no row is business', async () => {
      rows.push({ entityKind: RBAC_ENTITY_KIND.ROLE, entityId: 7, scope: RBAC_SCOPE.SYSTEM }, { entityKind: RBAC_ENTITY_KIND.POLICY, entityId: 9, scope: RBAC_SCOPE.SYSTEM });

      expect(await service.isSystemScopeRoleId(7)).toBe(true);
      expect(await service.isSystemScopePolicyId(9)).toBe(true);
      expect(await service.isSystemScopeRoleId(8)).toBe(false);
      expect(await service.scopeOfRole({ id: 8, roleName: 'Billing Manager' })).toBe(RBAC_SCOPE.BUSINESS);
      expect(await service.scopeOfPolicyId(10)).toBe(RBAC_SCOPE.BUSINESS);
      expect(await service.scopeOfPolicyId(9)).toBe(RBAC_SCOPE.SYSTEM);
    });

    it('a role id is never confused with a policy id: a ROLE row of id 9 does not make policy 9 a platform policy', async () => {
      rows.push({ entityKind: RBAC_ENTITY_KIND.ROLE, entityId: 9, scope: RBAC_SCOPE.SYSTEM });

      expect(await service.isSystemScopeRoleId(9)).toBe(true);
      expect(await service.isSystemScopePolicyId(9)).toBe(false);
    });

    it('does not take a look-alike for SUPER_ADMIN: the database compares names case-insensitively, the service only the EXACT reserved name', async () => {
      roles.find.mockResolvedValue([{ id: 3, roleName: 'super_admin' }]);
      policies.find.mockResolvedValue([{ id: 101, name: 'SUPER_ADMIN Policy', isSystem: false }]);

      const platform = await service.platform();

      expect(platform.roles.has(3)).toBe(false);
      expect(platform.policies.has(101)).toBe(false);
      expect(await service.isSystemScopeRole({ id: 3, roleName: 'super_admin' })).toBe(false);
    });

    it('splits role ids by scope, and says whether any of them is a platform role', async () => {
      rows.push({ entityKind: RBAC_ENTITY_KIND.ROLE, entityId: 7, scope: RBAC_SCOPE.SYSTEM });

      expect(await service.splitRoleIds([1, 7, 8, 8, 9])).toEqual({ platform: [1, 7], business: [8, 9] });
      expect(await service.holdsSystemScopeRole([8, 9])).toBe(false);
      expect(await service.holdsSystemScopeRole([8, 7])).toBe(true);
      expect(await service.holdsSystemScopeRole([])).toBe(false);
    });
  });

  describe('a database the scope table has not reached (the migration is staged and never applied by the application)', () => {
    beforeEach(() => {
      tableExists = false;
    });

    it('still knows SUPER_ADMIN and its policy — exactly how the application behaved before the scopes — and reports the table as not installed', async () => {
      const platform = await service.platform();

      expect(platform.installed).toBe(false);
      expect([...platform.roles]).toEqual([1]);
      expect([...platform.policies]).toEqual([100]);
      expect(await service.isSystemScopeRoleId(7)).toBe(false);
    });

    it('refuses to CREATE a platform role / policy with a 503 that names the staged migration', async () => {
      await expect(service.assertInstalled()).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(service.assertInstalled()).rejects.toThrow(/1799200000000-AddRbacScopes/);
      await expect(service.markSystemScope(RBAC_ENTITY_KIND.ROLE, 7)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(entries.save).not.toHaveBeenCalled();
    });

    it('unmark swallows the missing table (deleting a business role must never fail because of it)', async () => {
      await expect(service.unmark(RBAC_ENTITY_KIND.ROLE, 7)).resolves.toBeUndefined();
    });

    it('ensureProtectedScopes does nothing and never throws', async () => {
      await expect(service.ensureProtectedScopes()).resolves.toBeUndefined();
      expect(entries.save).not.toHaveBeenCalled();
    });

    it('rethrows any OTHER database error instead of silently degrading', async () => {
      entries.find.mockRejectedValue(new Error('connection lost'));

      await expect(service.platform()).rejects.toThrow('connection lost');
    });
  });

  describe('recording a platform role / policy', () => {
    it('a row stored BEFORE the rename (scope "PLATFORM") is still a System role / policy — read-compatibility until the staged migration rewrites it — and a BUSINESS row never is', async () => {
      rows.push(
        { entityKind: RBAC_ENTITY_KIND.ROLE, entityId: 7, scope: 'PLATFORM' },
        { entityKind: RBAC_ENTITY_KIND.POLICY, entityId: 9, scope: 'PLATFORM' },
        { entityKind: RBAC_ENTITY_KIND.ROLE, entityId: 5, scope: RBAC_SCOPE.SYSTEM },
        { entityKind: RBAC_ENTITY_KIND.ROLE, entityId: 8, scope: RBAC_SCOPE.BUSINESS },
      );

      expect(await service.isSystemScopeRoleId(7)).toBe(true); // legacy value
      expect(await service.isSystemScopePolicyId(9)).toBe(true); // legacy value
      expect(await service.isSystemScopeRoleId(5)).toBe(true); // current value
      expect(await service.isSystemScopeRoleId(8)).toBe(false); // a BUSINESS row is not System
      expect(await service.scopeOfRole({ id: 7, roleName: 'Platform Auditor' })).toBe(RBAC_SCOPE.SYSTEM);
      expect(await service.scopeOfPolicyId(9)).toBe(RBAC_SCOPE.SYSTEM);
      expect(await service.holdsSystemScopeRole([7])).toBe(true);
    });

    it('records the System scope under its current name, SYSTEM — never the legacy PLATFORM — and leaves an existing legacy row exactly as it is (no write without a migration)', async () => {
      rows.push({ entityKind: RBAC_ENTITY_KIND.ROLE, entityId: 7, scope: 'PLATFORM' });

      await service.markSystemScope(RBAC_ENTITY_KIND.ROLE, 7); // already a (legacy) System row: nothing is written
      await service.markSystemScope(RBAC_ENTITY_KIND.ROLE, 12); // new: written as SYSTEM

      expect(entries.save).toHaveBeenCalledTimes(1);
      expect(rows.find((row) => row.entityId === 12)!.scope).toBe('SYSTEM');
      expect(rows.find((row) => row.entityId === 7)!.scope).toBe('PLATFORM');
      expect(rows.filter((row) => row.scope === 'PLATFORM')).toHaveLength(1);
    });

    it('markSystemScope writes one SYSTEM row and is idempotent', async () => {
      await service.markSystemScope(RBAC_ENTITY_KIND.ROLE, 7);
      await service.markSystemScope(RBAC_ENTITY_KIND.ROLE, 7);

      expect(entries.save).toHaveBeenCalledTimes(1);
      expect(entries.save).toHaveBeenCalledWith({ entityKind: RBAC_ENTITY_KIND.ROLE, entityId: 7, scope: RBAC_SCOPE.SYSTEM });
      expect(await service.isSystemScopeRoleId(7)).toBe(true);
    });

    it('works inside the caller\'s transaction: it reads and writes through the given manager, and that read sees the new row at once (no stale cache)', async () => {
      const txEntries ={ find: jest.fn(async ({ where }: { where: { scope: { value: string[] } } }) => rows.filter((row) => where.scope.value.includes(row.scope))), findOne: entries.findOne, save: entries.save, create: entries.create, delete: entries.delete };
      const manager = {
        getRepository: (entity: { name?: string }) => {
          if (entity?.name === 'RbacScopeEntry') return txEntries;
          if (entity?.name === 'Role') return roles;
          return policies;
        },
      };

      await service.markSystemScope(RBAC_ENTITY_KIND.ROLE, 12, manager as never);

      expect(txEntries.find).toHaveBeenCalled();
      expect(entries.save).toHaveBeenCalledWith({ entityKind: RBAC_ENTITY_KIND.ROLE, entityId: 12, scope: RBAC_SCOPE.SYSTEM });
      expect(await service.isSystemScopeRoleId(12, manager as never)).toBe(true);
    });

    it('ensureProtectedScopes records SUPER_ADMIN and its system policy as SYSTEM rows (boot), once', async () => {
      await service.ensureProtectedScopes();
      await service.ensureProtectedScopes();

      expect(rows).toEqual([
        { entityKind: RBAC_ENTITY_KIND.ROLE, entityId: 1, scope: RBAC_SCOPE.SYSTEM },
        { entityKind: RBAC_ENTITY_KIND.POLICY, entityId: 100, scope: RBAC_SCOPE.SYSTEM },
      ]);
    });

    it('ensureProtectedScopes never throws, even when the database fails', async () => {
      roles.find.mockRejectedValue(new Error('boom'));

      await expect(service.ensureProtectedScopes()).resolves.toBeUndefined();
    });

    it('unmark forgets the row of a deleted role', async () => {
      await service.unmark(RBAC_ENTITY_KIND.ROLE, 7);

      expect(entries.delete).toHaveBeenCalledWith({ entityKind: RBAC_ENTITY_KIND.ROLE, entityId: 7 });
    });
  });

  describe('caching', () => {
    it('reads the platform sets once and reuses them until invalidated (the table is tiny and changes only when a platform role / policy is created or deleted)', async () => {
      await service.platform();
      await service.platform();
      expect(entries.find).toHaveBeenCalledTimes(1);

      service.invalidate();
      await service.platform();
      expect(entries.find).toHaveBeenCalledTimes(2);
    });

    it('a write invalidates the cache, so the next read sees it', async () => {
      expect(await service.isSystemScopeRoleId(7)).toBe(false);
      await service.markSystemScope(RBAC_ENTITY_KIND.ROLE, 7);
      expect(await service.isSystemScopeRoleId(7)).toBe(true);
    });
  });
});
