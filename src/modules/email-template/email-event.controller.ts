import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { Body, Controller, Get, Param, Post, Put, BadRequestException } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { EmailEventPreviewDto, UpdateEmailEventBindingDto } from './dto/email-event.dto';
import { EmailEventAdminService } from './email-event-admin.service';
import { EmailEventBindingService } from './email-event-binding.service';
import { EMAIL_EVENT_MESSAGE } from './email-event.constants';
import { EMAIL_EVENT_CODE_PATTERN } from './email-events';
import { EmailAccess, EmailOwnershipService } from './email-ownership.service';
import { SMTP_ERROR_FOR_BUSINESS } from './email-template.controller';

/** Per-IP limits of the two routes that render or send a message on request (on top of the global limit) — the same as the template routes. */
const COMPOSE_LIMIT = { default: { limit: 30, ttl: 60_000 } };
const TEST_SEND_LIMIT = { default: { limit: 5, ttl: 60_000 } };

/** An event code in a URL is checked for its shape before anything looks it up, so no arbitrary text reaches a query or a log line. */
function eventCode(code: string): string {
  if (!EMAIL_EVENT_CODE_PATTERN.test(code)) throw new BadRequestException(EMAIL_EVENT_MESSAGE.UNKNOWN_EVENT);
  return code;
}

/**
 * Which template each e-mail event sends, split by OWNERSHIP (docs/EMAIL_ARCHITECTURE.md). No role gate: every route names its permission, and the OWNER of the event decides the rest.
 *   - EMAIL_EVENT_VIEW / EMAIL_EVENT_ASSIGN — the BUSINESS side (customer, billing, workflow, operations events): the business administrator and the roles it delegates to.
 *   - EMAIL_PLATFORM_MANAGE — the PLATFORM side (SUPER_ADMIN alone): the system, authentication, account and security events.
 * The two sides are SEPARATE: a business administrator sees only the business events (and, in each, only the templates it may use), the platform administrator only the platform events, and an event of
 * the other side answers 403 on every route (the platform administrator holds no business e-mail permission). No route returns a recipient's address: the
 * counts are per event, history shows administrators, and a test goes to the caller's own address through the one global SMTP connection.
 */
@ApiBearerAuth()
@ApiTags('Email Events')
@RouteScope(ROUTE_SCOPE.SHARED)
@Controller({ path: 'email-events', version: '1' })
export class EmailEventController {
  constructor(
    private readonly admin: EmailEventAdminService,
    private readonly bindings: EmailEventBindingService,
    private readonly ownership: EmailOwnershipService,
  ) {}

  @Get()
  @Permission(ACTION_CODES.EMAIL_EVENT_VIEW, ACTION_CODES.EMAIL_PLATFORM_MANAGE)
  @ApiOperation({
    summary:
      'The e-mail events the caller administers (every event for the platform administrator, the business ones for everyone else), each with its current assignment, the templates that are compatible with it, what each language would send now, the placeholders it supplies (with samples), its owner, whether it is mandatory or reserved, and the number of e-mails sent / failed in the last 24 hours.',
  })
  async list(@CurrentUser() user?: AuthenticatedUser) {
    const access = await this.ownership.accessOf(user);
    const all = await this.admin.list();
    // each side is offered ITS events only and, in each, the templates it may use: a template used by the other side's events is never a choice
    const owners = await this.ownership.templateOwners();
    return {
      ...all,
      events: this.ownership
        .visibleEvents(access, all.events)
        .map((event) => ({ ...event, compatibleTemplates: event.compatibleTemplates.filter((template) => this.ownership.canAdminTemplate(access, template.key, owners)) })),
    };
  }

  @Put(':code/binding')
  @Permission(ACTION_CODES.EMAIL_EVENT_ASSIGN, ACTION_CODES.EMAIL_PLATFORM_MANAGE)
  @ApiParam({ name: 'code', type: String, example: 'CUSTOMER_ACTIVATION_LINK' })
  @ApiOperation({
    summary:
      'Assigns a template (by key) to an event and/or switches an optional event on or off. 400 when the template uses a placeholder the event does not supply (the message names it), when a MANDATORY event is being switched off or its template drops a required placeholder (the message names it), or when the event is reserved. 403 for an event or template of the platform when the caller is not the platform administrator. 404 for an unknown event or template key. Audited.',
  })
  async assign(@Param('code') code: string, @Body() dto: UpdateEmailEventBindingDto, @CurrentUser() user: AuthenticatedUser) {
    await this.ownership.assertMayAssign(await this.ownership.accessOf(user), eventCode(code), dto.templateKey);
    await this.bindings.assign(eventCode(code), dto, user);
    return this.admin.get(code);
  }

  @Post(':code/preview')
  @Throttle(COMPOSE_LIMIT)
  @Permission(ACTION_CODES.EMAIL_EVENT_VIEW, ACTION_CODES.EMAIL_PLATFORM_MANAGE)
  @ApiParam({ name: 'code', type: String })
  @ApiOperation({ summary: "Renders what the event would send in a language, from the event's own sample values. Nothing is sent or saved." })
  async preview(@Param('code') code: string, @Body() dto: EmailEventPreviewDto, @CurrentUser() user?: AuthenticatedUser) {
    await this.ownership.assertMayAssign(await this.ownership.accessOf(user), eventCode(code), dto.templateKey);
    return this.admin.preview(eventCode(code), dto);
  }

  @Post(':code/test-send')
  @Throttle(TEST_SEND_LIMIT)
  @Permission(ACTION_CODES.EMAIL_EVENT_ASSIGN, ACTION_CODES.EMAIL_PLATFORM_MANAGE)
  @ApiParam({ name: 'code', type: String })
  @ApiOperation({ summary: "Sends that preview to the signed-in administrator's own address only. It is not counted in the event's sent / failed figures. A mail-server error is shown to the platform administrator only." })
  async testSend(@Param('code') code: string, @Body() dto: EmailEventPreviewDto, @CurrentUser() user: AuthenticatedUser) {
    const access = await this.ownership.accessOf(user);
    await this.ownership.assertMayAssign(access, eventCode(code), dto.templateKey);
    return this.hideSmtpError(access, await this.admin.testSend(eventCode(code), dto, user));
  }

  @Get(':code/history')
  @Permission(ACTION_CODES.EMAIL_EVENT_VIEW, ACTION_CODES.EMAIL_PLATFORM_MANAGE)
  @ApiParam({ name: 'code', type: String })
  @ApiOperation({ summary: "The event's assignment changes, newest first: who, when, and the template and on/off state before and after." })
  async history(@Param('code') code: string, @CurrentUser() user?: AuthenticatedUser) {
    this.ownership.assertMayAdminEvent(await this.ownership.accessOf(user), eventCode(code));
    return this.admin.history(eventCode(code));
  }

  private hideSmtpError<T extends { error?: string }>(access: EmailAccess, result: T): T {
    return access.platform || !result.error ? result : { ...result, error: SMTP_ERROR_FOR_BUSINESS };
  }
}
