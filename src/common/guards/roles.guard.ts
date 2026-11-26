import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ROLES_KEY } from '../decorators/roles.decorator';
import { AuthPrincipal } from '../../auth/interfaces/authenticated-user.interface';
import { PRINCIPAL_TYPE } from '../constants/auth.constants';

/**
 * The role rule of a route: `@Roles(...)` lists the role names that may call it. There is NO blanket bypass for any role — SUPER_ADMIN included.
 *
 * SUPER_ADMIN is the owner of the installation and the one cross-scope identity — System Administration AND Business Administration: it reaches a role-guarded route because the route NAMES it
 * (`@Roles(...ADMINISTRATOR_ROLES)` / `@Roles(ROLES.SUPER_ADMIN)`, or alongside BUSINESS_ADMIN on the business's own editors), and it reaches nothing that does not. A route that names only another
 * role, or that is guarded by `@Permission(...)`, is closed to it unless its permission set holds the code — and its permission set is every action code but the business-approval ones
 * (IamService.getActionCodesGrantedByPoliciesForRoles; administration-permissions.ts). A SYSTEM_ADMIN's permission set is the platform's alone, a BUSINESS_ADMIN's the business's alone.
 *
 * A route without `@Roles` is not decided here (PermissionGuard decides: `@Permission`, `@Authenticated`, deny by default).
 */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredRoles = this.reflector.getAllAndOverride<string[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (!requiredRoles?.length) {
      return true;
    }

    const request = context.switchToHttp().getRequest<{ user?: AuthPrincipal }>();
    const user = request.user;

    // A customer session carries no roleName at all — every @Roles-guarded route today is
    // staff-only, so a customer token can never satisfy one.
    if (!user || user.type === PRINCIPAL_TYPE.CUSTOMER) {
      return false;
    }

    // The user's LIVE role names decide (JwtStrategy re-reads user_roles on every request) — never a
    // role claim from the JWT — so a role held as a SECONDARY role counts, and a role claim in a token
    // issued before the role was revoked grants nothing. `?? [roleName]` only covers a principal built
    // without `roleNames` (the live primary).
    const roleNames = user.roleNames ?? [user.roleName];

    // Exactly the roles the route names — no role passes a route that does not list it.
    return roleNames.some((roleName) => requiredRoles.includes(roleName));
  }
}
