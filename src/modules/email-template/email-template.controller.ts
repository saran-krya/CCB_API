import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { Body, Controller, Get, Param, ParseIntPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import {
  CreateEmailTemplateDto,
  EmailPreviewDto,
  EmailTemplateQueryDto,
  SetEmailTemplateActiveDto,
  UpdateEmailSettingsDto,
  UpdateEmailTemplateDto,
} from './dto/email-template.dto';
import { EmailAccess, EmailOwnershipService } from './email-ownership.service';
import { EmailTemplateService } from './email-template.service';

/** Per-IP limit of the two routes that render or send a message on request (on top of the global limit). */
const COMPOSE_LIMIT = { default: { limit: 30, ttl: 60_000 } };
const TEST_SEND_LIMIT = { default: { limit: 5, ttl: 60_000 } };

/** What a business administrator is told instead of a mail-server error: the SMTP connection is the platform administrator's, and its error text can name a host, a port or an account. */
export const SMTP_ERROR_FOR_BUSINESS = 'The test message could not be sent. Ask the platform administrator to check the e-mail (SMTP) configuration.';

/**
 * E-mail template management, split by OWNERSHIP (docs/EMAIL_ARCHITECTURE.md). There is no role gate: every route names the permission it needs, and a second check decides by the OWNER of the
 * event or template (EmailOwnershipService).
 *   - EMAIL_TEMPLATE_VIEW / _MANAGE — the BUSINESS side (BUSINESS_ADMIN and the roles it delegates to): customer, billing, workflow and operations templates.
 *   - EMAIL_PLATFORM_MANAGE — the PLATFORM side (SUPER_ADMIN alone): the system / authentication / account / security templates, the e-mail branding and the global defaults.
 * The two sides are SEPARATE: anyone with the business permissions only never sees, edits, resets, restores or tests a platform template and never sees an SMTP error; the platform administrator
 * (who holds no business e-mail permission) never sees, edits or tests a business template. A template nobody uses yet is open to either side until an event uses it. The SMTP connection itself is not on this controller.
 */
@ApiBearerAuth()
@ApiTags('Email Templates')
@RouteScope(ROUTE_SCOPE.SHARED)
@Controller({ path: 'email-templates', version: '1' })
export class EmailTemplateController {
  constructor(
    private readonly templates: EmailTemplateService,
    private readonly ownership: EmailOwnershipService,
  ) {}

  // The fixed paths are declared above ":id" so they are never read as a template id.

  @Get('meta')
  @Permission(ACTION_CODES.EMAIL_TEMPLATE_VIEW, ACTION_CODES.EMAIL_PLATFORM_MANAGE)
  @ApiOperation({ summary: 'The supported placeholders and languages, the built-in template keys, and whether the HTML sanitizer is installed.' })
  getMeta() {
    return this.templates.getMeta();
  }

  @Get('settings')
  @Permission(ACTION_CODES.EMAIL_PLATFORM_MANAGE)
  @ApiOperation({ summary: 'The e-mail branding in use: company name (and where it comes from), logo, header and button colours, footer text. Platform administrator only.' })
  @RouteScope(ROUTE_SCOPE.SYSTEM)
  async getSettings(@CurrentUser() user?: AuthenticatedUser) {
    this.ownership.assertPlatformAccess(await this.ownership.accessOf(user));
    return this.templates.getSettings();
  }

  @Put('settings')
  @Permission(ACTION_CODES.EMAIL_PLATFORM_MANAGE)
  @ApiOperation({
    summary:
      'Saves the e-mail branding (SYSTEM attributes, created on first save). A setting left out is unchanged; an empty or null one goes back to its default. 400 with a message per invalid field. Platform administrator only.',
  })
  @RouteScope(ROUTE_SCOPE.SYSTEM)
  async updateSettings(@Body() dto: UpdateEmailSettingsDto, @CurrentUser() user: AuthenticatedUser) {
    // System Administration's only: a SUPER_ADMIN working in Business Administration holds the code but not the area
    this.ownership.assertPlatformAccess(await this.ownership.accessOf(user));
    return this.templates.updateSettings(dto, user);
  }

  @Post('preview')
  @Throttle(COMPOSE_LIMIT)
  @Permission(ACTION_CODES.EMAIL_TEMPLATE_VIEW, ACTION_CODES.EMAIL_PLATFORM_MANAGE)
  @ApiOperation({
    summary:
      "Renders the message on screen exactly as it would be sent, with sample values (the sample values of the event when `eventCode` is given, and then a placeholder that event does not supply is refused). Nothing is sent or saved. An event of the platform is for the platform administrator only.",
  })
  async preview(@Body() dto: EmailPreviewDto, @CurrentUser() user?: AuthenticatedUser) {
    if (dto.eventCode) this.ownership.assertMayAdminEvent(await this.ownership.accessOf(user), dto.eventCode);
    return this.templates.preview(dto);
  }

  @Post('test-send')
  @Throttle(TEST_SEND_LIMIT)
  @Permission(ACTION_CODES.EMAIL_TEMPLATE_MANAGE, ACTION_CODES.EMAIL_PLATFORM_MANAGE)
  @ApiOperation({ summary: "Sends the rendered sample (with the sample values of the event when `eventCode` is given) to the signed-in administrator's own address only, through the one global SMTP connection." })
  async sendTest(@Body() dto: EmailPreviewDto, @CurrentUser() user: AuthenticatedUser) {
    const access = await this.ownership.accessOf(user);
    if (dto.eventCode) this.ownership.assertMayAdminEvent(access, dto.eventCode);
    return this.hideSmtpError(access, await this.templates.sendTest(dto, user));
  }

  @Get()
  @Permission(ACTION_CODES.EMAIL_TEMPLATE_VIEW, ACTION_CODES.EMAIL_PLATFORM_MANAGE)
  @ApiOperation({ summary: 'The templates of the administration area the request works in: the System ones for System Administration, the Business ones for Business Administration (a SUPER_ADMIN names its area with ?scope=system|business). Unclassified templates are in neither.' })
  async list(@Query() query: EmailTemplateQueryDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.ownership.visibleTemplates(await this.ownership.accessOf(user), await this.templates.list(query));
  }

  @Post()
  @Permission(ACTION_CODES.EMAIL_TEMPLATE_MANAGE, ACTION_CODES.EMAIL_PLATFORM_MANAGE)
  async create(@Body() dto: CreateEmailTemplateDto, @CurrentUser() user: AuthenticatedUser) {
    // Decided before anything is written: a key one side owns is that side's to extend; a NEW key is stamped with the area the request works in (the creator's — never the body's).
    const scope = await this.ownership.scopeForCreate(await this.ownership.accessOf(user), dto.key);
    const created = await this.templates.create(dto, user);
    await this.ownership.stampScope(dto.key, scope);
    return created;
  }

  @Get(':id')
  @Permission(ACTION_CODES.EMAIL_TEMPLATE_VIEW, ACTION_CODES.EMAIL_PLATFORM_MANAGE)
  @ApiParam({ name: 'id', type: Number })
  async findOne(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.owned(id, user, () => this.templates.findOne(id));
  }

  @Patch(':id')
  @Permission(ACTION_CODES.EMAIL_TEMPLATE_MANAGE, ACTION_CODES.EMAIL_PLATFORM_MANAGE)
  @ApiParam({ name: 'id', type: Number })
  async update(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateEmailTemplateDto, @CurrentUser() user: AuthenticatedUser) {
    return this.owned(id, user, () => this.templates.update(id, dto, user));
  }

  @Patch(':id/active')
  @Permission(ACTION_CODES.EMAIL_TEMPLATE_MANAGE, ACTION_CODES.EMAIL_PLATFORM_MANAGE)
  @ApiParam({ name: 'id', type: Number })
  @ApiOperation({
    summary:
      'Switches a template on or off. A template that is off is ignored when mail is sent: the built-in default is used instead. The state it replaces is saved as a version first (like an edit), and only when the state really changes.',
  })
  async setActive(@Param('id', ParseIntPipe) id: number, @Body() dto: SetEmailTemplateActiveDto, @CurrentUser() user: AuthenticatedUser) {
    return this.owned(id, user, () => this.templates.setActive(id, dto.isActive, user));
  }

  @Post(':id/reset')
  @Permission(ACTION_CODES.EMAIL_TEMPLATE_MANAGE, ACTION_CODES.EMAIL_PLATFORM_MANAGE)
  @ApiParam({ name: 'id', type: Number })
  @ApiOperation({ summary: 'Puts a built-in template back to the subject and body it shipped with.' })
  async reset(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthenticatedUser) {
    return this.owned(id, user, () => this.templates.resetToDefault(id, user));
  }

  @Get(':id/versions')
  @Permission(ACTION_CODES.EMAIL_TEMPLATE_VIEW, ACTION_CODES.EMAIL_PLATFORM_MANAGE)
  @ApiParam({ name: 'id', type: Number })
  @ApiOperation({
    summary:
      "This template's past versions, newest first. A version is saved automatically every time the name, subject, body or active state actually changes (an edit, a reset to default, or a rollback) — never on a no-op save.",
  })
  async listVersions(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.owned(id, user, () => this.templates.listVersions(id));
  }

  @Post(':id/versions/:versionId/restore')
  @Permission(ACTION_CODES.EMAIL_TEMPLATE_MANAGE, ACTION_CODES.EMAIL_PLATFORM_MANAGE)
  @ApiParam({ name: 'id', type: Number })
  @ApiParam({ name: 'versionId', type: Number })
  @ApiOperation({
    summary:
      'Makes a past version the current content again. Never destructive: the content it replaces is itself saved as a new version first, so nothing is ever lost by restoring.',
  })
  async restoreVersion(@Param('id', ParseIntPipe) id: number, @Param('versionId', ParseIntPipe) versionId: number, @CurrentUser() user: AuthenticatedUser) {
    return this.owned(id, user, () => this.templates.restoreVersion(id, versionId, user));
  }

  /** Runs `action` once the template `id` is known to be one the caller may administer (404 when it does not exist, 403 when it belongs to the platform and the caller is not the platform administrator). */
  private async owned<T>(id: number, user: AuthenticatedUser | undefined, action: () => Promise<T>): Promise<T> {
    const template = await this.templates.findOne(id);
    await this.ownership.assertMayAdminTemplateKey(await this.ownership.accessOf(user), template.key);
    return action();
  }

  private hideSmtpError<T extends { error?: string }>(access: EmailAccess, result: T): T {
    return access.platform || !result.error ? result : { ...result, error: SMTP_ERROR_FOR_BUSINESS };
  }
}
