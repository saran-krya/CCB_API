import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { IamService } from './iam.service';
import { RbacScopeService } from './rbac-scope.service';
import { Resource } from './entities/resource.entity';
import { Policy } from './entities/policy.entity';
import { PolicyStatement } from './entities/policy-statement.entity';
import { RolePolicy } from './entities/role-policy.entity';
import { UserInlinePolicy } from './entities/user-inline-policy.entity';
import { RoleInlinePolicy } from './entities/role-inline-policy.entity';
import { Role } from '../role/entities/role.entity';
import { Action } from '../actions/entities/action.entity';
import { AuditService } from '../../audit/audit.service';
import { RBAC_ENTITY_KIND, RBAC_SCOPE } from '../../common/constants/rbac-scope.constants';
import { actorFrom, SYSTEM_ACTOR } from '../../common/security/actor';
import { CATALOGUE_SYSTEM_ONLY_MESSAGE } from './iam.constants';

// The PLATFORM / BUSINESS isolation as IamService enforces it (docs/PLATFORM_RBAC.md): what a policy may list, which role a policy may be attached to, what the permission resolver hands each kind of
// principal, how a platform policy is born, who may read the system permission catalogue. The scope registry (RbacScopeService) is replaced by a small fake whose platform roles / policies are plain id sets;
// every repository is a mock. Roles and Policies are COMMON permissions (one set of codes for both areas — there is no platform twin): the scope of a role or policy is its OWNER's, not its codes'.
describe('IamService — the PLATFORM and BUSINESS scopes', () => {
  type Statement = { effect: string; actions: string[] };
  const allow = (...actions: string[]): Statement => ({ effect: 'Allow', actions });

  const SUPER_ADMIN = 1;
  const BILLING_MANAGER = 2; // a business role
  const PLATFORM_AUDITOR = 21; // a platform role other than SUPER_ADMIN
  const BUSINESS_POLICY = 7;
  const SYSTEM_SCOPE_POLICY = 8;

  let service: IamService;
  let resourcesRepo: { find: jest.Mock };
  let policiesRepo: { findOne: jest.Mock };
  let statementsRepo: { find: jest.Mock };
  let rolePoliciesRepo: { findOne: jest.Mock; save: jest.Mock; create: jest.Mock; find: jest.Mock };
  let rolesRepo: { findOne: jest.Mock; find: jest.Mock };
  let actionsRepo: { find: jest.Mock };
  let auditService: { record: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let manager: { getRepository: jest.Mock; createQueryBuilder: jest.Mock; connection: { getMetadata: jest.Mock }; query: jest.Mock };
  let policyRepoInTransaction: { create: jest.Mock; save: jest.Mock };
  let statementRepoInTransaction: { create: jest.Mock; save: jest.Mock };
  let scope: {
    holdsSystemScopeRole: jest.Mock;
    scopeOfRole: jest.Mock;
    scopeOfPolicyId: jest.Mock;
    assertInstalled: jest.Mock;
    markSystemScope: jest.Mock;
    ensureProtectedScopes: jest.Mock;
  };

  let systemRoleIds: Set<number>;
  let systemPolicyIds: Set<number>;
  let attached: { roleId: number; policy: { id: number; statements: Statement[] } }[];
  let roleRows: { id: number; roleName: string }[];

  beforeEach(async () => {
    systemRoleIds = new Set([SUPER_ADMIN, PLATFORM_AUDITOR]);
    systemPolicyIds = new Set([SYSTEM_SCOPE_POLICY]);
    attached = [];
    roleRows = [
      { id: SUPER_ADMIN, roleName: 'SUPER_ADMIN' },
      { id: BILLING_MANAGER, roleName: 'Billing Manager' },
      { id: PLATFORM_AUDITOR, roleName: 'Platform Auditor' },
    ];

    resourcesRepo = { find: jest.fn().mockResolvedValue([]) };
    policiesRepo = { findOne: jest.fn() };
    statementsRepo = { find: jest.fn().mockResolvedValue([]) };
    rolePoliciesRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      save: jest.fn(),
      create: jest.fn((data) => data),
      find: jest.fn(({ where }: { where: { roleId: { value: number[] } } }) => Promise.resolve(attached.filter((row) => where.roleId.value.includes(row.roleId)))),
    };
    rolesRepo = {
      findOne: jest.fn(),
      find: jest.fn(({ where }: { where?: { id?: { value: number[] } } } = {}) =>
        Promise.resolve(roleRows.filter((role) => (where?.id?.value ? where.id.value.includes(role.id) : true))),
      ),
    };
    actionsRepo = { find: jest.fn().mockResolvedValue([]) };
    auditService = { record: jest.fn().mockResolvedValue(undefined) };

    policyRepoInTransaction = { create: jest.fn((data) => data), save: jest.fn(async (data) => ({ id: 100, ...data })) };
    statementRepoInTransaction = { create: jest.fn((data) => data), save: jest.fn() };
    // What releaseSoftDeletedUnique (the name-reuse helper createPolicy runs first) needs from the transaction's manager.
    const releaseQuery = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ affected: 0 }),
    };
    manager = {
      getRepository: jest.fn((entity) => {
        if (entity === Policy) return policyRepoInTransaction;
        if (entity === PolicyStatement) return statementRepoInTransaction;
        return {};
      }),
      createQueryBuilder: jest.fn(() => releaseQuery),
      connection: {
        getMetadata: jest.fn().mockReturnValue({
          name: 'Policy',
          findColumnWithPropertyName: (property: string) => ({ databaseName: property }),
          deleteDateColumn: { databaseName: 'deleted_at' },
        }),
      },
      query: jest.fn().mockResolvedValue([]),
    };
    dataSource = { transaction: jest.fn((callback: (m: unknown) => Promise<unknown>) => callback(manager)) };

    scope = {
      holdsSystemScopeRole: jest.fn(async (roleIds: number[]) => roleIds.some((id) => systemRoleIds.has(id))),
      scopeOfRole: jest.fn(async (role: { id: number }) => (systemRoleIds.has(role.id) ? RBAC_SCOPE.SYSTEM : RBAC_SCOPE.BUSINESS)),
      scopeOfPolicyId: jest.fn(async (policyId: number) => (systemPolicyIds.has(policyId) ? RBAC_SCOPE.SYSTEM : RBAC_SCOPE.BUSINESS)),
      assertInstalled: jest.fn().mockResolvedValue(undefined),
      markSystemScope: jest.fn().mockResolvedValue(undefined),
      ensureProtectedScopes: jest.fn().mockResolvedValue(undefined),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        IamService,
        { provide: getRepositoryToken(Resource), useValue: resourcesRepo },
        { provide: getRepositoryToken(Policy), useValue: policiesRepo },
        { provide: getRepositoryToken(PolicyStatement), useValue: statementsRepo },
        { provide: getRepositoryToken(RolePolicy), useValue: rolePoliciesRepo },
        { provide: getRepositoryToken(UserInlinePolicy), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: getRepositoryToken(RoleInlinePolicy), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: getRepositoryToken(Role), useValue: rolesRepo },
        { provide: getRepositoryToken(Action), useValue: actionsRepo },
        { provide: DataSource, useValue: dataSource },
        { provide: AuditService, useValue: auditService },
        { provide: RbacScopeService, useValue: scope },
      ],
    }).compile();
    service = moduleRef.get(IamService);
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('the permission resolver — a platform principal holds platform ∪ common codes only, everybody else loses every platform code', () => {
    it('keeps the platform and common codes of a platform role that is NOT SUPER_ADMIN (a Platform Auditor) — the shared Role / Policy codes included — and drops every business code its policy lists', async () => {
      attached = [{ roleId: PLATFORM_AUDITOR, policy: { id: SYSTEM_SCOPE_POLICY, statements: [allow('PLATFORM_AUDIT_VIEW', 'LOV_VIEW', 'TARIFF_VIEW', 'VIEW_ROLE', 'EDIT_POLICY', 'VIEW_USER', 'BILL_RUN_APPROVE')] } }];

      const codes = await service.getActionCodesGrantedByPoliciesForRoles([PLATFORM_AUDITOR]);

      expect([...codes].sort()).toEqual(['EDIT_POLICY', 'LOV_VIEW', 'PLATFORM_AUDIT_VIEW', 'VIEW_ROLE']);
    });

    it('the Role and Policy codes reach a System role and a Business role alike — the SAME codes; the roles and policies each then reaches are the ACTOR\'s scope, decided in the services', async () => {
      attached = [
        { roleId: PLATFORM_AUDITOR, policy: { id: SYSTEM_SCOPE_POLICY, statements: [allow('VIEW_ROLE', 'EDIT_ROLE', 'VIEW_POLICY')] } },
        { roleId: BILLING_MANAGER, policy: { id: BUSINESS_POLICY, statements: [allow('VIEW_ROLE', 'EDIT_ROLE', 'VIEW_POLICY', 'TARIFF_VIEW')] } },
      ];

      expect([...(await service.getActionCodesGrantedByPoliciesForRoles([PLATFORM_AUDITOR]))].sort()).toEqual(['EDIT_ROLE', 'VIEW_POLICY', 'VIEW_ROLE']);
      expect([...(await service.getActionCodesGrantedByPoliciesForRoles([BILLING_MANAGER]))].sort()).toEqual(['EDIT_ROLE', 'TARIFF_VIEW', 'VIEW_POLICY', 'VIEW_ROLE']);
    });

    it('SUPER_ADMIN, through its fixed role, holds the shared Role / Policy codes AND the platform ones, and never a business approval', async () => {
      attached = [{ roleId: SUPER_ADMIN, policy: { id: SYSTEM_SCOPE_POLICY, statements: [allow('VIEW_ROLE', 'DELETE_POLICY', 'PLATFORM_ADMIN_VIEW', 'TARIFF_APPROVE')] } }];

      const codes = await service.getActionCodesGrantedByPoliciesForRoles([SUPER_ADMIN]);

      expect([...codes].sort()).toEqual(['DELETE_POLICY', 'PLATFORM_ADMIN_VIEW', 'VIEW_ROLE']);
    });

    it('a principal that holds a platform role AND a business role is a platform principal: the business role contributes no code', async () => {
      attached = [
        { roleId: PLATFORM_AUDITOR, policy: { id: SYSTEM_SCOPE_POLICY, statements: [allow('PLATFORM_AUDIT_VIEW')] } },
        { roleId: BILLING_MANAGER, policy: { id: BUSINESS_POLICY, statements: [allow('TARIFF_VIEW', 'BILL_RUN_APPROVE')] } },
      ];

      const codes = await service.getActionCodesGrantedByPoliciesForRoles([BILLING_MANAGER, PLATFORM_AUDITOR]);

      expect([...codes]).toEqual(['PLATFORM_AUDIT_VIEW']);
    });

    it('a business role never receives a platform code, whichever policy lists it — the platform permissions of any platform policy are inert on it', async () => {
      attached = [{ roleId: BILLING_MANAGER, policy: { id: BUSINESS_POLICY, statements: [allow('TARIFF_VIEW', 'PLATFORM_ADMIN_EDIT', 'PLATFORM_AUDIT_EXPORT', 'PLATFORM_CONFIG_MANAGE', 'EMAIL_PLATFORM_MANAGE')] } }];

      const codes = await service.getActionCodesGrantedByPoliciesForRoles([BILLING_MANAGER]);

      expect([...codes]).toEqual(['TARIFF_VIEW']);
    });

    it('asks the scope registry which of the principal\'s roles are platform roles, on every call (never cached by the resolver)', async () => {
      attached = [{ roleId: BILLING_MANAGER, policy: { id: BUSINESS_POLICY, statements: [allow('TARIFF_VIEW')] } }];

      await service.getActionCodesGrantedByPoliciesForRoles([BILLING_MANAGER]);
      systemRoleIds.add(BILLING_MANAGER); // the role is made a platform role: the very next read sees it
      const after = await service.getActionCodesGrantedByPoliciesForRoles([BILLING_MANAGER]);

      expect(scope.holdsSystemScopeRole).toHaveBeenCalledTimes(2);
      expect([...after]).toEqual([]); // TARIFF_VIEW is a business code: a platform principal does not hold it
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('validateStatements — a policy lists the codes of its own scope', () => {
    beforeEach(() => {
      resourcesRepo.find.mockResolvedValue([
        { id: 1, code: 'PLATFORM_ADMIN' },
        { id: 2, code: 'LOV' },
        { id: 3, code: 'CUSTOMER' },
        { id: 4, code: 'ROLE' },
        { id: 5, code: 'POLICY' },
        // a row the catalogue no longer defines: the retired platform twin of Roles, left behind in a database the staged migration has not reached
        { id: 9, code: 'PLATFORM_ROLE' },
      ]);
      actionsRepo.find.mockResolvedValue(
        ['PLATFORM_ADMIN_VIEW', 'PLATFORM_ADMIN_EDIT', 'LOV_VIEW', 'VIEW_CUSTOMER', 'VIEW_ROLE', 'EDIT_POLICY', 'PLATFORM_ROLE_VIEW'].map((code, index) => ({ id: index + 1, code, isActive: true })),
      );
    });

    it('a PLATFORM policy accepts platform and common resources', async () => {
      await expect(service.validateStatements([{ resourceCode: 'PLATFORM_ADMIN', actionCodes: ['PLATFORM_ADMIN_VIEW', 'PLATFORM_ADMIN_EDIT'] }], RBAC_SCOPE.SYSTEM)).resolves.toEqual([
        { resourceId: 1, actions: ['PLATFORM_ADMIN_VIEW', 'PLATFORM_ADMIN_EDIT'] },
      ]);
      await expect(service.validateStatements([{ resourceCode: 'LOV', actionCodes: ['LOV_VIEW'] }], RBAC_SCOPE.SYSTEM)).resolves.toEqual([{ resourceId: 2, actions: ['LOV_VIEW'] }]);
    });

    it('a PLATFORM (System) policy lists the shared Roles and Policies resources — the System roles\' management permissions are those very codes', async () => {
      await expect(
        service.validateStatements(
          [
            { resourceCode: 'ROLE', actionCodes: ['VIEW_ROLE'] },
            { resourceCode: 'POLICY', actionCodes: ['EDIT_POLICY'] },
          ],
          RBAC_SCOPE.SYSTEM,
        ),
      ).resolves.toEqual([
        { resourceId: 4, actions: ['VIEW_ROLE'] },
        { resourceId: 5, actions: ['EDIT_POLICY'] },
      ]);
    });

    it('a BUSINESS policy lists the shared Roles and Policies resources too', async () => {
      await expect(service.validateStatements([{ resourceCode: 'ROLE', actionCodes: ['VIEW_ROLE'] }], RBAC_SCOPE.BUSINESS)).resolves.toEqual([{ resourceId: 4, actions: ['VIEW_ROLE'] }]);
      await expect(service.validateStatements([{ resourceCode: 'POLICY', actionCodes: ['EDIT_POLICY'] }])).resolves.toEqual([{ resourceId: 5, actions: ['EDIT_POLICY'] }]);
    });

    it('a PLATFORM policy refuses a business permission, naming it — and a business resource', async () => {
      await expect(service.validateStatements([{ resourceCode: 'CUSTOMER', actionCodes: ['VIEW_CUSTOMER'] }], RBAC_SCOPE.SYSTEM)).rejects.toThrow(
        /VIEW_CUSTOMER is a business permission: a platform role or policy can list platform permissions only/,
      );
      await expect(service.validateStatements([{ resourceCode: 'CUSTOMER', actionCodes: [] }], RBAC_SCOPE.SYSTEM)).rejects.toThrow(BadRequestException);
    });

    it('a BUSINESS policy (the default scope) refuses a platform permission, naming it — and a platform resource', async () => {
      await expect(service.validateStatements([{ resourceCode: 'PLATFORM_ADMIN', actionCodes: ['PLATFORM_ADMIN_VIEW'] }])).rejects.toThrow(/PLATFORM_ADMIN_VIEW is a platform permission/);
      await expect(service.validateStatements([{ resourceCode: 'PLATFORM_ADMIN', actionCodes: ['PLATFORM_ADMIN_VIEW'] }], RBAC_SCOPE.BUSINESS)).rejects.toThrow(BadRequestException);
      await expect(service.validateStatements([{ resourceCode: 'CUSTOMER', actionCodes: ['VIEW_CUSTOMER'] }])).resolves.toEqual([{ resourceId: 3, actions: ['VIEW_CUSTOMER'] }]);
    });

    it('the retired PLATFORM_ROLE twin cannot be listed by a policy of EITHER scope, even while its rows are still in the database', async () => {
      const retired = [{ resourceCode: 'PLATFORM_ROLE', actionCodes: ['PLATFORM_ROLE_VIEW'] }];
      await expect(service.validateStatements(retired, RBAC_SCOPE.SYSTEM)).rejects.toThrow(BadRequestException);
      await expect(service.validateStatements(retired, RBAC_SCOPE.BUSINESS)).rejects.toThrow(BadRequestException);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('findAllResourcesWithActions — the policy editor is offered its own scope\'s resources, bounded on the server', () => {
    const catalogue = [
      { id: 1, code: 'PLATFORM_ADMIN', name: 'Platform Administrators', displayOrder: 31 },
      { id: 2, code: 'LOV', name: 'Lookup Values', displayOrder: 9 },
      { id: 3, code: 'CUSTOMER', name: 'Customers', displayOrder: 11 },
      { id: 4, code: 'ROLE', name: 'Roles', displayOrder: 2 },
    ];
    // one active action per resource (a resource with no active action is not offered by either editor)
    const activeActions = ['PLATFORM_ADMIN_VIEW', 'LOV_VIEW', 'VIEW_CUSTOMER', 'VIEW_ROLE'].map((code, index) => ({ id: index + 1, code, name: code, isActive: true }));
    beforeEach(() => {
      resourcesRepo.find.mockResolvedValue(catalogue.map((resource) => ({ ...resource })));
      actionsRepo.find.mockResolvedValue(activeActions);
    });

    it('a System policy editor lists the System and common resources only — Roles included (a common resource), a business resource not', async () => {
      const resources = await service.findAllResourcesWithActions(RBAC_SCOPE.SYSTEM);

      expect(resources.map((resource) => resource.code)).toEqual(['PLATFORM_ADMIN', 'LOV', 'ROLE']);
    });

    it('a Business policy editor lists the business and common resources only — a System resource is NOT in the response at all (it is not left to the browser to hide it)', async () => {
      const resources = await service.findAllResourcesWithActions(RBAC_SCOPE.BUSINESS);

      expect(resources.map((resource) => resource.code)).toEqual(['LOV', 'CUSTOMER', 'ROLE']);
      expect(JSON.stringify(resources)).not.toContain('PLATFORM_ADMIN');
    });

    it('the default (no scope named) is the Business list', async () => {
      expect((await service.findAllResourcesWithActions()).map((resource) => resource.code)).toEqual(['LOV', 'CUSTOMER', 'ROLE']);
    });

    it('a resource row the catalogue no longer defines (the retired PLATFORM_ROLE / PLATFORM_POLICY twins, until the staged migration retires them) is offered to NO editor', async () => {
      resourcesRepo.find.mockResolvedValue([...catalogue, { id: 9, code: 'PLATFORM_ROLE', name: 'Platform Roles', displayOrder: 32 }, { id: 10, code: 'PLATFORM_POLICY', name: 'Platform Policies', displayOrder: 33 }].map((resource) => ({ ...resource })));

      expect((await service.findAllResourcesWithActions(RBAC_SCOPE.SYSTEM)).map((resource) => resource.code)).toEqual(['PLATFORM_ADMIN', 'LOV', 'ROLE']);
      expect((await service.findAllResourcesWithActions(RBAC_SCOPE.BUSINESS)).map((resource) => resource.code)).toEqual(['LOV', 'CUSTOMER', 'ROLE']);
    });

    it('a resource with no ACTIVE action is not offered (a statement needs at least one), and a resource id never appears twice', async () => {
      actionsRepo.find.mockResolvedValue(activeActions.filter((action) => action.code !== 'VIEW_CUSTOMER'));
      resourcesRepo.find.mockResolvedValue([...catalogue, { id: 4, code: 'ROLE', name: 'Roles', displayOrder: 2 }].map((resource) => ({ ...resource })));

      expect((await service.findAllResourcesWithActions(RBAC_SCOPE.BUSINESS)).map((resource) => resource.code)).toEqual(['LOV', 'ROLE']);
    });

    it('every offered resource carries the actions it may be paired with — and the descriptive catalogue (what a policy\'s statements are named from) is not scope-filtered', async () => {
      const offered = await service.findAllResourcesWithActions(RBAC_SCOPE.BUSINESS);
      expect(offered.find((resource) => resource.code === 'CUSTOMER')?.availableActions.map((action) => action.code)).toEqual(['VIEW_CUSTOMER']);

      const everything = await service.findCatalogueWithActions();
      expect(everything.map((resource) => resource.code)).toEqual(['PLATFORM_ADMIN', 'LOV', 'CUSTOMER', 'ROLE']);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('findAllResources — the system permission CATALOGUE is System Administration\'s', () => {
    const rows = [{ id: 1, code: 'ROLE' }, { id: 2, code: 'CUSTOMER' }];
    const businessAdministrator = () => actorFrom({ sub: 6, roleName: 'BUSINESS_ADMIN', roleNames: ['BUSINESS_ADMIN'], roleIds: [BILLING_MANAGER], type: 'staff' } as never);
    const systemAdministrator = () => actorFrom({ sub: 5, roleName: 'SYSTEM_ADMIN', roleNames: ['SYSTEM_ADMIN'], roleIds: [PLATFORM_AUDITOR], type: 'staff', platformScope: true } as never);
    const superAdministrator = () => actorFrom({ sub: 1, roleName: 'SUPER_ADMIN', roleNames: ['SUPER_ADMIN'], roleIds: [SUPER_ADMIN], type: 'staff' } as never);

    beforeEach(() => {
      resourcesRepo.find.mockResolvedValue(rows);
    });

    it('refuses a Business administrator whatever permission it holds — the permission that guards the route (VIEW_POLICY) is shared by both areas, so the scope is checked here', async () => {
      await expect(service.findAllResources(businessAdministrator())).rejects.toThrow(new ForbiddenException(CATALOGUE_SYSTEM_ONLY_MESSAGE));
      expect(resourcesRepo.find).not.toHaveBeenCalled();
    });

    it('refuses a business role that is merely NAMED like a platform role — only the scope the API recorded counts, never a look-alike name', async () => {
      const lookAlike = actorFrom({ sub: 7, roleName: 'SYSTEM_ADMIN', roleNames: ['SYSTEM_ADMIN'], roleIds: [BILLING_MANAGER], type: 'staff' } as never);
      await expect(service.findAllResources(lookAlike)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('serves a System administrator (SYSTEM_ADMIN or any other platform role)', async () => {
      await expect(service.findAllResources(systemAdministrator())).resolves.toEqual(rows);
    });

    it('serves the SUPER_ADMIN while it works in the SYSTEM context (the context its request names, System when it names none)', async () => {
      await expect(service.findAllResources(superAdministrator())).resolves.toEqual(rows);
      await expect(service.findAllResources(actorFrom({ sub: 1, roleName: 'SUPER_ADMIN', roleNames: ['SUPER_ADMIN'], roleIds: [SUPER_ADMIN], type: 'staff' } as never, RBAC_SCOPE.SYSTEM))).resolves.toEqual(rows);
    });

    it('refuses the SUPER_ADMIN in the BUSINESS context: it works in one area at a time, and the System permission catalogue is not the business area\'s to read', async () => {
      const inBusiness = actorFrom({ sub: 1, roleName: 'SUPER_ADMIN', roleNames: ['SUPER_ADMIN'], roleIds: [SUPER_ADMIN], type: 'staff' } as never, RBAC_SCOPE.BUSINESS);
      await expect(service.findAllResources(inBusiness)).rejects.toThrow(new ForbiddenException(CATALOGUE_SYSTEM_ONLY_MESSAGE));
      expect(resourcesRepo.find).not.toHaveBeenCalled();
    });

    it('serves the system itself and an internal caller with no viewer (unbounded)', async () => {
      await expect(service.findAllResources(SYSTEM_ACTOR)).resolves.toEqual(rows);
      await expect(service.findAllResources()).resolves.toEqual(rows);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('attachPolicyToRole — a role takes the policies of its own scope only', () => {
    const roleOf = (id: number) => roleRows.find((role) => role.id === id)!;
    beforeEach(() => {
      rolesRepo.findOne.mockImplementation(({ where }: { where: { id: number } }) => Promise.resolve(roleOf(where.id)));
      policiesRepo.findOne.mockImplementation(({ where }: { where: { id: number } }) => Promise.resolve({ id: where.id, name: `policy-${where.id}` }));
    });

    it('refuses to attach a BUSINESS policy to a platform role — and attaches nothing', async () => {
      statementsRepo.find.mockResolvedValue([allow('LOV_VIEW')]); // even a policy of common codes alone

      await expect(service.attachPolicyToRole(PLATFORM_AUDITOR, BUSINESS_POLICY, 99)).rejects.toThrow('A platform role takes platform policies only: this policy belongs to the business.');

      expect(rolePoliciesRepo.save).not.toHaveBeenCalled();
      expect(auditService.record).not.toHaveBeenCalled();
    });

    it('refuses to attach a PLATFORM policy to a business role — and attaches nothing', async () => {
      statementsRepo.find.mockResolvedValue([allow('PLATFORM_AUDIT_VIEW')]);

      await expect(service.attachPolicyToRole(BILLING_MANAGER, SYSTEM_SCOPE_POLICY, 99)).rejects.toThrow('A business role takes business policies only: this policy belongs to the platform.');

      expect(rolePoliciesRepo.save).not.toHaveBeenCalled();
    });

    it('attaches a platform policy to a platform role', async () => {
      statementsRepo.find.mockResolvedValue([allow('PLATFORM_AUDIT_VIEW', 'LOV_VIEW')]);

      await service.attachPolicyToRole(PLATFORM_AUDITOR, SYSTEM_SCOPE_POLICY, 99);

      expect(rolePoliciesRepo.save).toHaveBeenCalledWith({ roleId: PLATFORM_AUDITOR, policyId: SYSTEM_SCOPE_POLICY });
    });

    it('refuses a platform policy that (written before this rule) lists a business code — the platform role would never hold it', async () => {
      statementsRepo.find.mockResolvedValue([allow('PLATFORM_AUDIT_VIEW', 'TARIFF_VIEW')]);

      await expect(service.attachPolicyToRole(PLATFORM_AUDITOR, SYSTEM_SCOPE_POLICY, 99)).rejects.toThrow(/TARIFF_VIEW is a business permission/);

      expect(rolePoliciesRepo.save).not.toHaveBeenCalled();
    });

    it('refuses a business policy that lists a platform code on a business role', async () => {
      statementsRepo.find.mockResolvedValue([allow('TARIFF_VIEW', 'PLATFORM_AUDIT_VIEW')]);

      await expect(service.attachPolicyToRole(BILLING_MANAGER, BUSINESS_POLICY, 99)).rejects.toThrow(/PLATFORM_AUDIT_VIEW is a platform permission/);

      expect(rolePoliciesRepo.save).not.toHaveBeenCalled();
    });

    it('attaches a business policy to a business role', async () => {
      statementsRepo.find.mockResolvedValue([allow('TARIFF_VIEW', 'LOV_VIEW')]);

      await service.attachPolicyToRole(BILLING_MANAGER, BUSINESS_POLICY, 99);

      expect(rolePoliciesRepo.save).toHaveBeenCalledWith({ roleId: BILLING_MANAGER, policyId: BUSINESS_POLICY });
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('createPolicy — born in the scope of the ACTOR', () => {
    const platformAdministrator = () => actorFrom({ sub: 5, roleName: 'Platform Access Administrator', roleNames: ['Platform Access Administrator'], roleIds: [PLATFORM_AUDITOR], type: 'staff', platformScope: true } as never);
    const businessAdministrator = () => actorFrom({ sub: 6, roleName: 'BUSINESS_ADMIN', roleNames: ['BUSINESS_ADMIN'], roleIds: [BILLING_MANAGER], type: 'staff' } as never);

    beforeEach(() => {
      policiesRepo.findOne.mockResolvedValue(null);
      resourcesRepo.find.mockResolvedValue([
        { id: 1, code: 'PLATFORM_AUDIT' },
        { id: 3, code: 'CUSTOMER' },
      ]);
      actionsRepo.find.mockResolvedValue(['PLATFORM_AUDIT_VIEW', 'VIEW_CUSTOMER'].map((code, index) => ({ id: index + 1, code, isActive: true })));
      jest.spyOn(service, 'findOnePolicy').mockResolvedValue({ id: 100 } as never);
    });

    it('a platform administrator creates a PLATFORM policy: the scope table is required, and the policy is recorded as platform in the same transaction', async () => {
      await service.createPolicy({ name: 'Audit readers', statements: [{ resourceCode: 'PLATFORM_AUDIT', actionCodes: ['PLATFORM_AUDIT_VIEW'] }] } as never, 5, platformAdministrator());

      expect(scope.assertInstalled).toHaveBeenCalled();
      expect(scope.markSystemScope).toHaveBeenCalledWith(RBAC_ENTITY_KIND.POLICY, 100, manager);
    });

    it('a platform administrator cannot put a business permission into its policy', async () => {
      await expect(
        service.createPolicy({ name: 'Sneaky', statements: [{ resourceCode: 'CUSTOMER', actionCodes: ['VIEW_CUSTOMER'] }] } as never, 5, platformAdministrator()),
      ).rejects.toThrow(/VIEW_CUSTOMER is a business permission/);

      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(scope.markSystemScope).not.toHaveBeenCalled();
    });

    it('while the scope table is not installed, a platform policy cannot be created (503) and nothing is written', async () => {
      scope.assertInstalled.mockRejectedValue(new ServiceUnavailableException('Platform roles and policies are not available yet'));

      await expect(
        service.createPolicy({ name: 'Audit readers', statements: [{ resourceCode: 'PLATFORM_AUDIT', actionCodes: ['PLATFORM_AUDIT_VIEW'] }] } as never, 5, platformAdministrator()),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);

      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('a business administrator creates a BUSINESS policy: no scope row is written, and a platform permission is refused', async () => {
      await service.createPolicy({ name: 'Customer readers', statements: [{ resourceCode: 'CUSTOMER', actionCodes: ['VIEW_CUSTOMER'] }] } as never, 6, businessAdministrator());

      expect(scope.assertInstalled).not.toHaveBeenCalled();
      expect(scope.markSystemScope).not.toHaveBeenCalled();

      await expect(
        service.createPolicy({ name: 'Takeover', statements: [{ resourceCode: 'PLATFORM_AUDIT', actionCodes: ['PLATFORM_AUDIT_VIEW'] }] } as never, 6, businessAdministrator()),
      ).rejects.toThrow(/PLATFORM_AUDIT_VIEW is a platform permission/);
    });
  });
});
