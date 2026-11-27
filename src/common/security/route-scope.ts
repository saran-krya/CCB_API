import { RBAC_SCOPE, RbacScope } from '../constants/rbac-scope.constants';
import { ROUTE_SCOPE, RouteScopeKind } from '../decorators/route-scope.decorator';
import { parseRequestedScope } from './actor';

/**
 * The pure rules of route-level scope authorization (RouteScopeGuard is only the HTTP adapter around them, so they are testable without a request).
 *
 * THE ACTIVE CONTEXT is the administration area a SUPER_ADMIN's request says it is working in — the one cross-scope identity chooses per request, everybody else works in its own area and the
 * request cannot change that. It is carried by the `X-CCB-Scope: system|business` header (any route) or by the `?scope=system|business` query parameter (the few routes whose DTO declares it);
 * a request may use either, and if it uses both they must agree. A route whose own `scope` query parameter is something else (the attribute list) opts out of the query with @ContextFromHeaderOnly.
 */

/** The request header that carries the active context. Lower-case: Node lower-cases incoming header names. */
export const ACTIVE_CONTEXT_HEADER = 'x-ccb-scope';
/** The same header as a browser client spells it (CORS allow-list). */
export const ACTIVE_CONTEXT_HEADER_NAME = 'X-CCB-Scope';

export type ActiveContext =
  /** No context was named. */
  | { status: 'none' }
  /** A valid context was named. */
  | { status: 'ok'; scope: RbacScope }
  /** Something was named, but it is not a scope, is repeated, or the header and the query disagree. */
  | { status: 'invalid' };

const isBlank = (value: unknown): boolean => value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

/** What one carrier (the header or the query) names: nothing, a scope, or garbage. */
function readCarrier(value: unknown): ActiveContext {
  if (isBlank(value)) return { status: 'none' };
  const scope = parseRequestedScope(value);
  return scope === undefined ? { status: 'invalid' } : { status: 'ok', scope };
}

/** The active context a request names, from the header and the query string together. A blank value is "nothing named" (the same meaning `?scope=` always had). */
export function resolveActiveContext(headerValue: unknown, queryValue: unknown): ActiveContext {
  const fromHeader = readCarrier(headerValue);
  const fromQuery = readCarrier(queryValue);
  if (fromHeader.status === 'invalid' || fromQuery.status === 'invalid') return { status: 'invalid' };
  if (fromHeader.status === 'ok' && fromQuery.status === 'ok') return fromHeader.scope === fromQuery.scope ? fromHeader : { status: 'invalid' };
  return fromHeader.status === 'ok' ? fromHeader : fromQuery;
}

/**
 * The active context of an Express-shaped request. `headerOnly` is for a route whose own `?scope=` means something else (@ContextFromHeaderOnly — the attribute list's `scope=system|module`): the
 * query is not read at all there, so a value that is no administration area can neither be refused as one nor disagree with the header.
 */
export function activeContextOf(request: { headers?: Record<string, unknown>; query?: Record<string, unknown> }, headerOnly = false): ActiveContext {
  return resolveActiveContext(request.headers?.[ACTIVE_CONTEXT_HEADER], headerOnly ? undefined : request.query?.scope);
}

/** Machine-readable codes of the 403s this check raises, so a client can tell a scope refusal from a missing permission. */
export const ROUTE_SCOPE_DENIAL = {
  UNCLASSIFIED: 'ROUTE_SCOPE_UNCLASSIFIED',
  CONTEXT_REQUIRED: 'ROUTE_SCOPE_CONTEXT_REQUIRED',
  CONTEXT_INVALID: 'ROUTE_SCOPE_CONTEXT_INVALID',
  MISMATCH: 'ROUTE_SCOPE_MISMATCH',
} as const;
export type RouteScopeDenialCode = (typeof ROUTE_SCOPE_DENIAL)[keyof typeof ROUTE_SCOPE_DENIAL];

export const ROUTE_SCOPE_MESSAGE = {
  UNCLASSIFIED: 'This route has not been assigned to System or Business Administration, so it is closed.',
  CONTEXT_REQUIRED: 'Name the administration area you are working in (X-CCB-Scope: system | business). The super administrator works in one area at a time.',
  CONTEXT_INVALID: 'The administration area named by this request is not valid (X-CCB-Scope / ?scope= must be system or business, and agree when both are sent).',
  SYSTEM_ROUTE: 'This route belongs to System Administration and is not available in Business Administration.',
  BUSINESS_ROUTE: 'This route belongs to Business Administration and is not available in System Administration.',
} as const;

export type RouteScopeDecision = { allowed: true } | { allowed: false; code: RouteScopeDenialCode; message: string };

const ALLOWED: RouteScopeDecision = { allowed: true };

const mismatch = (routeScope: RbacScope): RouteScopeDecision => ({
  allowed: false,
  code: ROUTE_SCOPE_DENIAL.MISMATCH,
  message: routeScope === RBAC_SCOPE.SYSTEM ? ROUTE_SCOPE_MESSAGE.SYSTEM_ROUTE : ROUTE_SCOPE_MESSAGE.BUSINESS_ROUTE,
});

export interface RouteScopeInput {
  /** What the route (or its controller) declared; undefined when it declared nothing. */
  routeScope: RouteScopeKind | undefined;
  /** Whether the caller is the SUPER_ADMIN — the one identity whose scope is its ACTIVE CONTEXT. */
  superAdmin: boolean;
  /** The scope every OTHER caller works in (a holder of a system role: SYSTEM; everybody else: BUSINESS). Ignored for the SUPER_ADMIN. */
  ownScope: RbacScope;
  /** What the request named (see resolveActiveContext). Ignored for everybody but the SUPER_ADMIN. */
  context: ActiveContext;
}

/**
 * The decision, in the order it is made:
 *   1. a route that declared nothing is closed (a forgotten declaration on a new endpoint is refused, not open);
 *   2. SELF routes have no administration area: everybody passes (the permission rule still applies, earlier in the chain);
 *   3. the SUPER_ADMIN must name a valid context on every other route, and on a SYSTEM or BUSINESS route it must be that route's area — so it is restricted to the context it is in;
 *   4. every other caller is held to its OWN scope on a SYSTEM or BUSINESS route (what its permission set already implied, now stated at the route) and the request cannot change that.
 */
export function decideRouteScope(input: RouteScopeInput): RouteScopeDecision {
  const { routeScope, superAdmin, ownScope, context } = input;
  if (routeScope === undefined) return { allowed: false, code: ROUTE_SCOPE_DENIAL.UNCLASSIFIED, message: ROUTE_SCOPE_MESSAGE.UNCLASSIFIED };
  if (routeScope === ROUTE_SCOPE.SELF) return ALLOWED;

  if (superAdmin) {
    if (context.status === 'invalid') return { allowed: false, code: ROUTE_SCOPE_DENIAL.CONTEXT_INVALID, message: ROUTE_SCOPE_MESSAGE.CONTEXT_INVALID };
    if (context.status === 'none') return { allowed: false, code: ROUTE_SCOPE_DENIAL.CONTEXT_REQUIRED, message: ROUTE_SCOPE_MESSAGE.CONTEXT_REQUIRED };
    if (routeScope === ROUTE_SCOPE.SHARED) return ALLOWED;
    return context.scope === routeScope ? ALLOWED : mismatch(routeScope);
  }

  if (routeScope === ROUTE_SCOPE.SHARED) return ALLOWED;
  return ownScope === routeScope ? ALLOWED : mismatch(routeScope);
}
