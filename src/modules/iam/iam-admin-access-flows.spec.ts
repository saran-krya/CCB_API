import { ExecutionContext, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { RBAC_SCOPE } from '../../common/constants/rbac-scope.constants';
import { actorFrom, workingScope } from '../../common/security/actor';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { AuditService } from '../../audit/audit.service';
import { RolePermissionsService } from '../role-permissions/role-permissions.service';
import { RoleController } from '../role/role.controller';
import { Role } from '../role/entities/role.entity';
import { Action } from '../actions/entities/action.entity';
import { IamService } from './iam.service';
import { PolicyAccessService } from './policy-access.service';
import { AssignmentBoundaryService } from './assignment-boundary.service';
import { PolicyController, RolePolicyController } from './policy.controller';
import { ResourceController } from './resource.controller';
import { RbacScopeService } from './rbac-scope.service';
import { Resource } from './entities/resource.entity';
import { Policy } from './entities/policy.entity';
import { PolicyStatement } from './entities/policy-statement.entity';
import { RolePolicy } from './entities/role-policy.entity';
import { UserInlinePolicy } from './entities/user-inline-policy.entity';
import { RoleInlinePolicy } from './entities/role-inline-policy.entity';
import { BUSINESS_APPROVAL_ACTION_CODES } from './business-approval-actions';
import { ADMINISTRATION_ACTION_CODES, isSystemScopeRolePermittedActionCode } from './administration-permissions';
import { RESOURCES } from './resource-catalog';
import { businessAdminGrantableCodes } from './business-admin-provisioning.service';
import { systemAdminGrantableCodes } from './system-admin-provisioning.service';
import { CATALOGUE_SYSTEM_ONLY_MESSAGE } from './iam.constants';

/**
 * THE THREE ADMINISTRATOR ACCESS FLOWS, end to end, with ONE set of Role / Policy permission codes (there is no platform twin — docs/PLATFORM_RBAC.md):
 *
 *   SUPER_ADMIN    — the one fixed, cross-scope identity: reaches System AND Business roles and policies through its fixed role, never through a managed policy;
 *   SYSTEM_ADMIN   — System scope only;
 *   BUSINESS_ADMIN — Business scope only.
 *
 * Nothing is hand-copied: each administrator's codes come from the REAL resolver (IamService.getActionCodesGrantedByPoliciesForRoles) fed with the REAL provisioned system policy of its role (the
 * catalogue-derived grantable codes), the guard is the REAL PermissionGuard reading the REAL decorator metadata of the controllers, and the scope checks are the REAL PolicyAccessService.
 */
describe('the three administrator access flows — Roles and Policies on one set of permission codes', () => {
  type Statement = { effect: string; actions: string[] };
  const allow = (...actions: string[]): Statement => ({ effect: 'Allow', actions });

  const SUPER_ADMIN_ROLE = 1;
  const SYSTEM_ADMIN_ROLE = 2;
  const BUSINESS_ADMIN_ROLE = 3;
  const BILLING_MANAGER = 4; // a custom business role
  const PLATFORM_AUDITOR = 5; // a custom System (platform) role
  const OWNER_POLICY = 101; // "SUPER_ADMIN Policy" — the owner's fixed identity
  const SYSTEM_POLICY = 102; // "SYSTEM_ADMIN Policy"
  const BUSINESS_POLICY = 103; // "BUSINESS_ADMIN Policy"
  const CUSTOM_SYSTEM_POLICY = 104;
  const CUSTOM_BUSINESS_POLICY = 105;

  const ROLE_POLICY_CODES = [
    ACTION_CODES.VIEW_ROLE,
    ACTION_CODES.CREATE_ROLE,
    ACTION_CODES.EDIT_ROLE,
    ACTION_CODES.DELETE_ROLE,
    ACTION_CODES.VIEW_POLICY,
    ACTION_CODES.CREATE_POLICY,
    ACTION_CODES.EDIT_POLICY,
    ACTION_CODES.DELETE_POLICY,
  ] as string[];
  const ALL_CATALOGUE_CODES = new Set<string>(RESOURCES.flatMap((resource) => resource.actionCodes));
  const flatten = (grantable: Map<string, string[]>): string[] => [...grantable.values()].flat();

  const roleRows = [
    { id: SUPER_ADMIN_ROLE, roleName: 'SUPER_ADMIN' },
    { id: SYSTEM_ADMIN_ROLE, roleName: 'SYSTEM_ADMIN' },
    { id: BUSINESS_ADMIN_ROLE, roleName: 'BUSINESS_ADMIN' },
    { id: BILLING_MANAGER, roleName: 'Billing Manager' },
    { id: PLATFORM_AUDITOR, roleName: 'Platform Auditor' },
  ];
  const systemRoleIds = new Set([SUPER_ADMIN_ROLE, SYSTEM_ADMIN_ROLE, PLATFORM_AUDITOR]);
  const systemPolicyIds = new Set([OWNER_POLICY, SYSTEM_POLICY, CUSTOM_SYSTEM_POLICY]);

  let attached: { roleId: number; policy: { id: number; statements: Statement[] } }[];
  let service: IamService;
  let resourcesRepo: { find: jest.Mock };
  let rolesHaveAnyAction: jest.Mock;
  let guard: PermissionGuard;
  let access: PolicyAccessService;

  const principalOf = (roleId: number, roleName: string, platformScope = false) => ({ sub: roleId, roleId, roleName, roleIds: [roleId], roleNames: [roleName], type: 'staff', ...(platformScope ? { platformScope: true } : {}) });
  const superAdmin = { principal: principalOf(SUPER_ADMIN_ROLE, 'SUPER_ADMIN'), roleId: SUPER_ADMIN_ROLE };
  const systemAdmin = { principal: principalOf(SYSTEM_ADMIN_ROLE, 'SYSTEM_ADMIN', true), roleId: SYSTEM_ADMIN_ROLE };
  const businessAdmin = { principal: principalOf(BUSINESS_ADMIN_ROLE, 'BUSINESS_ADMIN'), roleId: BUSINESS_ADMIN_ROLE };

  /** What the REAL resolver hands the administrator, given the system policy its role really carries. */
  async function effectiveCodes(roleId: number, policyId: number, listed: string[]): Promise<Set<string>> {
    attached = [{ roleId, policy: { id: policyId, statements: [allow(...listed)] } }];
    return service.getActionCodesGrantedByPoliciesForRoles([roleId]);
  }

  const handlersOf = (controller: abstract new (...args: any[]) => unknown): string[] => Object.getOwnPropertyNames(controller.prototype).filter((name) => name !== 'constructor');
  const contextFor = (controller: abstract new (...args: any[]) => unknown, handler: string, principal: Record<string, unknown>, scope?: string): ExecutionContext =>
    ({
      getHandler: () => (controller.prototype as any)[handler],
      getClass: () => controller,
      switchToHttp: () => ({ getRequest: () => ({ user: { ...principal }, query: scope ? { scope } : {} }) }),
    }) as unknown as ExecutionContext;

  /** Every route of the role, policy, role-policy controllers and the policy editor's resource read. */
  const ROUTES: [abstract new (...args: any[]) => unknown, string][] = [
    ...handlersOf(RoleController).map((name): [abstract new (...args: any[]) => unknown, string] => [RoleController, name]),
    ...handlersOf(PolicyController).map((name): [abstract new (...args: any[]) => unknown, string] => [PolicyController, name]),
    ...handlersOf(RolePolicyController).map((name): [abstract new (...args: any[]) => unknown, string] => [RolePolicyController, name]),
    [ResourceController, 'findAllWithActions'],
  ];

  beforeEach(async () => {
    attached = [];
    resourcesRepo = { find: jest.fn().mockResolvedValue([{ id: 1, code: 'ROLE' }]) };
    const scope = {
      holdsSystemScopeRole: jest.fn(async (roleIds: number[]) => roleIds.some((id) => systemRoleIds.has(id))),
      isSystemScopeRole: jest.fn(async (role: { id: number }) => systemRoleIds.has(role.id)),
      isSystemScopePolicyId: jest.fn(async (policyId: number) => systemPolicyIds.has(policyId)),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        IamService,
        PermissionGuard,
        { provide: getRepositoryToken(Resource), useValue: resourcesRepo },
        { provide: getRepositoryToken(Policy), useValue: { findOne: jest.fn() } },
        { provide: getRepositoryToken(PolicyStatement), useValue: { find: jest.fn().mockResolvedValue([]) } },
        {
          provide: getRepositoryToken(RolePolicy),
          useValue: { find: jest.fn(({ where }: { where: { roleId: { value: number[] } } }) => Promise.resolve(attached.filter((row) => where.roleId.value.includes(row.roleId)))) },
        },
        { provide: getRepositoryToken(UserInlinePolicy), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: getRepositoryToken(RoleInlinePolicy), useValue: { find: jest.fn().mockResolvedValue([]) } },
        {
          provide: getRepositoryToken(Role),
          useValue: { find: jest.fn(({ where }: { where?: { id?: { value: number[] } } } = {}) => Promise.resolve(roleRows.filter((role) => (where?.id?.value ? where.id.value.includes(role.id) : true)))) },
        },
        { provide: getRepositoryToken(Action), useValue: { find: jest.fn().mockResolvedValue([]) } },
        { provide: DataSource, useValue: { transaction: jest.fn() } },
        { provide: AuditService, useValue: { record: jest.fn() } },
        { provide: RbacScopeService, useValue: scope },
        { provide: RolePermissionsService, useValue: { rolesHaveAnyAction: (...args: unknown[]) => rolesHaveAnyAction(...args) } },
      ],
    }).compile();
    service = moduleRef.get(IamService);
    guard = moduleRef.get(PermissionGuard);

    // The real policy-scope service, over the same scope facts. The owner's policy is the one IamService.isOwnerPolicyId recognises.
    const iamFacts = { isOwnerPolicyId: async (policyId: number) => policyId === OWNER_POLICY, getRolesForPolicy: async () => [], getPolicyActionCodes: async () => [] };
    const boundary = new AssignmentBoundaryService(iamFacts as never, { find: jest.fn().mockResolvedValue([]) } as never);
    const rolesRepo = { findOne: jest.fn(async ({ where }: { where: { id: number } }) => roleRows.find((role) => role.id === where.id) ?? null) };
    access = new PolicyAccessService(iamFacts as never, boundary, rolesRepo as never, scope as never);
  });

  /** The guard decision for `principal` on every route, given the codes the resolver granted it. */
  async function guardDecisions(principal: Record<string, unknown>, granted: Set<string>): Promise<Record<string, boolean>> {
    rolesHaveAnyAction = jest.fn(async (_roleIds: number[], codes: string[]) => codes.some((code) => granted.has(code)));
    const decisions: Record<string, boolean> = {};
    for (const [controller, handler] of ROUTES) decisions[`${controller.name}.${handler}`] = await guard.canActivate(contextFor(controller, handler, principal));
    return decisions;
  }

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('SUPER_ADMIN — both scopes, through its fixed, protected authorization', () => {
    let granted: Set<string>;
    beforeEach(async () => {
      // its system policy is synced from the catalogue; the business approvals are listed on purpose — the resolver must never hand them to it
      granted = await effectiveCodes(SUPER_ADMIN_ROLE, OWNER_POLICY, [...ALL_CATALOGUE_CODES, ...BUSINESS_APPROVAL_ACTION_CODES]);
    });

    it('holds the shared Role and Policy codes, the System codes AND the Business codes — and never a business approval', () => {
      for (const code of ROLE_POLICY_CODES) expect({ [code]: granted.has(code) }).toEqual({ [code]: true });
      for (const code of [ACTION_CODES.PLATFORM_ADMIN_VIEW, ACTION_CODES.PLATFORM_CONFIG_MANAGE, ACTION_CODES.VIEW_USER, ACTION_CODES.TARIFF_VIEW]) expect({ [code]: granted.has(code) }).toEqual({ [code]: true });
      for (const code of BUSINESS_APPROVAL_ACTION_CODES) expect({ [code]: granted.has(code) }).toEqual({ [code]: false });
    });

    it('passes the guard of EVERY role, policy, role-policy and policy-editor route', async () => {
      const decisions = await guardDecisions(superAdmin.principal, granted);
      expect(Object.values(decisions).every(Boolean)).toBe(true);
      expect(Object.keys(decisions).length).toBeGreaterThan(20);
    });

    it('works in the scope the request names — System when it names none — and in no other way: the scope is a request choice of THIS identity only', () => {
      expect(workingScope(actorFrom(superAdmin.principal as never))).toBe(RBAC_SCOPE.SYSTEM);
      expect(workingScope(actorFrom(superAdmin.principal as never, RBAC_SCOPE.BUSINESS))).toBe(RBAC_SCOPE.BUSINESS);
      expect(workingScope(actorFrom(superAdmin.principal as never, RBAC_SCOPE.SYSTEM))).toBe(RBAC_SCOPE.SYSTEM);
    });

    it('reaches the policies and roles of its ACTIVE CONTEXT by id — System ones in System Administration, Business ones in Business Administration — and NOT the other area\'s', async () => {
      const inSystem = actorFrom(superAdmin.principal as never, RBAC_SCOPE.SYSTEM);
      const inBusiness = actorFrom(superAdmin.principal as never, RBAC_SCOPE.BUSINESS);
      for (const policyId of [SYSTEM_POLICY, CUSTOM_SYSTEM_POLICY]) {
        await expect(access.assertPolicyVisibleTo(inSystem, policyId)).resolves.toBeUndefined();
        await expect(access.assertPolicyVisibleTo(inBusiness, policyId)).rejects.toBeInstanceOf(NotFoundException);
      }
      for (const policyId of [BUSINESS_POLICY, CUSTOM_BUSINESS_POLICY]) {
        await expect(access.assertPolicyVisibleTo(inBusiness, policyId)).resolves.toBeUndefined();
        await expect(access.assertPolicyVisibleTo(inSystem, policyId)).rejects.toBeInstanceOf(NotFoundException);
      }
      for (const roleId of [SYSTEM_ADMIN_ROLE, PLATFORM_AUDITOR]) {
        await expect(access.loadRoleFor(inSystem, roleId)).resolves.toMatchObject({ id: roleId });
        await expect(access.loadRoleFor(inBusiness, roleId)).rejects.toBeInstanceOf(NotFoundException);
      }
      for (const roleId of [BUSINESS_ADMIN_ROLE, BILLING_MANAGER]) {
        await expect(access.loadRoleFor(inBusiness, roleId)).resolves.toMatchObject({ id: roleId });
        await expect(access.loadRoleFor(inSystem, roleId)).rejects.toBeInstanceOf(NotFoundException);
      }
    });

    it('is no manageable role: its own role and its own system policy are its fixed identity — not found for itself or anybody else', async () => {
      const actor = actorFrom(superAdmin.principal as never);
      await expect(access.loadRoleFor(actor, SUPER_ADMIN_ROLE)).rejects.toBeInstanceOf(NotFoundException);
      await expect(access.assertPolicyVisibleTo(actor, OWNER_POLICY)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('reads the system permission catalogue', async () => {
      await expect(service.findAllResources(actorFrom(superAdmin.principal as never))).resolves.toHaveLength(1);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('SYSTEM_ADMIN — System scope only', () => {
    let granted: Set<string>;
    beforeEach(async () => {
      granted = await effectiveCodes(SYSTEM_ADMIN_ROLE, SYSTEM_POLICY, flatten(systemAdminGrantableCodes(ALL_CATALOGUE_CODES)));
    });

    it('holds the shared Role and Policy codes and the System codes — and not one business code, whatever it asks', () => {
      for (const code of ROLE_POLICY_CODES) expect({ [code]: granted.has(code) }).toEqual({ [code]: true });
      for (const code of [ACTION_CODES.PLATFORM_ADMIN_VIEW, ACTION_CODES.PLATFORM_AUDIT_VIEW]) expect({ [code]: granted.has(code) }).toEqual({ [code]: true });
      const businessOnly = [...ALL_CATALOGUE_CODES].filter((code) => !isSystemScopeRolePermittedActionCode(code));
      expect(businessOnly.length).toBeGreaterThan(50);
      for (const code of businessOnly) expect({ [code]: granted.has(code) }).toEqual({ [code]: false });
    });

    it('passes the guard of every role, policy, role-policy and policy-editor route', async () => {
      const decisions = await guardDecisions(systemAdmin.principal, granted);
      expect(Object.values(decisions).every(Boolean)).toBe(true);
    });

    it('works in the System scope ONLY — a request that names the business scope changes nothing (the scope choice belongs to SUPER_ADMIN alone)', () => {
      expect(workingScope(actorFrom(systemAdmin.principal as never))).toBe(RBAC_SCOPE.SYSTEM);
      expect(workingScope(actorFrom(systemAdmin.principal as never, RBAC_SCOPE.BUSINESS))).toBe(RBAC_SCOPE.SYSTEM);
    });

    it('reaches System policies and roles and finds NO Business policy or role — a read is a 404', async () => {
      const actor = actorFrom(systemAdmin.principal as never);
      await expect(access.assertPolicyVisibleTo(actor, CUSTOM_SYSTEM_POLICY)).resolves.toBeUndefined();
      await expect(access.assertPolicyVisibleTo(actor, SYSTEM_POLICY)).resolves.toBeUndefined();
      await expect(access.loadRoleFor(actor, PLATFORM_AUDITOR)).resolves.toMatchObject({ id: PLATFORM_AUDITOR });
      await expect(access.loadRoleFor(actor, SYSTEM_ADMIN_ROLE)).resolves.toMatchObject({ id: SYSTEM_ADMIN_ROLE });

      await expect(access.assertPolicyVisibleTo(actor, BUSINESS_POLICY)).rejects.toBeInstanceOf(NotFoundException);
      await expect(access.assertPolicyVisibleTo(actor, CUSTOM_BUSINESS_POLICY)).rejects.toBeInstanceOf(NotFoundException);
      for (const roleId of [BUSINESS_ADMIN_ROLE, BILLING_MANAGER]) await expect(access.loadRoleFor(actor, roleId)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('never finds the SUPER_ADMIN role or its policy — it cannot touch the fixed identity', async () => {
      const actor = actorFrom(systemAdmin.principal as never);
      await expect(access.loadRoleFor(actor, SUPER_ADMIN_ROLE)).rejects.toBeInstanceOf(NotFoundException);
      await expect(access.assertPolicyVisibleTo(actor, OWNER_POLICY)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('reads the system permission catalogue — it is System Administration\'s', async () => {
      await expect(service.findAllResources(actorFrom(systemAdmin.principal as never))).resolves.toHaveLength(1);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('BUSINESS_ADMIN — Business scope only', () => {
    let granted: Set<string>;
    beforeEach(async () => {
      granted = await effectiveCodes(BUSINESS_ADMIN_ROLE, BUSINESS_POLICY, flatten(businessAdminGrantableCodes(ALL_CATALOGUE_CODES)));
    });

    it('holds the shared Role and Policy codes and the Business codes — and not one System-only code', () => {
      for (const code of ROLE_POLICY_CODES) expect({ [code]: granted.has(code) }).toEqual({ [code]: true });
      for (const code of [ACTION_CODES.VIEW_USER, ACTION_CODES.TARIFF_VIEW, ACTION_CODES.BUSINESS_AUDIT_VIEW]) expect({ [code]: granted.has(code) }).toEqual({ [code]: true });
      expect(ADMINISTRATION_ACTION_CODES.size).toBeGreaterThan(10);
      for (const code of ADMINISTRATION_ACTION_CODES) expect({ [code]: granted.has(code) }).toEqual({ [code]: false });
    });

    it('passes the guard of every role, policy, role-policy and policy-editor route', async () => {
      const decisions = await guardDecisions(businessAdmin.principal, granted);
      expect(Object.values(decisions).every(Boolean)).toBe(true);
    });

    it('works in the Business scope ONLY — a request that names the System scope changes nothing', () => {
      expect(workingScope(actorFrom(businessAdmin.principal as never))).toBe(RBAC_SCOPE.BUSINESS);
      expect(workingScope(actorFrom(businessAdmin.principal as never, RBAC_SCOPE.SYSTEM))).toBe(RBAC_SCOPE.BUSINESS);
    });

    it('reaches Business policies and roles and finds NO System policy or role — a read is a 404', async () => {
      const actor = actorFrom(businessAdmin.principal as never);
      await expect(access.assertPolicyVisibleTo(actor, CUSTOM_BUSINESS_POLICY)).resolves.toBeUndefined();
      await expect(access.assertPolicyVisibleTo(actor, BUSINESS_POLICY)).resolves.toBeUndefined();
      await expect(access.loadRoleFor(actor, BILLING_MANAGER)).resolves.toMatchObject({ id: BILLING_MANAGER });
      await expect(access.loadRoleFor(actor, BUSINESS_ADMIN_ROLE)).resolves.toMatchObject({ id: BUSINESS_ADMIN_ROLE });

      for (const policyId of [SYSTEM_POLICY, CUSTOM_SYSTEM_POLICY, OWNER_POLICY]) await expect(access.assertPolicyVisibleTo(actor, policyId)).rejects.toBeInstanceOf(NotFoundException);
      for (const roleId of [SYSTEM_ADMIN_ROLE, PLATFORM_AUDITOR, SUPER_ADMIN_ROLE]) await expect(access.loadRoleFor(actor, roleId)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('is refused the system permission catalogue — the route passes the guard (the code is shared) and IamService turns it away', async () => {
      expect(granted.has(ACTION_CODES.VIEW_POLICY)).toBe(true);
      await expect(service.findAllResources(actorFrom(businessAdmin.principal as never))).rejects.toThrow(new ForbiddenException(CATALOGUE_SYSTEM_ONLY_MESSAGE));
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('a delegated role — the shared codes confer no reach of their own', () => {
    it('a custom BUSINESS role holding only VIEW_ROLE / VIEW_POLICY lists Business roles and policies only, and cannot read the catalogue', async () => {
      const principal = principalOf(BILLING_MANAGER, 'Billing Manager');
      const granted = await effectiveCodes(BILLING_MANAGER, CUSTOM_BUSINESS_POLICY, [ACTION_CODES.VIEW_ROLE, ACTION_CODES.VIEW_POLICY]);
      rolesHaveAnyAction = jest.fn(async (_roleIds: number[], codes: string[]) => codes.some((code) => granted.has(code)));
      expect(await guard.canActivate(contextFor(RoleController, 'findAll', principal))).toBe(true);
      expect(await guard.canActivate(contextFor(PolicyController, 'findAll', principal))).toBe(true);
      expect(await guard.canActivate(contextFor(RoleController, 'create', principal))).toBe(false);

      const actor = actorFrom(principal as never);
      expect(workingScope(actor)).toBe(RBAC_SCOPE.BUSINESS);
      await expect(access.assertPolicyVisibleTo(actor, CUSTOM_SYSTEM_POLICY)).rejects.toBeInstanceOf(NotFoundException);
      await expect(access.loadRoleFor(actor, PLATFORM_AUDITOR)).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.findAllResources(actor)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('a custom SYSTEM role holding only VIEW_ROLE / VIEW_POLICY lists System roles and policies only — and may read the catalogue', async () => {
      const principal = principalOf(PLATFORM_AUDITOR, 'Platform Auditor', true);
      const granted = await effectiveCodes(PLATFORM_AUDITOR, CUSTOM_SYSTEM_POLICY, [ACTION_CODES.VIEW_ROLE, ACTION_CODES.VIEW_POLICY, ACTION_CODES.VIEW_USER]);
      expect([...granted].sort()).toEqual([ACTION_CODES.VIEW_POLICY, ACTION_CODES.VIEW_ROLE].sort()); // the business VIEW_USER is dropped
      rolesHaveAnyAction = jest.fn(async (_roleIds: number[], codes: string[]) => codes.some((code) => granted.has(code)));
      expect(await guard.canActivate(contextFor(RoleController, 'findAll', principal))).toBe(true);
      expect(await guard.canActivate(contextFor(PolicyController, 'findAll', principal))).toBe(true);

      const actor = actorFrom(principal as never);
      expect(workingScope(actor)).toBe(RBAC_SCOPE.SYSTEM);
      await expect(access.assertPolicyVisibleTo(actor, CUSTOM_BUSINESS_POLICY)).rejects.toBeInstanceOf(NotFoundException);
      await expect(access.loadRoleFor(actor, BILLING_MANAGER)).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.findAllResources(actor)).resolves.toHaveLength(1);
    });

    it('the retired PLATFORM_ROLE_* / PLATFORM_POLICY_* twins grant nothing at any route, even for the SUPER_ADMIN that resolves everything', async () => {
      const retired = ['PLATFORM_ROLE_VIEW', 'PLATFORM_ROLE_EDIT', 'PLATFORM_POLICY_VIEW', 'PLATFORM_POLICY_CREATE'];
      for (const who of [superAdmin, systemAdmin, businessAdmin]) {
        const decisions = await guardDecisions(who.principal, new Set(retired));
        expect(Object.entries(decisions).filter(([, allowed]) => allowed)).toEqual([]);
      }
    });
  });
});
