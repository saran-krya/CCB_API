import { RBAC_SCOPE } from '../constants/rbac-scope.constants';
import { ROUTE_SCOPE } from '../decorators/route-scope.decorator';
import { ActiveContext, activeContextOf, decideRouteScope, resolveActiveContext, ROUTE_SCOPE_DENIAL, RouteScopeInput } from './route-scope';

const SYSTEM_CTX: ActiveContext = { status: 'ok', scope: RBAC_SCOPE.SYSTEM };
const BUSINESS_CTX: ActiveContext = { status: 'ok', scope: RBAC_SCOPE.BUSINESS };
const NO_CTX: ActiveContext = { status: 'none' };
const BAD_CTX: ActiveContext = { status: 'invalid' };

const decide = (input: Partial<RouteScopeInput>) => decideRouteScope({ routeScope: ROUTE_SCOPE.SHARED, superAdmin: false, ownScope: RBAC_SCOPE.BUSINESS, context: NO_CTX, ...input });
const code = (input: Partial<RouteScopeInput>) => {
  const decision = decide(input);
  return decision.allowed ? 'ALLOWED' : decision.code;
};

describe('the active context a request names', () => {
  it('reads the header, the query, or both when they agree — either case, the old `platform` spelling included', () => {
    expect(resolveActiveContext('system', undefined)).toEqual(SYSTEM_CTX);
    expect(resolveActiveContext(undefined, 'BUSINESS')).toEqual(BUSINESS_CTX);
    expect(resolveActiveContext(' Business ', 'business')).toEqual(BUSINESS_CTX);
    expect(resolveActiveContext(undefined, 'platform')).toEqual(SYSTEM_CTX);
  });

  it('names nothing when both are absent or blank', () => {
    expect(resolveActiveContext(undefined, undefined)).toEqual(NO_CTX);
    expect(resolveActiveContext('', '  ')).toEqual(NO_CTX);
    expect(resolveActiveContext(null, null)).toEqual(NO_CTX);
  });

  it('is invalid when what is named is not a scope, is repeated, or the two carriers disagree', () => {
    expect(resolveActiveContext('tenant', undefined)).toEqual(BAD_CTX);
    expect(resolveActiveContext(undefined, 'both')).toEqual(BAD_CTX);
    expect(resolveActiveContext(undefined, ['system', 'business'])).toEqual(BAD_CTX);
    expect(resolveActiveContext('system', 'business')).toEqual(BAD_CTX);
    expect(resolveActiveContext('system', 'nonsense')).toEqual(BAD_CTX);
  });

  it('reads an Express-shaped request (header names are lower-case)', () => {
    expect(activeContextOf({ headers: { 'x-ccb-scope': 'business' }, query: {} })).toEqual(BUSINESS_CTX);
    expect(activeContextOf({ query: { scope: 'system' } })).toEqual(SYSTEM_CTX);
    expect(activeContextOf({})).toEqual(NO_CTX);
  });

  it('on a header-only route — its own ?scope= is something else, like the attribute list — the query is never read: not as the context, not as a conflict with the header', () => {
    // GET /attributes?scope=module|system filters the attributes themselves; it names no administration area
    for (const scope of ['module', 'system', 'business', 'anything']) {
      expect(activeContextOf({ headers: { 'x-ccb-scope': 'business' }, query: { scope } }, true)).toEqual(BUSINESS_CTX);
    }
    // the header is still the carrier and is still checked; a query cannot stand in for it
    expect(activeContextOf({ headers: { 'x-ccb-scope': 'tenant' }, query: { scope: 'system' } }, true)).toEqual(BAD_CTX);
    expect(activeContextOf({ query: { scope: 'system' } }, true)).toEqual(NO_CTX);
    // every other route reads both carriers, and they must agree
    expect(activeContextOf({ headers: { 'x-ccb-scope': 'business' }, query: { scope: 'module' } })).toEqual(BAD_CTX);
    expect(activeContextOf({ headers: { 'x-ccb-scope': 'business' }, query: { scope: 'system' } })).toEqual(BAD_CTX);
  });
});

describe('decideRouteScope', () => {
  it('closes a route that declared no scope — for everybody', () => {
    expect(code({ routeScope: undefined })).toBe(ROUTE_SCOPE_DENIAL.UNCLASSIFIED);
    expect(code({ routeScope: undefined, superAdmin: true, context: SYSTEM_CTX })).toBe(ROUTE_SCOPE_DENIAL.UNCLASSIFIED);
  });

  describe('SUPER_ADMIN — restricted to the context it is in', () => {
    it('SYSTEM route: only in the System context', () => {
      expect(code({ routeScope: ROUTE_SCOPE.SYSTEM, superAdmin: true, context: SYSTEM_CTX })).toBe('ALLOWED');
      expect(code({ routeScope: ROUTE_SCOPE.SYSTEM, superAdmin: true, context: BUSINESS_CTX })).toBe(ROUTE_SCOPE_DENIAL.MISMATCH);
    });

    it('BUSINESS route: only in the Business context', () => {
      expect(code({ routeScope: ROUTE_SCOPE.BUSINESS, superAdmin: true, context: BUSINESS_CTX })).toBe('ALLOWED');
      expect(code({ routeScope: ROUTE_SCOPE.BUSINESS, superAdmin: true, context: SYSTEM_CTX })).toBe(ROUTE_SCOPE_DENIAL.MISMATCH);
    });

    it('SHARED route: in either context, but a context must be named', () => {
      expect(code({ routeScope: ROUTE_SCOPE.SHARED, superAdmin: true, context: SYSTEM_CTX })).toBe('ALLOWED');
      expect(code({ routeScope: ROUTE_SCOPE.SHARED, superAdmin: true, context: BUSINESS_CTX })).toBe('ALLOWED');
    });

    it('a missing context is refused on every route that has an area', () => {
      for (const routeScope of [ROUTE_SCOPE.SYSTEM, ROUTE_SCOPE.BUSINESS, ROUTE_SCOPE.SHARED]) {
        expect(code({ routeScope, superAdmin: true, context: NO_CTX })).toBe(ROUTE_SCOPE_DENIAL.CONTEXT_REQUIRED);
      }
    });

    it('an invalid context is refused on every route that has an area', () => {
      for (const routeScope of [ROUTE_SCOPE.SYSTEM, ROUTE_SCOPE.BUSINESS, ROUTE_SCOPE.SHARED]) {
        expect(code({ routeScope, superAdmin: true, context: BAD_CTX })).toBe(ROUTE_SCOPE_DENIAL.CONTEXT_INVALID);
      }
    });

    it('a SELF route (its own session / account / preferences) needs no context', () => {
      for (const context of [NO_CTX, BAD_CTX, SYSTEM_CTX, BUSINESS_CTX]) expect(code({ routeScope: ROUTE_SCOPE.SELF, superAdmin: true, context })).toBe('ALLOWED');
    });
  });

  describe('everybody else — held to its OWN scope, whatever the request says', () => {
    it('a System-only administrator reaches SYSTEM, SHARED and SELF routes — never a BUSINESS one', () => {
      const base = { ownScope: RBAC_SCOPE.SYSTEM } as const;
      expect(code({ ...base, routeScope: ROUTE_SCOPE.SYSTEM })).toBe('ALLOWED');
      expect(code({ ...base, routeScope: ROUTE_SCOPE.SHARED })).toBe('ALLOWED');
      expect(code({ ...base, routeScope: ROUTE_SCOPE.SELF })).toBe('ALLOWED');
      expect(code({ ...base, routeScope: ROUTE_SCOPE.BUSINESS })).toBe(ROUTE_SCOPE_DENIAL.MISMATCH);
    });

    it('a business user reaches BUSINESS, SHARED and SELF routes — never a SYSTEM one', () => {
      const base = { ownScope: RBAC_SCOPE.BUSINESS } as const;
      expect(code({ ...base, routeScope: ROUTE_SCOPE.BUSINESS })).toBe('ALLOWED');
      expect(code({ ...base, routeScope: ROUTE_SCOPE.SHARED })).toBe('ALLOWED');
      expect(code({ ...base, routeScope: ROUTE_SCOPE.SELF })).toBe('ALLOWED');
      expect(code({ ...base, routeScope: ROUTE_SCOPE.SYSTEM })).toBe(ROUTE_SCOPE_DENIAL.MISMATCH);
    });

    it('a context in the request never widens anybody else — it is ignored, even a conflicting or invalid one', () => {
      expect(code({ ownScope: RBAC_SCOPE.BUSINESS, routeScope: ROUTE_SCOPE.SYSTEM, context: SYSTEM_CTX })).toBe(ROUTE_SCOPE_DENIAL.MISMATCH);
      expect(code({ ownScope: RBAC_SCOPE.SYSTEM, routeScope: ROUTE_SCOPE.BUSINESS, context: BUSINESS_CTX })).toBe(ROUTE_SCOPE_DENIAL.MISMATCH);
      expect(code({ ownScope: RBAC_SCOPE.BUSINESS, routeScope: ROUTE_SCOPE.BUSINESS, context: BAD_CTX })).toBe('ALLOWED');
      expect(code({ ownScope: RBAC_SCOPE.BUSINESS, routeScope: ROUTE_SCOPE.SHARED, context: NO_CTX })).toBe('ALLOWED');
    });
  });
});
