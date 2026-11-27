import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RouteScopeGuard } from './route-scope.guard';
import { ContextFromHeaderOnly, ROUTE_SCOPE, RouteScope } from '../decorators/route-scope.decorator';
import { Public } from '../decorators/public.decorator';
import { ROLES } from '../constants/global';
import { PRINCIPAL_TYPE } from '../constants/auth.constants';
import { ROUTE_SCOPE_DENIAL } from '../security/route-scope';

// RouteScopeGuard reads the REAL decorator metadata off a probe controller through the real Reflector. It is the last guard of the chain and only ever ADDS a refusal: these tests cover the scope
// decision per caller; that the permission rule still applies is PermissionGuard's own spec (the two are independent guards in auth.module.ts).

@RouteScope(ROUTE_SCOPE.BUSINESS)
class ProbeController {
  business() {}

  @RouteScope(ROUTE_SCOPE.SYSTEM)
  system() {}

  @RouteScope(ROUTE_SCOPE.SHARED)
  shared() {}

  @RouteScope(ROUTE_SCOPE.SELF)
  self() {}

  @Public()
  login() {}
}

class ForgottenController {
  forgotten() {}
}

/** A shared list whose own `?scope=` is not an administration area — the shape of GET /attributes (`scope=system|module` filters the attributes). */
@RouteScope(ROUTE_SCOPE.SHARED)
@ContextFromHeaderOnly()
class HeaderOnlyController {
  list() {}
}

/** The marker on ONE handler of a controller that does not carry it. */
@RouteScope(ROUTE_SCOPE.SHARED)
class MixedController {
  @ContextFromHeaderOnly()
  filtered() {}

  ordinary() {}
}

/** The marker changes what is read, never which area the route belongs to. */
@RouteScope(ROUTE_SCOPE.SYSTEM)
@ContextFromHeaderOnly()
class HeaderOnlySystemController {
  system() {}
}

const staff = (roleName: string, extra: Record<string, unknown> = {}) => ({ type: 'staff', sub: 1, email: 'a@b.c', roleId: 1, roleName, roleNames: [roleName], ...extra });
const SUPER_ADMIN = staff(ROLES.SUPER_ADMIN);
const SYSTEM_ADMIN = staff(ROLES.SYSTEM_ADMIN, { platformScope: true });
const BUSINESS_ADMIN = staff(ROLES.BUSINESS_ADMIN);
const BILLING_USER = staff('Billing Manager');
const CUSTOMER = { type: PRINCIPAL_TYPE.CUSTOMER, sub: 9, email: 'c@d.e' };

function contextOf(controller: new () => object, handler: string, request: { user?: unknown; headers?: Record<string, unknown>; query?: Record<string, unknown> }): ExecutionContext {
  return {
    getHandler: () => (controller.prototype as Record<string, () => void>)[handler],
    getClass: () => controller,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

describe('RouteScopeGuard', () => {
  const guard = new RouteScopeGuard(new Reflector());
  const call = (handler: string, user: unknown, headers: Record<string, unknown> = {}, query: Record<string, unknown> = {}, controller: new () => object = ProbeController) =>
    guard.canActivate(contextOf(controller, handler, { user, headers, query }));
  const refusal = (fn: () => unknown): unknown => {
    try {
      fn();
    } catch (error) {
      expect(error).toBeInstanceOf(ForbiddenException);
      return (error as ForbiddenException).getResponse();
    }
    throw new Error('expected a 403');
  };

  it('does not touch a @Public route', () => {
    expect(call('login', undefined)).toBe(true);
  });

  it('refuses a request with no principal (JwtAuthGuard makes that impossible; it is never allowed)', () => {
    expect(call('business', undefined)).toBe(false);
  });

  it('leaves a customer-portal session to CustomerAccessGuard', () => {
    expect(call('business', CUSTOMER)).toBe(true);
  });

  it('closes a staff route that declared no scope', () => {
    expect(refusal(() => call('forgotten', BUSINESS_ADMIN, {}, {}, ForgottenController))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.UNCLASSIFIED });
    expect(refusal(() => call('forgotten', SUPER_ADMIN, { 'x-ccb-scope': 'system' }, {}, ForgottenController))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.UNCLASSIFIED });
  });

  it('a handler declaration wins over its class declaration', () => {
    expect(call('business', BUSINESS_ADMIN)).toBe(true); // the class says BUSINESS
    expect(refusal(() => call('system', BUSINESS_ADMIN))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.MISMATCH }); // the handler says SYSTEM
  });

  describe('SUPER_ADMIN — restricted to the active context', () => {
    it('System context: System and shared routes, not Business routes', () => {
      expect(call('system', SUPER_ADMIN, { 'x-ccb-scope': 'system' })).toBe(true);
      expect(call('shared', SUPER_ADMIN, { 'x-ccb-scope': 'system' })).toBe(true);
      expect(refusal(() => call('business', SUPER_ADMIN, { 'x-ccb-scope': 'system' }))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.MISMATCH });
    });

    it('Business context: Business and shared routes, not System routes', () => {
      expect(call('business', SUPER_ADMIN, { 'x-ccb-scope': 'business' })).toBe(true);
      expect(call('shared', SUPER_ADMIN, { 'x-ccb-scope': 'business' })).toBe(true);
      expect(refusal(() => call('system', SUPER_ADMIN, { 'x-ccb-scope': 'business' }))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.MISMATCH });
    });

    it('accepts the context from ?scope= as well (the routes whose DTO declares it), and the old `platform` spelling', () => {
      expect(call('system', SUPER_ADMIN, {}, { scope: 'system' })).toBe(true);
      expect(call('system', SUPER_ADMIN, {}, { scope: 'platform' })).toBe(true);
      expect(call('business', SUPER_ADMIN, {}, { scope: 'business' })).toBe(true);
    });

    it('a missing context is denied on System, Business and shared routes', () => {
      for (const handler of ['system', 'business', 'shared']) {
        expect(refusal(() => call(handler, SUPER_ADMIN))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.CONTEXT_REQUIRED });
      }
    });

    it('an invalid context — not a scope, or header and query disagreeing — is denied', () => {
      for (const handler of ['system', 'business', 'shared']) {
        expect(refusal(() => call(handler, SUPER_ADMIN, { 'x-ccb-scope': 'tenant' }))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.CONTEXT_INVALID });
        expect(refusal(() => call(handler, SUPER_ADMIN, { 'x-ccb-scope': 'system' }, { scope: 'business' }))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.CONTEXT_INVALID });
      }
    });

    it('its own session / account routes need no context', () => {
      expect(call('self', SUPER_ADMIN)).toBe(true);
    });
  });

  describe('every other staff caller — its own scope, whatever the request says', () => {
    it('SYSTEM_ADMIN (a system role): System, shared, self — never Business', () => {
      expect(call('system', SYSTEM_ADMIN)).toBe(true);
      expect(call('shared', SYSTEM_ADMIN)).toBe(true);
      expect(call('self', SYSTEM_ADMIN)).toBe(true);
      expect(refusal(() => call('business', SYSTEM_ADMIN))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.MISMATCH });
    });

    it('BUSINESS_ADMIN and a business role: Business, shared, self — never System', () => {
      for (const user of [BUSINESS_ADMIN, BILLING_USER]) {
        expect(call('business', user)).toBe(true);
        expect(call('shared', user)).toBe(true);
        expect(call('self', user)).toBe(true);
        expect(refusal(() => call('system', user))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.MISMATCH });
      }
    });

    it('naming a context does not widen it: a business user cannot enter a System route, a System-only administrator not a Business one', () => {
      expect(refusal(() => call('system', BUSINESS_ADMIN, { 'x-ccb-scope': 'system' }, { scope: 'system' }))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.MISMATCH });
      expect(refusal(() => call('business', SYSTEM_ADMIN, { 'x-ccb-scope': 'business' }, { scope: 'business' }))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.MISMATCH });
    });

    it('needs no context of its own on a shared route', () => {
      expect(call('shared', BUSINESS_ADMIN)).toBe(true);
      expect(call('shared', SYSTEM_ADMIN)).toBe(true);
    });
  });

  describe('a route whose own ?scope= is not an administration area (@ContextFromHeaderOnly — GET /attributes?scope=module)', () => {
    it('the SUPER_ADMIN is admitted on the header alone, whatever ?scope= says — the attribute list is not refused for naming its own scope', () => {
      for (const area of ['system', 'business']) {
        for (const scope of ['module', 'system', 'business']) {
          expect(call('list', SUPER_ADMIN, { 'x-ccb-scope': area }, { scope }, HeaderOnlyController)).toBe(true);
        }
      }
    });

    it('the same request on an ordinary route is the 403 this removes: the query is read there, and `module` is no administration area', () => {
      expect(refusal(() => call('shared', SUPER_ADMIN, { 'x-ccb-scope': 'business' }, { scope: 'module' }))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.CONTEXT_INVALID });
      expect(refusal(() => call('shared', SUPER_ADMIN, { 'x-ccb-scope': 'business' }, { scope: 'system' }))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.CONTEXT_INVALID });
    });

    it('the SUPER_ADMIN still has to NAME its area, in the header — a ?scope= does not stand in for it, and an invalid header is still refused', () => {
      expect(refusal(() => call('list', SUPER_ADMIN, {}, { scope: 'system' }, HeaderOnlyController))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.CONTEXT_REQUIRED });
      expect(refusal(() => call('list', SUPER_ADMIN, {}, { scope: 'module' }, HeaderOnlyController))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.CONTEXT_REQUIRED });
      expect(refusal(() => call('list', SUPER_ADMIN, { 'x-ccb-scope': 'tenant' }, { scope: 'module' }, HeaderOnlyController))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.CONTEXT_INVALID });
    });

    it('every other caller is unchanged — admitted on a shared route with or without a header, whatever ?scope= says', () => {
      for (const user of [SYSTEM_ADMIN, BUSINESS_ADMIN, BILLING_USER]) {
        expect(call('list', user, {}, { scope: 'module' }, HeaderOnlyController)).toBe(true);
        expect(call('list', user, { 'x-ccb-scope': 'business' }, { scope: 'system' }, HeaderOnlyController)).toBe(true);
      }
    });

    it('the marker on one handler leaves the controller\'s other handlers reading the query', () => {
      expect(call('filtered', SUPER_ADMIN, { 'x-ccb-scope': 'business' }, { scope: 'module' }, MixedController)).toBe(true);
      expect(refusal(() => call('ordinary', SUPER_ADMIN, { 'x-ccb-scope': 'business' }, { scope: 'module' }, MixedController))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.CONTEXT_INVALID });
    });

    it('it widens nobody: the route\'s own area still decides — a System route is closed to a business user and to a SUPER_ADMIN in the Business context, whatever ?scope= says', () => {
      expect(refusal(() => call('system', BUSINESS_ADMIN, { 'x-ccb-scope': 'system' }, { scope: 'system' }, HeaderOnlySystemController))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.MISMATCH });
      expect(refusal(() => call('system', SUPER_ADMIN, { 'x-ccb-scope': 'business' }, { scope: 'system' }, HeaderOnlySystemController))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.MISMATCH });
      expect(call('system', SUPER_ADMIN, { 'x-ccb-scope': 'system' }, { scope: 'business' }, HeaderOnlySystemController)).toBe(true);
    });
  });

  it('a multi-role principal that holds SUPER_ADMIN is the cross-scope identity (matched on the exact name, live)', () => {
    const multi = staff('Billing Manager', { roleNames: ['Billing Manager', ROLES.SUPER_ADMIN] });
    expect(refusal(() => call('business', multi))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.CONTEXT_REQUIRED });
    expect(call('business', multi, { 'x-ccb-scope': 'business' })).toBe(true);
  });
});
