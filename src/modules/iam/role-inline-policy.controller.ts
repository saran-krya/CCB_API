import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ROLES } from '../../common/constants/global';
import { CreatePolicyDto, UpdatePolicyDto } from './dto/policy.dto';
import { RoleInlinePolicyService } from './role-inline-policy.service';

/**
 * Inline policies are the BUSINESS side's (BUSINESS_ADMIN — and the SUPER_ADMIN, the one cross-scope identity, in its Business Administration), not delegable and never a SYSTEM_ADMIN's
 * (or any other platform-only role's): a role's inline policy IS "what everyone holding that role can do", so authoring one is as privilege-escalation-sensitive as authoring a shared
 * Policy. The BUSINESS_ADMIN holds every business permission and no policy can list a platform permission, so it can hand out nothing beyond the business; the SUPER_ADMIN's own
 * reach is wider, but a role's inline policy is a business policy all the same (statements are validated against the real catalog). The remaining rules (never on a role you
 * currently hold yourself, never on a platform role) live in RoleInlinePolicyService.
 */
@ApiBearerAuth()
@ApiTags('IAM Role Inline Policies')
@Roles(ROLES.BUSINESS_ADMIN, ROLES.SUPER_ADMIN)
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'roles/:roleId/inline-policies', version: '1' })
export class RoleInlinePolicyController {
  constructor(private readonly inlinePolicies: RoleInlinePolicyService) {}

  @Get()
  @ApiOperation({ summary: "A role's own inline policies, each with its statements (resource + action codes)." })
  findAll(@Param('roleId', ParseIntPipe) roleId: number) {
    return this.inlinePolicies.findAllForRole(roleId);
  }

  @Post()
  @ApiOperation({
    summary:
      "Creates an inline policy for ONE role. Its grants are enforced immediately for every current holder of the role, in addition to what the role's attached Policies grant.",
  })
  create(
    @Param('roleId', ParseIntPipe) roleId: number,
    @Body() dto: CreatePolicyDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.inlinePolicies.create(roleId, dto, user?.sub);
  }

  @Get(':policyId')
  @ApiOperation({ summary: "One of the role's inline policies, with its statements (resource + action codes)." })
  findOne(@Param('roleId', ParseIntPipe) roleId: number, @Param('policyId', ParseIntPipe) policyId: number) {
    return this.inlinePolicies.findOne(roleId, policyId);
  }

  @Patch(':policyId')
  @ApiOperation({
    summary:
      "Edits one of the role's inline policies (name, description and the full statement list). The new grants are enforced for every holder of the role on their next request.",
  })
  update(
    @Param('roleId', ParseIntPipe) roleId: number,
    @Param('policyId', ParseIntPipe) policyId: number,
    @Body() dto: UpdatePolicyDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.inlinePolicies.update(roleId, policyId, dto, user?.sub);
  }

  @Delete(':policyId')
  @ApiOperation({ summary: "Deletes one of the role's inline policies — its grants stop applying for every holder of the role on their next request." })
  remove(
    @Param('roleId', ParseIntPipe) roleId: number,
    @Param('policyId', ParseIntPipe) policyId: number,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.inlinePolicies.remove(roleId, policyId, user?.sub);
  }
}
