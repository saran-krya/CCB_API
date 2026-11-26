import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { readBoolean } from '../../config/runtime-config';
import { ENV_KEY } from '../../common/constants/env.constants';
import { ALLOW_PENDING_MFA_ENROLLMENT_KEY } from '../../common/decorators/allow-pending-mfa-enrollment.decorator';
import { AuthPrincipal } from '../interfaces/authenticated-user.interface';
import { PRINCIPAL_TYPE } from '../../common/constants/auth.constants';
import { isAdministratorRoleName } from '../../common/security/administrator-roles';

/** Machine-readable code of the 403 this guard raises — mirrors PASSWORD_CHANGE_REQUIRED exactly; the web app
 *  keys its redirect to the MFA-enrollment screen on it. */
export const MFA_ENROLLMENT_REQUIRED_CODE = 'MFA_ENROLLMENT_REQUIRED';

/**
 * Enforces MFA enrollment on SUPER_ADMIN accounts when `MFA_ENFORCE_FOR_SUPER_ADMIN=true` (X1 — "especially
 * for SUPER_ADMIN"). Unset/false (the default): MFA stays fully available to every staff account but entirely
 * optional, so an existing installation upgrading is never locked out by this release alone — an operator
 * turns enforcement on deliberately, the same opt-in shape as ENFORCE_SUPPORTED_NODE.
 *
 * A SUPER_ADMIN whose `mfaEnabled` is false (read live by JwtStrategy on every request, never from the token —
 * identical to PasswordChangeGuard's own mustChangePassword) may reach only @AllowPendingMfaEnrollment routes
 * and gets 403 MFA_ENROLLMENT_REQUIRED everywhere else. Every other role, and every customer session, passes
 * through untouched — this finding is scoped to SUPER_ADMIN, not every staff account.
 *
 * Registered in AuthModule right after PasswordChangeGuard (before the end-of-chain @Roles/@Permission
 * checks): resolving "can this session do anything at all right now" (account state) before "is this
 * particular route allowed" (authorization) is the same ordering PasswordChangeGuard already established.
 */
@Injectable()
export class MfaEnforcementGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    if (!readBoolean(process.env[ENV_KEY.MFA_ENFORCE_FOR_SUPER_ADMIN], false)) return true;

    const user = context.switchToHttp().getRequest<{ user?: AuthPrincipal }>().user;
    if (!user || user.type === PRINCIPAL_TYPE.CUSTOMER) return true;
    if (user.mfaEnabled) return true;
    if (!(user.roleNames ?? [user.roleName]).some(isAdministratorRoleName)) return true;

    const allowed = this.reflector.getAllAndOverride<boolean>(ALLOW_PENDING_MFA_ENROLLMENT_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (allowed) return true;

    throw new ForbiddenException({
      code: MFA_ENROLLMENT_REQUIRED_CODE,
      message: 'MFA is required for SUPER_ADMIN accounts on this installation. Enroll to continue.',
    });
  }
}
