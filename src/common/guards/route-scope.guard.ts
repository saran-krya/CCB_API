import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { CONTEXT_FROM_HEADER_ONLY_KEY, ROUTE_SCOPE_KEY, RouteScopeKind } from '../decorators/route-scope.decorator';
import { AuthPrincipal } from '../../auth/interfaces/authenticated-user.interface';
import { PRINCIPAL_TYPE } from '../constants/auth.constants';
import { actorFrom, workingScope } from '../security/actor';
import { isAdministratorRoleName } from '../security/administrator-roles';
import { RBAC_SCOPE } from '../constants/rbac-scope.constants';
import { activeContextOf, decideRouteScope } from '../security/route-scope';

/**
 * ROUTE-LEVEL SCOPE AUTHORIZATION — the last guard of the global chain (JwtAuthGuard -> CustomerAccessGuard -> PasswordChangeGuard -> MfaEnforcementGuard -> RolesGuard -> PermissionGuard -> this).
 *
 * It asks one question of a signed-in STAFF request: does the route's administration area (`@RouteScope`: SYSTEM, BUSINESS, SHARED or SELF) match the area this caller is working in?
 *   - every caller except the SUPER_ADMIN works in its OWN area (a holder of a system role: System; everybody else: Business) — the request cannot change that;
 *   - the SUPER_ADMIN works in the ACTIVE CONTEXT its request names (`X-CCB-Scope` / `?scope=`): a missing or invalid context is refused on every route that has an area, and on a SYSTEM or
 *     BUSINESS route the context must be that route's area. It is restricted to the area it is in, exactly like everybody else.
 *
 * It is ADDITIVE. It never grants: it runs only after RolesGuard and PermissionGuard have admitted the request, so the permission (or role) rule stays mandatory and a request this guard admits is still
 * one the permission guards admitted. It deliberately does not re-implement them. It does not touch @Public routes (sign-in, the setup status, webhooks, health) or customer-portal sessions (their own
 * guard, CustomerAccessGuard, decides which routes they may call).
 *
 * A staff route with no `@RouteScope` is refused and logged: a new endpoint is closed until someone chooses its area (the route-scope spec fails the build for it first).
 */
@Injectable()
export class RouteScopeGuard implements CanActivate {
  private readonly logger = new Logger(RouteScopeGuard.name);

  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const targets = [context.getHandler(), context.getClass()];

    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets)) return true;

    const request = context.switchToHttp().getRequest<{ user?: AuthPrincipal; headers?: Record<string, unknown>; query?: Record<string, unknown> }>();
    const user = request.user;

    // JwtAuthGuard authenticates every non-public route, so a missing principal is never expected — and never allowed.
    if (!user) return false;

    // A customer session has no administration area; CustomerAccessGuard / PermissionGuard already decided which routes it may call.
    if (user.type === PRINCIPAL_TYPE.CUSTOMER) return true;

    const roleNames = user.roleNames ?? [user.roleName];
    const superAdmin = roleNames.some(isAdministratorRoleName);
    // workingScope() of an actor that names no context is its OWN scope for everybody but the SUPER_ADMIN (whose scope is the context, decided below).
    const ownScope = workingScope(actorFrom(user)) ?? RBAC_SCOPE.BUSINESS;

    const decision = decideRouteScope({
      routeScope: this.reflector.getAllAndOverride<RouteScopeKind | undefined>(ROUTE_SCOPE_KEY, targets),
      superAdmin,
      ownScope,
      // A route whose own `?scope=` is not an area (the attribute list's attribute scope) names its context in the header alone — @ContextFromHeaderOnly. Every other route reads both carriers.
      context: activeContextOf(request, this.reflector.getAllAndOverride<boolean>(CONTEXT_FROM_HEADER_ONLY_KEY, targets) === true),
    });
    if (decision.allowed) return true;

    this.logger.warn(`Denied ${context.getClass().name}.${context.getHandler().name}: ${decision.code}${superAdmin ? ' (SUPER_ADMIN)' : ''}.`);
    throw new ForbiddenException({ code: decision.code, message: decision.message });
  }
}
