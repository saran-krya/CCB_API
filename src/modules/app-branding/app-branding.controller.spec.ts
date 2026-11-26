import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import { PERMISSION_KEY } from '../../common/decorators/permission.decorator';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { isAdministrationActionCode } from '../iam/administration-permissions';
import { AppBrandingController } from './app-branding.controller';

/**
 * Pins the exact precedent this route's design relies on: `getPublic` is reachable with no token at all (the sign-in page and the
 * application shell need it before any sign-in exists — the same `@Public()` precedent `AccountInvitationController.capability()` sets),
 * while reading or editing the administrator's view takes a PLATFORM permission (PLATFORM_CONFIG_VIEW / PLATFORM_CONFIG_MANAGE, docs/PLATFORM_RBAC.md) — held by SUPER_ADMIN, or by a platform
 * role a platform administrator grants it to; never by a business role.
 */
describe('AppBrandingController authorization', () => {
  it('getPublic is @Public() and carries no @Roles or @Permission restriction', () => {
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, AppBrandingController.prototype.getPublic)).toBe(true);
    expect(Reflect.getMetadata(ROLES_KEY, AppBrandingController.prototype.getPublic)).toBeUndefined();
    expect(Reflect.getMetadata(PERMISSION_KEY, AppBrandingController.prototype.getPublic)).toBeUndefined();
  });

  it('getSettings needs PLATFORM_CONFIG_VIEW (or MANAGE) and updateSettings PLATFORM_CONFIG_MANAGE; neither is @Public()', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, AppBrandingController.prototype.getSettings)).toEqual([ACTION_CODES.PLATFORM_CONFIG_VIEW, ACTION_CODES.PLATFORM_CONFIG_MANAGE]);
    expect(Reflect.getMetadata(PERMISSION_KEY, AppBrandingController.prototype.updateSettings)).toEqual([ACTION_CODES.PLATFORM_CONFIG_MANAGE]);
    for (const handler of [AppBrandingController.prototype.getSettings, AppBrandingController.prototype.updateSettings]) {
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined();
      expect(Reflect.getMetadata(ROLES_KEY, handler)).toBeUndefined();
    }
  });

  it('both permissions are platform permissions — a business policy can never list them', () => {
    for (const code of [ACTION_CODES.PLATFORM_CONFIG_VIEW, ACTION_CODES.PLATFORM_CONFIG_MANAGE]) expect(isAdministrationActionCode(code)).toBe(true);
  });
});
