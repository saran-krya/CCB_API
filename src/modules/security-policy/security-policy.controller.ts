import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { Body, Controller, Get, Patch } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { UpdateSecurityPolicyDto } from './dto/update-security-policy.dto';
import { SecurityPolicyService } from './security-policy.service';

/**
 * Settings > System > Security Policy. A PLATFORM permission (docs/PLATFORM_RBAC.md): these values gate authentication/authorization itself, so only a platform role can hold the
 * permission — PLATFORM_CONFIG_VIEW to read the policy, PLATFORM_CONFIG_MANAGE (the class default) to change it — exactly like the rest of the platform administration
 * (docs/SECURITY_HARDENING.md §12). No business role can hold either.
 */
@ApiBearerAuth()
@ApiTags('Security Policy')
@RouteScope(ROUTE_SCOPE.SYSTEM)
@Controller({ path: 'security-policy', version: '1' })
@Permission(ACTION_CODES.PLATFORM_CONFIG_MANAGE)
export class SecurityPolicyController {
  constructor(private readonly securityPolicy: SecurityPolicyService) {}

  @Get()
  @Permission(ACTION_CODES.PLATFORM_CONFIG_VIEW, ACTION_CODES.PLATFORM_CONFIG_MANAGE)
  @ApiOperation({
    summary:
      'The password / lockout / sign-in-rate-limit / refresh-token-lifetime policy: the system default, any admin override, the ' +
      'effective (enforced) value, and the safe [min, max] for each — SUPER_ADMIN only',
  })
  getPolicy() {
    return this.securityPolicy.getPolicy();
  }

  @Patch()
  @ApiOperation({
    summary:
      'Set or clear an override of the security policy. A field left out of the body is unchanged; null clears that field\'s ' +
      'override (the code/env default applies again). Every value is bounded to a safe [min, max] and the change is audit-logged.',
  })
  updatePolicy(@Body() dto: UpdateSecurityPolicyDto, @CurrentUser() user: AuthenticatedUser) {
    return this.securityPolicy.updatePolicy(dto, user);
  }
}
