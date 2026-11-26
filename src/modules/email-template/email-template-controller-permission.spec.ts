import { PERMISSION_KEY } from '../../common/decorators/permission.decorator';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { isAdministrationActionCode } from '../iam/administration-permissions';
import { EmailTemplateController, SMTP_ERROR_FOR_BUSINESS } from './email-template.controller';
import { BUSINESS_EMAIL_ACCESS, PLATFORM_EMAIL_ACCESS } from './email-ownership.service';

const { EMAIL_TEMPLATE_VIEW, EMAIL_TEMPLATE_MANAGE, EMAIL_PLATFORM_MANAGE } = ACTION_CODES;
const proto = EmailTemplateController.prototype as unknown as Record<string, object>;
const routes = Object.getOwnPropertyNames(EmailTemplateController.prototype).filter((name) => name !== 'constructor' && name !== 'owned' && name !== 'hideSmtpError');
const need = (name: string) => Reflect.getMetadata(PERMISSION_KEY, proto[name]) as string[] | undefined;

/**
 * E-mail is split by OWNERSHIP (docs/EMAIL_ARCHITECTURE.md): the platform administrator owns the system / authentication templates, the branding and the SMTP connection; the business
 * administrator owns the business templates. There is no role gate — every route names the permission it needs — and a second check decides by the OWNER of the template (EmailOwnershipService).
 */
describe('EmailTemplateController authorization', () => {
  it('has no role gate any more: access follows the permission, so the business administrator can reach the business routes', () => {
    expect(Reflect.getMetadata(ROLES_KEY, EmailTemplateController)).toBeUndefined();
    for (const name of routes) expect(Reflect.getMetadata(ROLES_KEY, proto[name])).toBeUndefined();
  });

  it('every route names a permission — none is left open — and always accepts the platform permission, so the SUPER_ADMIN can reach every route (EmailOwnershipService then limits it to the platform\'s own templates: it has no access to business e-mail)', () => {
    for (const name of routes) {
      expect({ [name]: need(name)?.includes(EMAIL_PLATFORM_MANAGE) }).toEqual({ [name]: true });
    }
  });

  it('the branding (the e-mail settings) is platform-only: no business permission opens it', () => {
    expect(need('getSettings')).toEqual([EMAIL_PLATFORM_MANAGE]);
    expect(need('updateSettings')).toEqual([EMAIL_PLATFORM_MANAGE]);
  });

  it('reading needs VIEW, changing and sending need MANAGE', () => {
    for (const name of ['getMeta', 'preview', 'list', 'findOne', 'listVersions']) expect(need(name)).toEqual([EMAIL_TEMPLATE_VIEW, EMAIL_PLATFORM_MANAGE]);
    for (const name of ['create', 'update', 'setActive', 'reset', 'restoreVersion', 'sendTest']) expect(need(name)).toEqual([EMAIL_TEMPLATE_MANAGE, EMAIL_PLATFORM_MANAGE]);
  });

  it('the business permissions are delegable; the platform permission is not', () => {
    for (const code of [EMAIL_TEMPLATE_VIEW, EMAIL_TEMPLATE_MANAGE]) expect({ [code]: isAdministrationActionCode(code) }).toEqual({ [code]: false });
    expect(isAdministrationActionCode(EMAIL_PLATFORM_MANAGE)).toBe(true);
  });

  it('the version-history routes exist', () => {
    expect(typeof EmailTemplateController.prototype.listVersions).toBe('function');
    expect(typeof EmailTemplateController.prototype.restoreVersion).toBe('function');
  });

  describe('behaviour: the owner of the template decides', () => {
    const templates = {
      findOne: jest.fn(),
      update: jest.fn(),
      setActive: jest.fn(),
      resetToDefault: jest.fn(),
      listVersions: jest.fn(),
      restoreVersion: jest.fn(),
      getSettings: jest.fn(),
      updateSettings: jest.fn(),
      list: jest.fn(),
      create: jest.fn(),
      preview: jest.fn(),
      sendTest: jest.fn(),
    };
    let access = BUSINESS_EMAIL_ACCESS;
    const ownership = {
      accessOf: jest.fn(async () => access),
      assertMayAdminTemplateKey: jest.fn(async (a: { platform: boolean }, key: string) => {
        if (!a.platform && key === 'STAFF_INVITATION') throw new Error('FORBIDDEN');
      }),
      assertMayAdminEvent: jest.fn((a: { platform: boolean }, code: string) => {
        if (!a.platform && code === 'STAFF_INVITED') throw new Error('FORBIDDEN');
      }),
      visibleTemplates: jest.fn(async (a: { platform: boolean }, rows: Array<{ key: string }>) => (a.platform ? rows : rows.filter((r) => r.key !== 'STAFF_INVITATION'))),
      // a NEW key is stamped with the caller's area; a key a side owns is checked (and needs no stamp)
      scopeForCreate: jest.fn(async (a: { platform: boolean }, key: string) => {
        if (!a.platform && key === 'STAFF_INVITATION') throw new Error('FORBIDDEN');
        return key === 'STAFF_INVITATION' ? 'SYSTEM' : key === 'CUSTOMER_INVITATION' ? 'BUSINESS' : a.platform ? 'SYSTEM' : 'BUSINESS';
      }),
      stampScope: jest.fn(async () => undefined),
      assertPlatformAccess: jest.fn((a: { platform: boolean }) => {
        if (!a.platform) throw new Error('FORBIDDEN');
      }),
    };
    const controller = new EmailTemplateController(templates as never, ownership as never);
    const user = { sub: 7, roleId: 3, roleIds: [3] } as never;

    beforeEach(() => {
      jest.clearAllMocks();
      access = BUSINESS_EMAIL_ACCESS;
      templates.findOne.mockImplementation(async (id: number) => ({ id, key: id === 1 ? 'STAFF_INVITATION' : 'CUSTOMER_INVITATION' }));
    });

    it('a business administrator edits, switches, resets, restores and reads the versions of a BUSINESS template', async () => {
      await controller.update(2, { name: 'x' }, user);
      await controller.setActive(2, { isActive: false }, user);
      await controller.reset(2, user);
      await controller.restoreVersion(2, 9, user);
      await controller.listVersions(2, user);
      await controller.findOne(2, user);
      expect(templates.update).toHaveBeenCalledTimes(1);
      expect(templates.setActive).toHaveBeenCalledTimes(1);
      expect(templates.resetToDefault).toHaveBeenCalledTimes(1);
      expect(templates.restoreVersion).toHaveBeenCalledTimes(1);
      expect(templates.listVersions).toHaveBeenCalledTimes(1);
    });

    it('and is refused on a PLATFORM template — nothing is changed, nothing is read', async () => {
      await expect(controller.update(1, { name: 'x' }, user)).rejects.toThrow('FORBIDDEN');
      await expect(controller.setActive(1, { isActive: false }, user)).rejects.toThrow('FORBIDDEN');
      await expect(controller.reset(1, user)).rejects.toThrow('FORBIDDEN');
      await expect(controller.restoreVersion(1, 9, user)).rejects.toThrow('FORBIDDEN');
      await expect(controller.listVersions(1, user)).rejects.toThrow('FORBIDDEN');
      await expect(controller.findOne(1, user)).rejects.toThrow('FORBIDDEN');
      for (const method of [templates.update, templates.setActive, templates.resetToDefault, templates.restoreVersion, templates.listVersions]) expect(method).not.toHaveBeenCalled();
    });

    it('the platform administrator administers a platform template', async () => {
      access = PLATFORM_EMAIL_ACCESS;
      await controller.update(1, { name: 'x' }, user);
      expect(templates.update).toHaveBeenCalledWith(1, { name: 'x' }, user);
    });

    it('the list is filtered by owner, and creating a template is refused for a platform key', async () => {
      templates.list.mockResolvedValue([{ key: 'STAFF_INVITATION' }, { key: 'CUSTOMER_INVITATION' }]);
      expect(await controller.list({} as never, user)).toEqual([{ key: 'CUSTOMER_INVITATION' }]);
      access = PLATFORM_EMAIL_ACCESS;
      expect(await controller.list({} as never, user)).toHaveLength(2);

      access = BUSINESS_EMAIL_ACCESS;
      await expect(controller.create({ key: 'STAFF_INVITATION' } as never, user)).rejects.toThrow('FORBIDDEN');
      expect(templates.create).not.toHaveBeenCalled();
    });

    it('a NEW template is stamped with the scope of the area the caller works in — after it is created, never from the body', async () => {
      templates.create.mockResolvedValue({ id: 50, key: 'PAYMENT_REMINDER' });
      await controller.create({ key: 'PAYMENT_REMINDER', scope: 'SYSTEM' } as never, user);
      expect(ownership.stampScope).toHaveBeenCalledWith('PAYMENT_REMINDER', 'BUSINESS');

      access = PLATFORM_EMAIL_ACCESS;
      await controller.create({ key: 'OPS_NOTE' } as never, user);
      expect(ownership.stampScope).toHaveBeenLastCalledWith('OPS_NOTE', 'SYSTEM');
    });

    it('a new language of a key a side already owns is stamped with the scope of that side too, so every language of a key carries the same one', async () => {
      templates.create.mockResolvedValue({ id: 51, key: 'CUSTOMER_INVITATION' });
      await controller.create({ key: 'CUSTOMER_INVITATION' } as never, user);
      expect(templates.create).toHaveBeenCalledTimes(1);
      expect(ownership.stampScope).toHaveBeenCalledWith('CUSTOMER_INVITATION', 'BUSINESS');
    });

    it('the e-mail branding belongs to System Administration: refused (nothing read, nothing saved) for the Business area', async () => {
      await expect(controller.getSettings(user)).rejects.toThrow('FORBIDDEN');
      await expect(controller.updateSettings({} as never, user)).rejects.toThrow('FORBIDDEN');
      expect(templates.getSettings).not.toHaveBeenCalled();
      expect(templates.updateSettings).not.toHaveBeenCalled();
      access = PLATFORM_EMAIL_ACCESS;
      await controller.getSettings(user);
      expect(templates.getSettings).toHaveBeenCalledTimes(1);
    });

    it('a preview or test tied to a platform event is refused for a business administrator', async () => {
      await expect(controller.preview({ eventCode: 'STAFF_INVITED' } as never, user)).rejects.toThrow('FORBIDDEN');
      await expect(controller.sendTest({ eventCode: 'STAFF_INVITED' } as never, user)).rejects.toThrow('FORBIDDEN');
      expect(templates.preview).not.toHaveBeenCalled();
      expect(templates.sendTest).not.toHaveBeenCalled();
    });

    it('a mail-server error is shown to the platform administrator only — a business administrator gets a neutral message (an SMTP error can name a host, a port or an account)', async () => {
      templates.sendTest.mockResolvedValue({ sent: false, error: 'connect ECONNREFUSED smtp.corp.internal:587 (user mailer@corp)', to: 'a***@x.com' });
      const asBusiness = await controller.sendTest({ eventCode: 'CUSTOMER_INVITED' } as never, user);
      expect(asBusiness).toEqual({ sent: false, error: SMTP_ERROR_FOR_BUSINESS, to: 'a***@x.com' });
      expect(JSON.stringify(asBusiness)).not.toContain('smtp.corp.internal');

      access = PLATFORM_EMAIL_ACCESS;
      expect((await controller.sendTest({ eventCode: 'CUSTOMER_INVITED' } as never, user)).error).toContain('smtp.corp.internal');
    });
  });
});
