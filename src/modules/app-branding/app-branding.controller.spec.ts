import { ROLES } from '../../common/constants/global';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { AppBrandingController } from './app-branding.controller';

/**
 * Pins the exact precedent this route's design relies on: `getPublic` is reachable with no token at all (the sign-in page and the
 * application shell need it before any sign-in exists — the same `@Public()` precedent `AccountInvitationController.capability()` sets),
 * while reading or editing the administrator's view is SUPER_ADMIN-only, matching `EmailTemplateController`'s own settings routes.
 */
describe('AppBrandingController authorization', () => {
  it('getPublic is @Public() and carries no @Roles restriction', () => {
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, AppBrandingController.prototype.getPublic)).toBe(true);
    expect(Reflect.getMetadata(ROLES_KEY, AppBrandingController.prototype.getPublic)).toBeUndefined();
  });

  it('getSettings and updateSettings are gated to SUPER_ADMIN and are NOT @Public()', () => {
    for (const handler of [AppBrandingController.prototype.getSettings, AppBrandingController.prototype.updateSettings]) {
      expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual([ROLES.SUPER_ADMIN]);
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined();
    }
  });
});
