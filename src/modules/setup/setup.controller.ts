import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { ADMINISTRATOR_ROLES } from '../../common/security/administrator-roles';
import { strictRateLimit } from '../../common/security/throttle-settings';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ChangeAdministratorEmailDto, CreateBusinessAdminDto, CreateSystemAdminDto, InitialSuperAdminDto } from './dto/setup.dto';
import { SetupService } from './setup.service';

/** Per-IP limit of the routes that send an invitation e-mail (on top of the global limit and the per-invitation cooldown and cap). */
const INVITATION_LIMIT = { default: { limit: 30, ttl: 60_000 } };

/**
 * The initial application setup (see SetupService). Two public routes exist, and only while an installation has no SUPER_ADMIN: the status the sign-in
 * page reads, and the token-gated creation of the first one (both strictly rate-limited). Everything else is for the super administrator
 * (`@Roles(SUPER_ADMIN)`) — the owner of the installation, who creates the system administrator and the business administrators. A business administrator (or a system administrator) is refused
 * by the role guard before any of these handlers runs. There is no "setup state" for the front end to read any more: the navigation is decided by the role alone (no console switch).
 */
@ApiBearerAuth()
@ApiTags('Setup')
@RouteScope(ROUTE_SCOPE.SYSTEM)
@Controller({ path: 'setup', version: '1' })
export class SetupController {
  constructor(private readonly setup: SetupService) {}

  @Public()
  @Throttle(strictRateLimit())
  @Get('status')
  @ApiOperation({ summary: 'Whether this installation still needs its first SUPER_ADMIN (and whether the initial setup is complete). Public.' })
  status() {
    return this.setup.publicStatus();
  }

  @Public()
  @Throttle(strictRateLimit())
  @Post('initial-super-admin')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Creates the first SUPER_ADMIN of an installation that has none. Public, gated by the one-time setup token printed in the API log.' })
  createInitialSuperAdmin(@Body() dto: InitialSuperAdminDto) {
    return this.setup.createInitialSuperAdmin(dto);
  }

  @Roles(...ADMINISTRATOR_ROLES)
  @Get('overview')
  @ApiOperation({ summary: 'The platform setup overview: every step with its checks, the business administrators, whether the setup can be completed.' })
  overview() {
    return this.setup.overview();
  }

  // The initial SYSTEM_ADMIN — the platform's own administrator. The request names no role and no policy: the API verifies (or provisions) the protected SYSTEM_ADMIN role and its system-managed
  // policy and assigns that role. Only the super administrator reaches it: a business administrator is refused by the role guard, whatever Users permissions it holds.
  @Roles(...ADMINISTRATOR_ROLES)
  @Throttle(INVITATION_LIMIT)
  @Post('system-admin')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary:
      'Creates the initial SYSTEM_ADMIN: the predefined, protected role and its system-managed policy are verified (or provisioned) and the role is assigned automatically. Invites by e-mail, or sets a temporary password.',
  })
  createSystemAdmin(@Body() dto: CreateSystemAdminDto, @CurrentUser() user: AuthenticatedUser) {
    return this.setup.createSystemAdmin(dto, user);
  }

  // The invitation of the system administrator that is still waiting to accept — the same four actions as the business administrator's below, on accounts that hold SYSTEM_ADMIN only.
  @Roles(...ADMINISTRATOR_ROLES)
  @Throttle(INVITATION_LIMIT)
  @Post('system-admin/:userId/invitation/resend')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Sends the system administrator's invitation again (pending or expired only). The earlier link stops working; the new one is valid for 24 hours." })
  resendSystemAdminInvitation(@Param('userId', ParseIntPipe) userId: number, @CurrentUser() user: AuthenticatedUser) {
    return this.setup.resendSystemAdminInvitation(userId, user);
  }

  @Roles(...ADMINISTRATOR_ROLES)
  @Post('system-admin/:userId/invitation/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Cancels the system administrator's pending invitation. Its link stops working at once; the account is kept." })
  cancelSystemAdminInvitation(@Param('userId', ParseIntPipe) userId: number, @CurrentUser() user: AuthenticatedUser) {
    return this.setup.cancelSystemAdminInvitation(userId, user);
  }

  @Roles(...ADMINISTRATOR_ROLES)
  @Throttle(INVITATION_LIMIT)
  @Post('system-admin/:userId/invitation/reissue')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Sends a NEW invitation to a system administrator whose earlier invitation was cancelled." })
  reissueSystemAdminInvitation(@Param('userId', ParseIntPipe) userId: number, @CurrentUser() user: AuthenticatedUser) {
    return this.setup.reissueSystemAdminInvitation(userId, user);
  }

  @Roles(...ADMINISTRATOR_ROLES)
  @Patch('system-admin/:userId/email')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Changes the e-mail address of a system administrator whose invitation was cancelled and who has not set up the account yet. Nothing else of the account." })
  changeSystemAdminEmail(@Param('userId', ParseIntPipe) userId: number, @Body() dto: ChangeAdministratorEmailDto, @CurrentUser() user: AuthenticatedUser) {
    return this.setup.changeSystemAdminEmail(userId, dto, user);
  }

  @Roles(...ADMINISTRATOR_ROLES)
  @Post('business-admin')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Creates the initial BUSINESS_ADMIN: the predefined role is found or created and assigned automatically. Invites by e-mail, or sets a temporary password.',
  })
  createBusinessAdmin(@Body() dto: CreateBusinessAdminDto, @CurrentUser() user: AuthenticatedUser) {
    return this.setup.createBusinessAdmin(dto, user);
  }

  // ANOTHER business administrator, added by the super administrator: the same flow, the same automatic role, no "one only" limit. Its invitation is the platform's (resend / cancel / reissue
  // below work on it too); once accepted, the account is the business's own.
  @Roles(...ADMINISTRATOR_ROLES)
  @Throttle(INVITATION_LIMIT)
  @Post('business-admins')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Adds another BUSINESS_ADMIN: the predefined role is found or created and assigned automatically. Invites by e-mail, or sets a temporary password.',
  })
  createAdditionalBusinessAdmin(@Body() dto: CreateBusinessAdminDto, @CurrentUser() user: AuthenticatedUser) {
    return this.setup.createAdditionalBusinessAdmin(dto, user);
  }

  // The invitation of the business administrator that is still waiting to accept. All three are the platform administrator's alone (`@Roles(SUPER_ADMIN)`, and the invitation
  // service refuses anyone else again): a business administrator, or anyone holding the Users permissions, cannot reach them.
  @Roles(...ADMINISTRATOR_ROLES)
  @Throttle(INVITATION_LIMIT)
  @Post('business-admin/:userId/invitation/resend')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Sends the business administrator's invitation again (pending or expired only). The earlier link stops working; the new one is valid for 24 hours." })
  resendBusinessAdminInvitation(@Param('userId', ParseIntPipe) userId: number, @CurrentUser() user: AuthenticatedUser) {
    return this.setup.resendBusinessAdminInvitation(userId, user);
  }

  @Roles(...ADMINISTRATOR_ROLES)
  @Post('business-admin/:userId/invitation/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Cancels the business administrator's pending invitation. Its link stops working at once; the account is kept." })
  cancelBusinessAdminInvitation(@Param('userId', ParseIntPipe) userId: number, @CurrentUser() user: AuthenticatedUser) {
    return this.setup.cancelBusinessAdminInvitation(userId, user);
  }

  // Corrects the address of a business administrator whose invitation was cancelled (nothing else of the account); the new invitation then goes to it.
  @Roles(...ADMINISTRATOR_ROLES)
  @Patch('business-admin/:userId/email')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Changes the e-mail address of a business administrator whose invitation was cancelled and who has not set up the account yet. Nothing else of the account." })
  changeBusinessAdminEmail(@Param('userId', ParseIntPipe) userId: number, @Body() dto: ChangeAdministratorEmailDto, @CurrentUser() user: AuthenticatedUser) {
    return this.setup.changeBusinessAdminEmail(userId, dto, user);
  }

  @Roles(...ADMINISTRATOR_ROLES)
  @Throttle(INVITATION_LIMIT)
  @Post('business-admin/:userId/invitation/reissue')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Sends a NEW invitation to a business administrator whose earlier invitation was cancelled." })
  reissueBusinessAdminInvitation(@Param('userId', ParseIntPipe) userId: number, @CurrentUser() user: AuthenticatedUser) {
    return this.setup.reissueBusinessAdminInvitation(userId, user);
  }

  @Roles(...ADMINISTRATOR_ROLES)
  @Post('complete')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Marks the initial setup complete (every required step must be done). Idempotent.' })
  complete(@CurrentUser() user: AuthenticatedUser) {
    return this.setup.complete(user);
  }
}
