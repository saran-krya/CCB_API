import { SetMetadata } from '@nestjs/common';

/**
 * The administration area a route belongs to — the ROUTE-LEVEL half of scope authorization (docs/PLATFORM_RBAC.md §Route scope). Every staff route declares exactly one; RouteScopeGuard refuses a
 * staff request to a route that declares none (deny by default, like PermissionGuard does for a route with no authorization rule).
 *
 *   SYSTEM   — System Administration only (settings, branding, security policy, SMTP, system audit, platform operations, the catalogue of screens / modules / actions, the initial setup). A business user
 *              can never reach it; the SUPER_ADMIN reaches it only while its ACTIVE CONTEXT is System.
 *   BUSINESS — Business Administration only (customers, meters, billing, tariffs, readings, workflow, business audit, ...). A System-only administrator can never reach it; the SUPER_ADMIN reaches it
 *              only while its ACTIVE CONTEXT is Business.
 *   SHARED   — one route that serves both areas and decides WHICH records / which part of itself per request from the caller's scope (users, roles, policies, invitations, e-mail templates and events,
 *              lookup values, attributes, global search, reading-source / integration-source records). Every caller may use it; the SUPER_ADMIN must still NAME its active context (it is what the
 *              service works in).
 *   SELF     — the caller's OWN session / account / preferences / navigation, and the customer portal: it has no administration area, so it needs no context (and the SUPER_ADMIN needs none either).
 *
 * @Public routes need no declaration. The declaration NEVER replaces @Permission / @Roles / @Authenticated — it is an additional, mandatory check that runs after them (auth.module.ts).
 *
 * Put it on the controller class for its common scope and on a handler to override it (a handler's declaration wins over its class's).
 */
export const ROUTE_SCOPE = {
  SYSTEM: 'SYSTEM',
  BUSINESS: 'BUSINESS',
  SHARED: 'SHARED',
  SELF: 'SELF',
} as const;
export type RouteScopeKind = (typeof ROUTE_SCOPE)[keyof typeof ROUTE_SCOPE];

export const ROUTE_SCOPE_KEY = 'routeScope';

export const RouteScope = (scope: RouteScopeKind) => SetMetadata(ROUTE_SCOPE_KEY, scope);
