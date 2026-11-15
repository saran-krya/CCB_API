import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { ADMINISTRATOR_ROLES } from '../../common/security/administrator-roles';
import { EmailTemplateController } from './email-template.controller';

/**
 * Phase 5's new routes (`listVersions`/`restoreVersion`) must be gated by "whatever RBAC the existing
 * email-template endpoints already use" — not a new, hand-invented permission. This controller has always used
 * a single class-level `@Roles(...ADMINISTRATOR_ROLES)` (no route ever carries its own `@Roles`), so this suite
 * pins exactly that: the class-level rule exists, and NEITHER new route (nor any existing one) overrides it.
 */
describe('EmailTemplateController authorization', () => {
  it('carries a class-level @Roles(SUPER_ADMIN) (the console-wide administrator gate)', () => {
    expect(Reflect.getMetadata(ROLES_KEY, EmailTemplateController)).toEqual([...ADMINISTRATOR_ROLES]);
  });

  it('no route — old or new — carries its own @Roles: every route is governed by the class-level rule alone', () => {
    for (const name of Object.getOwnPropertyNames(EmailTemplateController.prototype)) {
      if (name === 'constructor') continue;
      expect(Reflect.getMetadata(ROLES_KEY, EmailTemplateController.prototype[name as keyof EmailTemplateController])).toBeUndefined();
    }
  });

  it('the two new version-history routes exist on the controller', () => {
    expect(typeof EmailTemplateController.prototype.listVersions).toBe('function');
    expect(typeof EmailTemplateController.prototype.restoreVersion).toBe('function');
  });
});
