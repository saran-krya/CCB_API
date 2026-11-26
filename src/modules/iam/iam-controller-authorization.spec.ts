import { Test } from '@nestjs/testing';
import { ExecutionContext } from '@nestjs/common';
import { RolesGuard } from '../../common/guards/roles.guard';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { PERMISSION_KEY } from '../../common/decorators/permission.decorator';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { RBAC_SCOPE } from '../../common/constants/rbac-scope.constants';
import { isAdministrationActionCode, isCodeAllowedInScope } from './administration-permissions';
import { PolicyController, RolePolicyController } from './policy.controller';
import { ResourceController } from './resource.controller';

// The IAM routes serve BOTH administration areas (docs/PLATFORM_RBAC.md). Policy authoring and Role<->Policy attachment are guarded by `@Permission(...)` that lists ONE set of COMMON POLICY / ROLE
// permissions — there is no platform twin (the former PLATFORM_POLICY_* / PLATFORM_ROLE_* codes are retired); which policies and roles a caller reaches is the ACTOR's scope, and what a caller may
// actually grant is bounded where the write happens — PolicyAccessService (the policy scope: only what the caller holds itself; protected roles untouched; the caller's own scope) and IamService
// (the absolute rules: a policy lists the codes of its own scope, attaches to a role of its own scope). The SYSTEM PERMISSION CATALOGUE (`GET iam/resources`) is System Administration's: it needs the
// policy view permission AND a System-scope caller (IamService.findAllResources refuses a business administrator). Reads the REAL decorator metadata via Reflect and exercises the
// REAL RolesGuard, never a hand-copied assumption about what is guarded.
describe('IAM controllers — who may call what', () => {
  let rolesGuard: RolesGuard;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({ providers: [RolesGuard] }).compile();
    rolesGuard = moduleRef.get(RolesGuard);
  });

  const classRoles = (controllerClass: abstract new (...args: any[]) => unknown): string[] | undefined => Reflect.getMetadata(ROLES_KEY, controllerClass);
  const routePermissions = (handler: (...args: any[]) => any): string[] | undefined => Reflect.getMetadata(PERMISSION_KEY, handler);
  const routeRoles = (handler: (...args: any[]) => any): string[] | undefined => Reflect.getMetadata(ROLES_KEY, handler);

  function mockContext(controllerClass: abstract new (...args: any[]) => unknown, handler: (...args: any[]) => any, roleName: string, type = 'staff'): ExecutionContext {
    return {
      getHandler: () => handler,
      getClass: () => controllerClass,
      switchToHttp: () => ({ getRequest: () => ({ user: { sub: 1, roleId: 1, roleName, type } }) }),
    } as unknown as ExecutionContext;
  }

  it('PolicyController and RolePolicyController carry no class-level @Roles: their routes are permission-guarded', () => {
    expect(classRoles(PolicyController)).toBeUndefined();
    expect(classRoles(RolePolicyController)).toBeUndefined();
  });

  it('every PolicyController route names the ONE POLICY permission that gates it — the same code in both administration areas', () => {
    const proto = PolicyController.prototype;
    expect(routePermissions(proto.findAll)).toEqual([ACTION_CODES.VIEW_POLICY]);
    expect(routePermissions(proto.create)).toEqual([ACTION_CODES.CREATE_POLICY]);
    expect(routePermissions(proto.update)).toEqual([ACTION_CODES.EDIT_POLICY]);
    expect(routePermissions(proto.remove)).toEqual([ACTION_CODES.DELETE_POLICY]);
    for (const handler of [proto.list, proto.findOne, proto.findAvailableRolesPage]) {
      expect(routePermissions(handler)).toEqual([ACTION_CODES.VIEW_POLICY, ACTION_CODES.EDIT_ROLE]);
    }
    // the Permissions tab of a policy shows what `findOne` already returns, so it is gated by the same view permission
    for (const handler of [proto.findPermissionsPage, proto.findPermissionActionsPage]) {
      expect(routePermissions(handler)).toEqual([ACTION_CODES.VIEW_POLICY]);
    }
  });

  it('attaching or detaching a policy is a ROLE edit; reading a role\'s policies is a ROLE view — the same codes in both administration areas', () => {
    const proto = RolePolicyController.prototype;
    expect(routePermissions(proto.attach)).toEqual([ACTION_CODES.EDIT_ROLE]);
    expect(routePermissions(proto.detach)).toEqual([ACTION_CODES.EDIT_ROLE]);
    expect(routePermissions(proto.findAttached)).toEqual([ACTION_CODES.VIEW_ROLE]);
    expect(routePermissions(proto.findAttachedPage)).toEqual([ACTION_CODES.VIEW_ROLE]);
  });

  it('every handler of both policy controllers is guarded by SOME permission — a forgotten decorator would be refused by the deny-by-default guard, but must never be added by accident', () => {
    for (const controller of [PolicyController, RolePolicyController]) {
      const names = Object.getOwnPropertyNames(controller.prototype).filter((name) => name !== 'constructor');
      expect(names.length).toBeGreaterThan(0);
      for (const name of names) {
        const permissions = routePermissions((controller.prototype as any)[name]);
        expect({ [`${controller.name}.${name}`]: Array.isArray(permissions) && permissions.length > 0 }).toEqual({ [`${controller.name}.${name}`]: true });
      }
    }
  });

  it('no handler of the policy, role-policy or resource controllers names a retired PLATFORM_POLICY_* / PLATFORM_ROLE_* code', () => {
    for (const controller of [PolicyController, RolePolicyController, ResourceController]) {
      for (const name of Object.getOwnPropertyNames(controller.prototype).filter((n) => n !== 'constructor')) {
        const retired = (routePermissions((controller.prototype as any)[name]) ?? []).filter((code) => /^PLATFORM_(POLICY|ROLE)_/.test(code));
        expect({ [`${controller.name}.${name}`]: retired }).toEqual({ [`${controller.name}.${name}`]: [] });
      }
    }
    expect(Object.keys(ACTION_CODES).filter((key) => /^PLATFORM_(POLICY|ROLE)_/.test(key))).toEqual([]);
  });

  it('the Role and Policy permissions are COMMON: either scope\'s role or policy may list them, and none is a platform-only code — the scope is the ACTOR\'s, never the code\'s', () => {
    for (const code of [
      ACTION_CODES.VIEW_POLICY,
      ACTION_CODES.CREATE_POLICY,
      ACTION_CODES.EDIT_POLICY,
      ACTION_CODES.DELETE_POLICY,
      ACTION_CODES.VIEW_ROLE,
      ACTION_CODES.CREATE_ROLE,
      ACTION_CODES.EDIT_ROLE,
      ACTION_CODES.DELETE_ROLE,
    ]) {
      expect(isAdministrationActionCode(code)).toBe(false);
      expect(isCodeAllowedInScope(code, RBAC_SCOPE.SYSTEM)).toBe(true);
      expect(isCodeAllowedInScope(code, RBAC_SCOPE.BUSINESS)).toBe(true);
    }
  });

  it('the system permission CATALOGUE (GET iam/resources) needs the policy VIEW permission and — inside IamService.findAllResources — a System-scope caller; the policy editor read (with-actions) accepts the policy permissions of either area', () => {
    expect(routeRoles(ResourceController.prototype.findAll)).toBeUndefined();
    expect(routePermissions(ResourceController.prototype.findAll)).toEqual([ACTION_CODES.VIEW_POLICY]);
    expect(routeRoles(ResourceController.prototype.findAllWithActions)).toBeUndefined();
    expect(routePermissions(ResourceController.prototype.findAllWithActions)).toEqual([
      ACTION_CODES.VIEW_POLICY,
      ACTION_CODES.CREATE_POLICY,
      ACTION_CODES.EDIT_POLICY,
    ]);
  });

  it('there is no role-name gate left on the catalogue: RolesGuard passes the route for any staff role and the permission guard decides (there is no blanket bypass for any name)', () => {
    for (const roleName of ['SUPER_ADMIN', 'BUSINESS_ADMIN', 'FINANCE', 'Platform Auditor']) {
      expect(rolesGuard.canActivate(mockContext(ResourceController, ResourceController.prototype.findAll, roleName))).toBe(true);
    }
  });
});
