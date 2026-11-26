import { NotFoundException } from '@nestjs/common';
import { IamService } from './iam.service';

// The Role Details attached-policies table: searched, type-filtered, sorted and paged by the API, with
// the type label read from the persisted isSystem flag (never guessed from the policy's name).
describe('IamService.getPoliciesForRolePage', () => {
  let service: IamService;
  let rolesRepo: { exist: jest.Mock };
  let inlineRepo: { find: jest.Mock };
  let andWhereCalls: { sql: string; params?: Record<string, unknown> }[];
  let orderByCalls: { column: string; order?: string }[];
  let addOrderByCalls: { column: string; order?: string }[];
  let items: any[];
  let attachedCounts: { policyId: string; count: string }[];

  beforeEach(() => {
    andWhereCalls = [];
    orderByCalls = [];
    addOrderByCalls = [];
    items = [];
    attachedCounts = [];
    rolesRepo = { exist: jest.fn().mockResolvedValue(true) };
    inlineRepo = { find: jest.fn().mockResolvedValue([]) };

    const qb: any = {
      innerJoin: () => qb,
      addSelect: () => qb,
      andWhere: (sql: string, params?: Record<string, unknown>) => {
        andWhereCalls.push({ sql, params });
        return qb;
      },
      orderBy: (column: string, order?: string) => {
        orderByCalls.push({ column, order });
        return qb;
      },
      addOrderBy: (column: string, order?: string) => {
        addOrderByCalls.push({ column, order });
        return qb;
      },
      skip: () => qb,
      take: () => qb,
      getManyAndCount: async () => [items, items.length],
      getMany: async () => items,
      select: () => qb,
      groupBy: () => qb,
      getRawMany: async () => attachedCounts,
    };

    service = new IamService(
      {} as any,
      { createQueryBuilder: () => qb } as any, // policies
      {} as any,
      { createQueryBuilder: () => qb } as any, // rolePolicies (the attached-count grouping)
      rolesRepo as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      inlineRepo as any, // roleInlinePolicies — only read for a BUSINESS_ADMIN viewer
    );
  });

  // Inline policies are the BUSINESS administrator's (RoleInlinePolicyController is @Roles(BUSINESS_ADMIN)): it is the only viewer that sees or reads them.
  const administrator = { roleName: 'BUSINESS_ADMIN', roleNames: ['BUSINESS_ADMIN'] };
  // a platform-ONLY administrator (System Administration); the SUPER_ADMIN, the cross-scope owner, is checked on its own below
  const platformAdministrator = { roleName: 'SYSTEM_ADMIN', roleNames: ['SYSTEM_ADMIN'] };
  const owner = { roleName: 'SUPER_ADMIN', roleNames: ['SUPER_ADMIN'] };
  const businessUser = { roleName: 'FINANCE', roleNames: ['FINANCE'] };

  const q = (over: Record<string, unknown> = {}) => ({ page: 1, limit: 10, sortBy: 'name', sortOrder: 'ASC', ...over }) as any;

  it('404s for a role that does not exist', async () => {
    rolesRepo.exist.mockResolvedValue(false);
    await expect(service.getPoliciesForRolePage(99, q())).rejects.toBeInstanceOf(NotFoundException);
  });

  it('searches the name or description, and filters by type through the persisted flag', async () => {
    await service.getPoliciesForRolePage(1, q({ search: ' audit ', type: 'system' }));
    expect(andWhereCalls[0].sql).toContain('policy.name LIKE :w0');
    expect(andWhereCalls[0].params).toEqual({ w0: '%audit%' });
    expect(andWhereCalls[1]).toEqual({ sql: 'policy.isSystem = :isSystem', params: { isSystem: true } });

    andWhereCalls.length = 0;
    await service.getPoliciesForRolePage(1, q({ type: 'custom' }));
    expect(andWhereCalls[0].params).toEqual({ isSystem: false });
  });

  it('sorts by name, type (the flag) or attached entities (an alias), with a name tie-break', async () => {
    await service.getPoliciesForRolePage(1, q({ sortBy: 'attachedEntities', sortOrder: 'DESC' }));
    expect(orderByCalls[0]).toEqual({ column: 'attached_entities', order: 'DESC' });
    expect(addOrderByCalls[0]).toEqual({ column: 'policy.name', order: 'ASC' });

    orderByCalls.length = 0;
    await service.getPoliciesForRolePage(1, q({ sortBy: 'type' }));
    expect(orderByCalls[0].column).toBe('policy.isSystem');

    orderByCalls.length = 0;
    addOrderByCalls.length = 0;
    await service.getPoliciesForRolePage(1, q());
    expect(orderByCalls[0].column).toBe('policy.name');
    expect(addOrderByCalls).toHaveLength(0);
  });

  it('labels each row from the isSystem flag and carries the attached-role count', async () => {
    items = [
      { id: 1, name: 'Renamed system policy', description: null, isSystem: true },
      { id: 2, name: 'SUPER_ADMIN Policy', description: 'x', isSystem: false },
    ];
    attachedCounts = [{ policyId: '1', count: '3' }];

    const result = await service.getPoliciesForRolePage(1, q());

    expect(result.items).toEqual([
      { kind: 'managed', id: 1, name: 'Renamed system policy', description: null, isSystem: true, typeLabel: 'System-managed', attachedRoleCount: 3 },
      { kind: 'managed', id: 2, name: 'SUPER_ADMIN Policy', description: 'x', isSystem: false, typeLabel: 'Custom', attachedRoleCount: 0 },
    ]);
  });

  it('offers the type filter options with the page — and the inline type only to the business administrator', async () => {
    const forBusiness = await service.getPoliciesForRolePage(1, q(), businessUser);
    expect(forBusiness.meta.typeOptions).toEqual([
      { value: 'system', label: 'System-managed' },
      { value: 'custom', label: 'Custom' },
    ]);
    expect((await service.getPoliciesForRolePage(1, q())).meta.typeOptions).toHaveLength(2);
    // a platform-only administrator (SYSTEM_ADMIN) is not the business administrator: no inline type for it either
    expect((await service.getPoliciesForRolePage(1, q(), platformAdministrator)).meta.typeOptions).toHaveLength(2);
    // the SUPER_ADMIN works in Business Administration too (@Roles(BUSINESS_ADMIN, SUPER_ADMIN) on the inline-policy routes): it is offered the inline type
    expect((await service.getPoliciesForRolePage(1, q(), owner)).meta.typeOptions.map((o) => o.value)).toEqual(['system', 'custom', 'inline']);

    const forAdministrator = await service.getPoliciesForRolePage(1, q(), administrator);
    expect(forAdministrator.meta.typeOptions).toEqual([
      { value: 'system', label: 'System-managed' },
      { value: 'custom', label: 'Custom' },
      { value: 'inline', label: 'Inline' },
    ]);
  });

  // The role's own inline policies are part of the same list for an administrator: searched, filtered, sorted and paged on the server together with the attached ones.
  describe('inline policies', () => {
    const inline = (id: number, name: string, description: string | null = null) => ({ id, roleId: 1, name, description });

    beforeEach(() => {
      items = [
        { id: 1, name: 'Billing policy', description: null, isSystem: false },
        { id: 2, name: 'Zeta system', description: 'x', isSystem: true },
      ];
      attachedCounts = [{ policyId: '1', count: '4' }];
      inlineRepo.find.mockResolvedValue([inline(7, 'Audit extras', 'read audit'), inline(8, 'Temp access')]);
    });

    it('merges them into one list with the attached policies, one row per policy, flagged by kind', async () => {
      const result = await service.getPoliciesForRolePage(1, q(), administrator);
      expect(result.items.map((row) => [row.kind, row.name, row.typeLabel, row.attachedRoleCount])).toEqual([
        ['inline', 'Audit extras', 'Inline', null],
        ['managed', 'Billing policy', 'Custom', 4],
        ['inline', 'Temp access', 'Inline', null],
        ['managed', 'Zeta system', 'System-managed', 0],
      ]);
      expect(result.pagination).toEqual({ page: 1, limit: 10, total: 4, totalPages: 1 });
    });

    it('never shows them to a viewer who is neither the business administrator nor the SUPER_ADMIN — a platform-only administrator included — and does not even read them', async () => {
      const result = await service.getPoliciesForRolePage(1, q(), businessUser);
      expect(result.items.every((row) => row.kind === 'managed')).toBe(true);
      expect(inlineRepo.find).not.toHaveBeenCalled();
      const forPlatform = await service.getPoliciesForRolePage(1, q(), platformAdministrator);
      expect(forPlatform.items.every((row) => row.kind === 'managed')).toBe(true);
      expect(inlineRepo.find).not.toHaveBeenCalled();
      // asking for the inline type anyway is just an empty list, not an error that reveals it exists
      const asked = await service.getPoliciesForRolePage(1, q({ type: 'inline' }), businessUser);
      expect(asked.items).toEqual([]);
      expect(asked.pagination.total).toBe(0);
    });

    it('type "inline" lists only them; "system" / "custom" never include them', async () => {
      const onlyInline = await service.getPoliciesForRolePage(1, q({ type: 'inline' }), administrator);
      expect(onlyInline.items.map((row) => row.name)).toEqual(['Audit extras', 'Temp access']);

      inlineRepo.find.mockClear();
      const system = await service.getPoliciesForRolePage(1, q({ type: 'system' }), administrator);
      expect(system.items.every((row) => row.kind === 'managed')).toBe(true);
      expect(inlineRepo.find).not.toHaveBeenCalled();
    });

    it('searches the inline policies by name or description, every word, like the attached ones', async () => {
      const byDescription = await service.getPoliciesForRolePage(1, q({ type: 'inline', search: 'audit read' }), administrator);
      expect(byDescription.items.map((row) => row.name)).toEqual(['Audit extras']);
      const none = await service.getPoliciesForRolePage(1, q({ type: 'inline', search: 'audit missing' }), administrator);
      expect(none.items).toEqual([]);
    });

    it('sorts the merged list by name, type (Custom, Inline, System) or attached entities, in either direction', async () => {
      const byTypeAsc = await service.getPoliciesForRolePage(1, q({ sortBy: 'type' }), administrator);
      expect(byTypeAsc.items.map((row) => row.typeLabel)).toEqual(['Custom', 'Inline', 'Inline', 'System-managed']);

      const byNameDesc = await service.getPoliciesForRolePage(1, q({ sortOrder: 'DESC' }), administrator);
      expect(byNameDesc.items.map((row) => row.name)).toEqual(['Zeta system', 'Temp access', 'Billing policy', 'Audit extras']);

      const byCountDesc = await service.getPoliciesForRolePage(1, q({ sortBy: 'attachedEntities', sortOrder: 'DESC' }), administrator);
      expect(byCountDesc.items[0]).toMatchObject({ name: 'Billing policy', attachedRoleCount: 4 });
      expect(byCountDesc.items.slice(-2).every((row) => row.kind === 'inline')).toBe(true);
    });

    it('pages the merged list, and brings a page past the end back to the last one', async () => {
      const first = await service.getPoliciesForRolePage(1, q({ limit: 3 }), administrator);
      expect(first.items).toHaveLength(3);
      expect(first.pagination).toEqual({ page: 1, limit: 3, total: 4, totalPages: 2 });

      const beyond = await service.getPoliciesForRolePage(1, q({ limit: 3, page: 9 }), administrator);
      expect(beyond.items.map((row) => row.name)).toEqual(['Zeta system']);
      expect(beyond.pagination.page).toBe(2);
    });

    it('with no inline policy to show, the attached policies are still paged by the database', async () => {
      inlineRepo.find.mockResolvedValue([]);
      await service.getPoliciesForRolePage(1, q({ sortBy: 'attachedEntities', sortOrder: 'DESC' }), administrator);
      expect(orderByCalls[0]).toEqual({ column: 'attached_entities', order: 'DESC' });
    });
  });
});
