import { BadRequestException } from '@nestjs/common';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { APP_BRANDING_AUDIT_ACTION, APP_BRANDING_AUDIT_MODULE } from './app-branding.constants';
import { DEFAULT_APP_COMPANY_NAME, DEFAULT_APP_FAVICON_URL, DEFAULT_APP_LOGO_URL } from './app-branding';
import { AppBrandingService } from './app-branding.service';
import { AppBrandingSettings } from './entities/app-branding-settings.entity';

const principal: AuthenticatedUser = { sub: 42, email: 'admin@example.com', roleId: 1, roleName: 'SUPER_ADMIN', roleIds: [1], roleNames: ['SUPER_ADMIN'], type: 'staff' };

function build(row: AppBrandingSettings | null = null) {
  let stored = row;
  const repo = {
    findOneBy: jest.fn(async () => stored),
    create: jest.fn((partial: Partial<AppBrandingSettings>) => ({ ...partial }) as AppBrandingSettings),
    save: jest.fn(async (entity: AppBrandingSettings) => {
      stored = entity;
      return entity;
    }),
  };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const service = new AppBrandingService(repo as never, audit as never);
  return { service, repo, audit };
}

describe('AppBrandingService — default-fallback behaviour (no configuration at all)', () => {
  it('getPublicBranding returns exactly today\'s hardcoded values when no row exists — an unreachable/untouched config can never break the page', async () => {
    const { service } = build(null);
    await expect(service.getPublicBranding()).resolves.toEqual({
      companyName: DEFAULT_APP_COMPANY_NAME,
      logoUrl: DEFAULT_APP_LOGO_URL,
      faviconUrl: DEFAULT_APP_FAVICON_URL,
    });
  });

  it('getSettings flags every field as NOT custom when no row exists', async () => {
    const { service } = build(null);
    await expect(service.getSettings()).resolves.toEqual({
      companyName: DEFAULT_APP_COMPANY_NAME,
      logoUrl: DEFAULT_APP_LOGO_URL,
      faviconUrl: DEFAULT_APP_FAVICON_URL,
      companyNameIsCustom: false,
      logoUrlIsCustom: false,
      faviconUrlIsCustom: false,
    });
  });
});

describe('AppBrandingService — updateSettings', () => {
  it('refuses an invalid field with a 400 and saves nothing', async () => {
    const { service, repo } = build(null);
    await expect(service.updateSettings({ logoUrl: 'http://insecure.test/x.png' }, principal)).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('creates the single row (id 1) on first save, and records an audit entry naming the changed fields', async () => {
    const { service, repo, audit } = build(null);
    const result = await service.updateSettings({ companyName: 'Acme Metering', logoUrl: 'https://cdn.example.com/logo.png' }, principal);

    expect(result).toEqual({
      companyName: 'Acme Metering',
      logoUrl: 'https://cdn.example.com/logo.png',
      faviconUrl: DEFAULT_APP_FAVICON_URL,
      companyNameIsCustom: true,
      logoUrlIsCustom: true,
      faviconUrlIsCustom: false,
    });
    expect(repo.save).toHaveBeenCalledWith(expect.objectContaining({ id: 1, companyName: 'Acme Metering', logoUrl: 'https://cdn.example.com/logo.png', updatedBy: 42 }));
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        moduleName: APP_BRANDING_AUDIT_MODULE,
        entityId: 1,
        action: APP_BRANDING_AUDIT_ACTION.SETTINGS_CHANGED,
        performedBy: 42,
        newValue: expect.objectContaining({ changedFields: expect.arrayContaining(['companyName', 'logoUrl']) }),
      }),
    );
  });

  it('an empty/null value clears a stored override back to the default, and leaving a field out leaves it unchanged', async () => {
    const existing: AppBrandingSettings = {
      id: 1,
      companyName: 'Acme Metering',
      logoUrl: 'https://cdn.example.com/logo.png',
      faviconUrl: 'https://cdn.example.com/favicon.png',
      updatedBy: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const { service, repo } = build(existing);
    const result = await service.updateSettings({ companyName: null }, principal);

    expect(result.companyName).toBe(DEFAULT_APP_COMPANY_NAME);
    expect(result.companyNameIsCustom).toBe(false);
    // logoUrl/faviconUrl were left out of the request, so they must stay exactly as they were.
    expect(result.logoUrl).toBe('https://cdn.example.com/logo.png');
    expect(result.faviconUrl).toBe('https://cdn.example.com/favicon.png');
    expect(repo.save).toHaveBeenCalledWith(expect.objectContaining({ companyName: null, logoUrl: 'https://cdn.example.com/logo.png', faviconUrl: 'https://cdn.example.com/favicon.png' }));
  });

  it('does not write an audit entry when nothing actually changed', async () => {
    const existing: AppBrandingSettings = {
      id: 1,
      companyName: 'Acme Metering',
      logoUrl: null,
      faviconUrl: null,
      updatedBy: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const { service, audit } = build(existing);
    await service.updateSettings({ companyName: 'Acme Metering' }, principal);
    expect(audit.record).not.toHaveBeenCalled();
  });
});
