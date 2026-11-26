import { ACTION_CODES } from '../common/constants/action-codes.constants';
import { PERMISSION_KEY } from '../common/decorators/permission.decorator';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { isAdministrationActionCode } from '../modules/iam/administration-permissions';
import { SmtpSettingsController } from './smtp-settings.controller';

/**
 * RBAC pin for the SMTP Platform Settings routes (Phase 5): every route is a PLATFORM permission (docs/PLATFORM_RBAC.md) — reading the masked configuration needs PLATFORM_CONFIG_VIEW (or MANAGE), changing
 * it and sending a test message PLATFORM_CONFIG_MANAGE. SMTP credentials are sensitive, so these are never permissions a business role could be granted: only a platform role can hold them. See
 * `AppBrandingController authorization` (`app-branding.controller.spec.ts`) for the same style of test.
 */
describe('SmtpSettingsController authorization', () => {
  it('getConfig needs PLATFORM_CONFIG_VIEW (or MANAGE); updateConfig and sendTestEmail need PLATFORM_CONFIG_MANAGE', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, SmtpSettingsController.prototype.getConfig)).toEqual([ACTION_CODES.PLATFORM_CONFIG_VIEW, ACTION_CODES.PLATFORM_CONFIG_MANAGE]);
    for (const handler of [SmtpSettingsController.prototype.updateConfig, SmtpSettingsController.prototype.sendTestEmail]) {
      expect(Reflect.getMetadata(PERMISSION_KEY, handler)).toEqual([ACTION_CODES.PLATFORM_CONFIG_MANAGE]);
    }
    for (const handler of [SmtpSettingsController.prototype.getConfig, SmtpSettingsController.prototype.updateConfig, SmtpSettingsController.prototype.sendTestEmail]) {
      expect(Reflect.getMetadata(ROLES_KEY, handler)).toBeUndefined();
    }
  });

  it('both permissions are platform permissions — no business policy can list them', () => {
    for (const code of [ACTION_CODES.PLATFORM_CONFIG_VIEW, ACTION_CODES.PLATFORM_CONFIG_MANAGE]) expect(isAdministrationActionCode(code)).toBe(true);
  });
});

describe('SmtpSettingsController behaviour', () => {
  let smtpConfig: { getMaskedConfig: jest.Mock; updateConfig: jest.Mock; recordTestEmailAudit: jest.Mock };
  let mail: { send: jest.Mock; invalidateTransporter: jest.Mock };
  let controller: SmtpSettingsController;
  const actor = { sub: 42 } as never;

  beforeEach(() => {
    smtpConfig = {
      getMaskedConfig: jest.fn().mockResolvedValue({ host: 'smtp.example.com', port: 587, user: 'u', from: 'f@example.com', passwordSet: true, overrides: {} }),
      updateConfig: jest.fn().mockResolvedValue({ host: 'smtp.example.com', port: 587, user: 'u', from: 'f@example.com', passwordSet: true, overrides: {} }),
      recordTestEmailAudit: jest.fn().mockResolvedValue(undefined),
    };
    mail = { send: jest.fn().mockResolvedValue({ sent: true }), invalidateTransporter: jest.fn() };
    controller = new SmtpSettingsController(smtpConfig as never, mail as never);
  });

  it('getConfig reads through to SmtpConfigService.getMaskedConfig and never touches MailService', async () => {
    const result = await controller.getConfig();
    expect(smtpConfig.getMaskedConfig).toHaveBeenCalledTimes(1);
    expect(mail.send).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty('password');
  });

  it('updateConfig saves the change then invalidates the cached transporter so it takes effect immediately', async () => {
    const dto = { host: 'smtp.newhost.com' };
    await controller.updateConfig(dto as never, actor);
    expect(smtpConfig.updateConfig).toHaveBeenCalledWith(dto, 42);
    expect(mail.invalidateTransporter).toHaveBeenCalledTimes(1);
  });

  it('sendTestEmail sends through MailService.send (mocked here — never a real network call) and audits the result', async () => {
    const result = await controller.sendTestEmail({ to: 'admin@example.com' } as never, actor);
    expect(mail.send).toHaveBeenCalledWith(expect.objectContaining({ to: 'admin@example.com', purpose: 'SMTP configuration test' }));
    expect(smtpConfig.recordTestEmailAudit).toHaveBeenCalledWith('admin@example.com', { sent: true }, 42);
    expect(result).toEqual({ sent: true });
  });

  it('sendTestEmail reports (never swallows) a failure MailService.send returns', async () => {
    mail.send.mockResolvedValueOnce({ sent: false, error: 'connection refused' });
    const result = await controller.sendTestEmail({ to: 'admin@example.com' } as never, actor);
    expect(result).toEqual({ sent: false, error: 'connection refused' });
    expect(smtpConfig.recordTestEmailAudit).toHaveBeenCalledWith('admin@example.com', { sent: false, error: 'connection refused' }, 42);
  });
});
