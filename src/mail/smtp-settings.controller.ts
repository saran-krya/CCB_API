import { ROUTE_SCOPE, RouteScope } from '../common/decorators/route-scope.decorator';
import { Body, Controller, Get, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ACTION_CODES } from '../common/constants/action-codes.constants';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Permission } from '../common/decorators/permission.decorator';
import { SendTestEmailDto, UpdateSmtpConfigDto } from './dto/update-smtp-config.dto';
import { MailService } from './mail.service';
import { SmtpConfigService } from './smtp-config.service';

/**
 * Platform Settings → SMTP/mail server configuration (Phase 5). Every route here is a PLATFORM permission (docs/PLATFORM_RBAC.md): reading the masked configuration needs PLATFORM_CONFIG_VIEW,
 * changing it and sending a test message PLATFORM_CONFIG_MANAGE. A platform permission can be listed only by a platform policy and held only by a platform role (SUPER_ADMIN, or a platform role a
 * platform administrator created), never by a business role: SMTP credentials are sensitive and the mail server is the platform's. The RBAC guard chain (`JwtAuthGuard` → `RolesGuard` →
 * `PermissionGuard`) is global (see `auth.module.ts`), so `@Permission(...)` alone is enough.
 *
 * The real SMTP password is NEVER part of any response here — see `SmtpConfigService`'s own doc comment.
 */
@ApiBearerAuth()
@ApiTags('Platform Settings — SMTP')
@RouteScope(ROUTE_SCOPE.SYSTEM)
@Controller({ path: 'settings/smtp', version: '1' })
export class SmtpSettingsController {
  constructor(
    private readonly smtpConfig: SmtpConfigService,
    private readonly mail: MailService,
  ) {}

  @Get()
  @Permission(ACTION_CODES.PLATFORM_CONFIG_VIEW, ACTION_CODES.PLATFORM_CONFIG_MANAGE)
  @ApiOperation({ summary: 'Current SMTP configuration (platform permission) — the password is never returned, only whether one is set' })
  getConfig() {
    return this.smtpConfig.getMaskedConfig();
  }

  @Patch()
  @Permission(ACTION_CODES.PLATFORM_CONFIG_MANAGE)
  @ApiOperation({
    summary:
      'Update the SMTP configuration (platform permission). A field left out of the body is unchanged; null clears that field\'s override ' +
      '(falls back to its environment variable); omit `password` to keep the current one. Audit-logged — the password value itself is never ' +
      'written to the audit trail. Takes effect immediately, before the next e-mail send.',
  })
  async updateConfig(@Body() dto: UpdateSmtpConfigDto, @CurrentUser() user: AuthenticatedUser) {
    const result = await this.smtpConfig.updateConfig(dto, user.sub);
    // The config just changed (host/port/credentials and/or the "from" address) — a cached transporter built
    // from the PREVIOUS config must not keep being reused for the next send.
    this.mail.invalidateTransporter();
    return result;
  }

  @Post('test')
  @Permission(ACTION_CODES.PLATFORM_CONFIG_MANAGE)
  @ApiOperation({
    summary:
      'Send a real test message to the given address using whatever SMTP configuration (DB override or environment fallback) is currently ' +
      'active (platform permission). Reports success or the mail server\'s own failure reason — never swallowed.',
  })
  async sendTestEmail(@Body() dto: SendTestEmailDto, @CurrentUser() user: AuthenticatedUser): Promise<{ sent: boolean; error?: string }> {
    const result = await this.mail.send({
      to: dto.to,
      subject: 'CCB — SMTP test message',
      html: '<p>This is a test message sent from the CCB Platform Settings → SMTP configuration screen.</p><p>If you received this, the current SMTP configuration can deliver e-mail.</p>',
      text: 'This is a test message sent from the CCB Platform Settings -> SMTP configuration screen. If you received this, the current SMTP configuration can deliver e-mail.',
      purpose: 'SMTP configuration test',
    });
    await this.smtpConfig.recordTestEmailAudit(dto.to, result, user.sub);
    return result;
  }
}
