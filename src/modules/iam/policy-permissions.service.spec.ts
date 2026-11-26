import { NotFoundException } from '@nestjs/common';
import { PolicyPermissionsService } from './policy-permissions.service';
import { summarizeAccess } from './action-presentation';

// The Policy details > Permissions tab: the resources a policy covers, and the actions it grants on one — searched, sorted and paged by the API.
describe('PolicyPermissionsService', () => {
  let service: PolicyPermissionsService;
  let policiesRepo: { exist: jest.Mock };
  let statementsRepo: { find: jest.Mock; findOne: jest.Mock };
  let iam: { findAllResourcesWithActions: jest.Mock };

  const action = (code: string, name: string, accessLevel: 'read' | 'write' | 'permissions') => ({
    code,
    name,
    description: null,
    accessLevel,
    accessLevelLabel: { read: 'Read', write: 'Write', permissions: 'Manage access' }[accessLevel],
    accessLevelOrder: { read: 1, write: 2, permissions: 3 }[accessLevel],
    displayLabel: name,
  });

  // The catalogue: Users (read+write), Tariffs (read+write), Reports (read only) and Audit logs (read only; never granted by the policy below).
  const catalog = [
    { id: 1, code: 'USERS', name: 'Users', availableActions: [action('USER_VIEW', 'View Users', 'read'), action('USER_EDIT', 'Edit Users', 'write')] },
    { id: 2, code: 'TARIFFS', name: 'Tariffs', availableActions: [action('TARIFF_VIEW', 'View Tariffs', 'read'), action('TARIFF_APPROVE', 'Approve Tariffs', 'write'), action('TARIFF_MANAGE_APPROVERS', 'Manage Tariff Approvers', 'permissions')] },
    { id: 3, code: 'REPORTS', name: 'Reports', availableActions: [action('REPORT_VIEW', 'View Reports', 'read')] },
    { id: 4, code: 'AUDIT', name: 'Audit logs', availableActions: [action('AUDIT_VIEW', 'View Audit Logs', 'read')] },
  ];

  // What the policy grants: everything on Reports, Read on Users, Read + Write (not the approver management) on Tariffs.
  const statements = [
    { id: 11, policyId: 5, resourceId: 3, resource: catalog[2], actions: ['REPORT_VIEW'] },
    { id: 12, policyId: 5, resourceId: 1, resource: catalog[0], actions: ['USER_VIEW'] },
    { id: 13, policyId: 5, resourceId: 2, resource: catalog[1], actions: ['TARIFF_VIEW', 'TARIFF_APPROVE'] },
  ];

  const resourceQuery = (over: Record<string, unknown> = {}) => ({ page: 1, limit: 10, sortBy: 'resource', sortOrder: 'ASC', includeRemaining: false, ...over }) as any;
  const actionQuery = (over: Record<string, unknown> = {}) => ({ page: 1, limit: 10, sortBy: 'action', sortOrder: 'ASC', ...over }) as any;

  beforeEach(() => {
    policiesRepo = { exist: jest.fn().mockResolvedValue(true) };
    statementsRepo = {
      find: jest.fn().mockResolvedValue(statements),
      findOne: jest.fn(async ({ where }: { where: { resourceId: number } }) => statements.find((s) => s.resourceId === where.resourceId) ?? null),
    };
    iam = { findAllResourcesWithActions: jest.fn().mockResolvedValue(catalog) };
    service = new PolicyPermissionsService(policiesRepo as any, statementsRepo as any, iam as any);
  });

  describe('listResources', () => {
    it('404s for a policy that does not exist', async () => {
      policiesRepo.exist.mockResolvedValue(false);
      await expect(service.listResources(99, resourceQuery())).rejects.toBeInstanceOf(NotFoundException);
    });

    it('lists the resources the policy covers with what it grants on each, sorted by name', async () => {
      const result = await service.listResources(5, resourceQuery());
      expect(result.items.map((row) => [row.name, row.granted, row.grantedActionCount, row.access])).toEqual([
        ['Reports', true, 1, { kind: 'full', levels: [] }],
        ['Tariffs', true, 2, { kind: 'limited', levels: ['Read', 'Write'] }],
        ['Users', true, 1, { kind: 'limited', levels: ['Read'] }],
      ]);
      expect(result.pagination).toEqual({ page: 1, limit: 10, total: 3, totalPages: 1 });
      expect(result.meta).toEqual({ grantedCount: 3, totalCount: 4, remainingCount: 1 });
    });

    it('adds the remaining catalogue resources only when asked, each reading "none"', async () => {
      const result = await service.listResources(5, resourceQuery({ includeRemaining: true }));
      expect(result.items.map((row) => row.name)).toEqual(['Audit logs', 'Reports', 'Tariffs', 'Users']);
      expect(result.items[0]).toMatchObject({ granted: false, grantedActionCount: 0, access: { kind: 'none', levels: [] } });
      expect(result.pagination.total).toBe(4);
      // the counts the toggle and heading show do not depend on the toggle
      expect(result.meta).toEqual({ grantedCount: 3, totalCount: 4, remainingCount: 1 });
    });

    it('sorts by name (either way), access level (none < limited < full) or scope (granted first)', async () => {
      const desc = await service.listResources(5, resourceQuery({ sortOrder: 'DESC' }));
      expect(desc.items.map((row) => row.name)).toEqual(['Users', 'Tariffs', 'Reports']);

      const byAccess = await service.listResources(5, resourceQuery({ includeRemaining: true, sortBy: 'accessLevel' }));
      expect(byAccess.items.map((row) => [row.name, row.access.kind])).toEqual([
        ['Audit logs', 'none'],
        ['Users', 'limited'],
        ['Tariffs', 'limited'],
        ['Reports', 'full'],
      ]);

      const byScope = await service.listResources(5, resourceQuery({ includeRemaining: true, sortBy: 'scope' }));
      expect(byScope.items.map((row) => row.granted)).toEqual([true, true, true, false]);
      const byScopeDesc = await service.listResources(5, resourceQuery({ includeRemaining: true, sortBy: 'scope', sortOrder: 'DESC' }));
      expect(byScopeDesc.items[0].granted).toBe(false);
    });

    it('searches the resource name, its code, or the code of an action granted on it — every word', async () => {
      expect((await service.listResources(5, resourceQuery({ search: 'tariff' }))).items.map((row) => row.name)).toEqual(['Tariffs']);
      expect((await service.listResources(5, resourceQuery({ search: 'user_view' }))).items.map((row) => row.name)).toEqual(['Users']);
      expect((await service.listResources(5, resourceQuery({ search: 'tariffs approve' }))).items.map((row) => row.name)).toEqual(['Tariffs']);
      expect((await service.listResources(5, resourceQuery({ search: 'tariffs users' }))).items).toEqual([]);
      // a code the policy does NOT grant is not a match, and a remaining row only matches by name / code
      expect((await service.listResources(5, resourceQuery({ search: 'tariff_manage_approvers' }))).items).toEqual([]);
      expect((await service.listResources(5, resourceQuery({ search: 'audit', includeRemaining: true }))).items.map((row) => row.name)).toEqual(['Audit logs']);
      expect((await service.listResources(5, resourceQuery({ search: 'audit' }))).items).toEqual([]);
    });

    it('treats % and _ in the search as the characters they are', async () => {
      expect((await service.listResources(5, resourceQuery({ search: '%' }))).items).toEqual([]);
      expect((await service.listResources(5, resourceQuery({ search: 'USER_VIEW' }))).items).toHaveLength(1);
    });

    it('pages the result and reports the total of the whole filtered list', async () => {
      const second = await service.listResources(5, resourceQuery({ limit: 2, page: 2 }));
      expect(second.items.map((row) => row.name)).toEqual(['Users']);
      expect(second.pagination).toEqual({ page: 2, limit: 2, total: 3, totalPages: 2 });
    });

    it('still lists the policy\'s own resources when the catalogue is unavailable', async () => {
      iam.findAllResourcesWithActions.mockResolvedValue([]);
      const result = await service.listResources(5, resourceQuery());
      expect(result.items).toHaveLength(3);
      expect(result.meta.totalCount).toBe(3);
    });
  });

  describe('listActions', () => {
    it('404s for a policy that does not exist, and for a resource the policy does not grant', async () => {
      policiesRepo.exist.mockResolvedValue(false);
      await expect(service.listActions(99, 2, actionQuery())).rejects.toBeInstanceOf(NotFoundException);
      policiesRepo.exist.mockResolvedValue(true);
      await expect(service.listActions(5, 4, actionQuery())).rejects.toBeInstanceOf(NotFoundException);
    });

    it('lists only the actions the policy grants on that resource, with their names and access levels', async () => {
      const result = await service.listActions(5, 2, actionQuery());
      expect(result.items).toEqual([
        { code: 'TARIFF_APPROVE', name: 'Approve Tariffs', accessLevel: 'write', accessLevelLabel: 'Write' },
        { code: 'TARIFF_VIEW', name: 'View Tariffs', accessLevel: 'read', accessLevelLabel: 'Read' },
      ]);
      expect(result.meta).toEqual({ resource: { id: 2, name: 'Tariffs', code: 'TARIFFS' }, totalActions: 2 });
    });

    it('sorts by action name, code or access level (Read, Write, Manage access), in either direction', async () => {
      const byCodeDesc = await service.listActions(5, 2, actionQuery({ sortBy: 'code', sortOrder: 'DESC' }));
      expect(byCodeDesc.items.map((row) => row.code)).toEqual(['TARIFF_VIEW', 'TARIFF_APPROVE']);
      const byLevel = await service.listActions(5, 2, actionQuery({ sortBy: 'accessLevel' }));
      expect(byLevel.items.map((row) => row.accessLevelLabel)).toEqual(['Read', 'Write']);
      const byLevelDesc = await service.listActions(5, 2, actionQuery({ sortBy: 'accessLevel', sortOrder: 'DESC' }));
      expect(byLevelDesc.items.map((row) => row.accessLevelLabel)).toEqual(['Write', 'Read']);
    });

    it('searches the action name, its code or its access level; the total of granted actions does not change with the search', async () => {
      expect((await service.listActions(5, 2, actionQuery({ search: 'approve' }))).items.map((row) => row.code)).toEqual(['TARIFF_APPROVE']);
      expect((await service.listActions(5, 2, actionQuery({ search: 'tariff_view' }))).items.map((row) => row.code)).toEqual(['TARIFF_VIEW']);
      expect((await service.listActions(5, 2, actionQuery({ search: 'write' }))).items.map((row) => row.code)).toEqual(['TARIFF_APPROVE']);
      const none = await service.listActions(5, 2, actionQuery({ search: 'nothing here' }));
      expect(none.items).toEqual([]);
      expect(none.meta.totalActions).toBe(2);
    });

    it('shows a granted code the catalogue no longer has by its code, after the ones it does have when sorted by level', async () => {
      statementsRepo.findOne.mockResolvedValue({ id: 14, policyId: 5, resourceId: 1, resource: catalog[0], actions: ['USER_VIEW', 'USER_RETIRED', 'USER_VIEW'] });
      const result = await service.listActions(5, 1, actionQuery({ sortBy: 'accessLevel' }));
      expect(result.items).toEqual([
        { code: 'USER_VIEW', name: 'View Users', accessLevel: 'read', accessLevelLabel: 'Read' },
        { code: 'USER_RETIRED', name: 'USER_RETIRED', accessLevel: null, accessLevelLabel: null },
      ]);
      expect(result.meta.totalActions).toBe(2);
    });

    it('pages the actions', async () => {
      const second = await service.listActions(5, 2, actionQuery({ limit: 1, page: 2 }));
      expect(second.items.map((row) => row.code)).toEqual(['TARIFF_VIEW']);
      expect(second.pagination).toEqual({ page: 2, limit: 1, total: 2, totalPages: 2 });
    });
  });
});

describe('summarizeAccess', () => {
  const available = [
    { code: 'A_VIEW', accessLevelLabel: 'Read', accessLevelOrder: 1 },
    { code: 'A_EDIT', accessLevelLabel: 'Write', accessLevelOrder: 2 },
    { code: 'A_MANAGE_PERMISSIONS', accessLevelLabel: 'Manage access', accessLevelOrder: 3 },
  ];

  it('is none for nothing granted, full when every available action is granted, limited (with its levels in order) otherwise', () => {
    expect(summarizeAccess([], available)).toEqual({ kind: 'none', levels: [] });
    expect(summarizeAccess(['A_MANAGE_PERMISSIONS', 'A_VIEW', 'A_EDIT'], available)).toEqual({ kind: 'full', levels: [] });
    expect(summarizeAccess(['A_EDIT', 'A_VIEW'], available)).toEqual({ kind: 'limited', levels: ['Read', 'Write'] });
    expect(summarizeAccess(['A_MANAGE_PERMISSIONS'], available)).toEqual({ kind: 'limited', levels: ['Manage access'] });
  });

  it('never says "full" for a resource that offers nothing, and a retired code adds no level', () => {
    expect(summarizeAccess(['GONE'], [])).toEqual({ kind: 'limited', levels: [] });
    expect(summarizeAccess(['GONE', 'A_VIEW'], available)).toEqual({ kind: 'limited', levels: ['Read'] });
  });
});
