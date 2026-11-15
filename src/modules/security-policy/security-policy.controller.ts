import { Body, Controller, Get, Patch } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ROLES } from '../../common/constants/global';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { UpdateSecurityPolicyDto } from './dto/update-security-policy.dto';
import { SecurityPolicyService } from './security-policy.service';

/**
 * Settings > System > Security Policy. `@Roles(SUPER_ADMIN)` — the same simple, non-delegable gate Phase 2/4
 * used for every other sensitive admin action (module catalog protection, password reset, audit export, …), not
 * a granular permission code: these values gate authentication/authorization itself, so they are the
 * installation's super administrator's alone, exactly like the rest of the Administration Console
 * (docs/SECURITY_HARDENING.md §12).
 */
@ApiBearerAuth()
@ApiTags('Security Policy')
@Controller({ path: 'security-policy', version: '1' })
@Roles(ROLES.SUPER_ADMIN)
export class SecurityPolicyController {
  constructor(private readonly securityPolicy: SecurityPolicyService) {}

  @Get()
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
