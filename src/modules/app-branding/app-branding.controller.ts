import { Body, Controller, Get, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { ROLES } from '../../common/constants/global';
import { Roles } from '../../common/decorators/roles.decorator';
import { AppBrandingService } from './app-branding.service';
import { UpdateAppBrandingDto } from './dto/app-branding.dto';

/**
 * Application-wide UI branding (company/product display name, logo, favicon). A SEPARATE settings surface from "Email Templates" >
 * settings (`EmailTemplateController`), which controls the look of outgoing e-mail only.
 *
 * `GET /app-branding/public` is deliberately `@Public()`: the sign-in page and the application shell need the company name and asset
 * addresses before any sign-in has happened, the same precedent `AccountInvitationController.capability()` already sets for "a small
 * read that holds no secrets is safe before authentication". Everything else is for the installation's super administrator only — not a
 * delegable permission, the same rule `EmailTemplateController` applies to its own settings.
 */
@ApiTags('Application Branding')
@Controller({ path: 'app-branding', version: '1' })
export class AppBrandingController {
  constructor(private readonly branding: AppBrandingService) {}

  @Public()
  @Get('public')
  @ApiOperation({ summary: 'The company name, logo and favicon in use. Holds no secrets; safe to call before sign-in.' })
  getPublic() {
    return this.branding.getPublicBranding();
  }

  @ApiBearerAuth()
  @Roles(ROLES.SUPER_ADMIN)
  @Get()
  @ApiOperation({ summary: 'The branding in use, each value flagged as a stored override or the built-in default.' })
  getSettings() {
    return this.branding.getSettings();
  }

  @ApiBearerAuth()
  @Roles(ROLES.SUPER_ADMIN)
  @Put()
  @ApiOperation({
    summary: 'Saves the branding (the single settings row is created on first save). A field left out is unchanged; an empty or null one goes back to its default. 400 with a message per invalid field.',
  })
  updateSettings(@Body() dto: UpdateAppBrandingDto, @CurrentUser() user: AuthenticatedUser) {
    return this.branding.updateSettings(dto, user);
  }
}
