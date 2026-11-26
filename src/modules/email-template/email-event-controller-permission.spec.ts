import { BadRequestException } from '@nestjs/common';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { PERMISSION_KEY } from '../../common/decorators/permission.decorator';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { EmailEventController } from './email-event.controller';
import { BUSINESS_EMAIL_ACCESS, PLATFORM_EMAIL_ACCESS } from './email-ownership.service';
import { SMTP_ERROR_FOR_BUSINESS } from './email-template.controller';

const { EMAIL_EVENT_VIEW, EMAIL_EVENT_ASSIGN, EMAIL_PLATFORM_MANAGE } = ACTION_CODES;
const proto = EmailEventController.prototype as unknown as Record<string, object>;
const routes = Object.getOwnPropertyNames(EmailEventController.prototype).filter((name) => name !== 'constructor' && name !== 'hideSmtpError');
const need = (name: string) => Reflect.getMetadata(PERMISSION_KEY, proto[name]) as string[] | undefined;

/**
 * Assigning a template to an event decides what the system says in its name. It is split by the OWNER of the event (docs/EMAIL_ARCHITECTURE.md): the business administrator administers the business
 * events (customer, billing, workflow, operations), the platform administrator the system / authentication ones. No role gate: every route names its permission.
 */
describe('EmailEventController authorization', () => {
  it('has no role gate any more: access follows the permission', () => {
    expect(Reflect.getMetadata(ROLES_KEY, EmailEventController)).toBeUndefined();
    for (const name of routes) expect(Reflect.getMetadata(ROLES_KEY, proto[name])).toBeUndefined();
  });

  it('has exactly the five routes: list, assign, preview, test-send, history', () => {
    expect([...routes].sort()).toEqual(['assign', 'history', 'list', 'preview', 'testSend']);
  });

  it('every route names a permission and always accepts the platform permission (the SUPER_ADMIN can reach every route; EmailOwnershipService limits it to the platform events)', () => {
    for (const name of routes) expect({ [name]: need(name)?.includes(EMAIL_PLATFORM_MANAGE) }).toEqual({ [name]: true });
    expect(need('list')).toEqual([EMAIL_EVENT_VIEW, EMAIL_PLATFORM_MANAGE]);
    expect(need('history')).toEqual([EMAIL_EVENT_VIEW, EMAIL_PLATFORM_MANAGE]);
    expect(need('preview')).toEqual([EMAIL_EVENT_VIEW, EMAIL_PLATFORM_MANAGE]);
    expect(need('assign')).toEqual([EMAIL_EVENT_ASSIGN, EMAIL_PLATFORM_MANAGE]);
    expect(need('testSend')).toEqual([EMAIL_EVENT_ASSIGN, EMAIL_PLATFORM_MANAGE]);
  });

  describe('behaviour', () => {
    const admin = { list: jest.fn(), get: jest.fn(), preview: jest.fn(), testSend: jest.fn(), history: jest.fn() };
    const bindings = { assign: jest.fn() };
    let access = BUSINESS_EMAIL_ACCESS;
    const ownership = {
      accessOf: jest.fn(async () => access),
      assertMayAssign: jest.fn(async (a: { platform: boolean }, code: string, key?: string) => {
        if (!a.platform && (code === 'STAFF_INVITED' || key === 'STAFF_INVITATION')) throw new Error('FORBIDDEN');
      }),
      assertMayAdminEvent: jest.fn((a: { platform: boolean }, code: string) => {
        if (!a.platform && code === 'STAFF_INVITED') throw new Error('FORBIDDEN');
      }),
      // who owns which template key, and whether the caller may administer it (the real rule is pinned in email-ownership.service.spec.ts)
      templateOwners: jest.fn(async () => ({ platform: new Set(['STAFF_INVITATION']), business: new Set(['CUSTOMER_INVITATION']) })),
      canAdminTemplate: jest.fn((a: { platform: boolean; business: boolean }, key: string, owners: { platform: Set<string>; business: Set<string> }) => (owners.platform.has(key) ? a.platform : owners.business.has(key) ? a.business : false)),
      visibleEvents: jest.fn((a: { platform: boolean }, events: Array<{ code: string }>) => (a.platform ? events : events.filter((e) => e.code !== 'STAFF_INVITED'))),
    };
    const controller = new EmailEventController(admin as never, bindings as never, ownership as never);
    const user = { sub: 1, email: 'a@b.test', roleId: 1, roleName: 'SUPER_ADMIN' } as never;

    beforeEach(() => {
      jest.clearAllMocks();
      access = BUSINESS_EMAIL_ACCESS;
    });

    describe('the event code in a URL', () => {
      it.each(['staff_invited', 'X', '../etc/passwd', 'STAFF INVITED', "STAFF_INVITED'; DROP TABLE x", '<script>'])('refuses the malformed code %j before anything looks it up', async (code) => {
        await expect(controller.history(code, user)).rejects.toThrow(BadRequestException);
        await expect(controller.preview(code, { locale: 'en' } as never, user)).rejects.toThrow(BadRequestException);
        await expect(controller.testSend(code, { locale: 'en' } as never, user)).rejects.toThrow(BadRequestException);
        expect(admin.history).not.toHaveBeenCalled();
      });

      it('passes a well-formed code on, and answers an assignment with the refreshed event', async () => {
        bindings.assign.mockResolvedValue({});
        admin.get.mockResolvedValue({ code: 'CUSTOMER_INVITED' });
        expect(await controller.assign('CUSTOMER_INVITED', { templateKey: 'MY_INVITE' }, user)).toEqual({ code: 'CUSTOMER_INVITED' });
        expect(bindings.assign).toHaveBeenCalledWith('CUSTOMER_INVITED', { templateKey: 'MY_INVITE' }, user);
        await controller.history('CUSTOMER_INVITED', user);
        expect(admin.history).toHaveBeenCalledWith('CUSTOMER_INVITED');
      });
    });

    it('a business administrator sees the business events only, each offering business templates only', async () => {
      admin.list.mockResolvedValue({
        assignmentsAvailable: true,
        statsAvailable: true,
        statsWindowHours: 24,
        events: [
          { code: 'STAFF_INVITED', compatibleTemplates: [{ key: 'STAFF_INVITATION' }] },
          { code: 'CUSTOMER_INVITED', compatibleTemplates: [{ key: 'STAFF_INVITATION' }, { key: 'CUSTOMER_INVITATION' }] },
        ],
      });
      const seen = await controller.list(user);
      expect(seen.events).toEqual([{ code: 'CUSTOMER_INVITED', compatibleTemplates: [{ key: 'CUSTOMER_INVITATION' }] }]);

      access = PLATFORM_EMAIL_ACCESS;
      expect((await controller.list(user)).events).toHaveLength(2);
    });

    it('a business administrator cannot assign, preview, test or read the history of a PLATFORM event — nothing is written, nothing is sent', async () => {
      await expect(controller.assign('STAFF_INVITED', { templateKey: 'X' }, user)).rejects.toThrow('FORBIDDEN');
      await expect(controller.preview('STAFF_INVITED', { locale: 'en' } as never, user)).rejects.toThrow('FORBIDDEN');
      await expect(controller.testSend('STAFF_INVITED', { locale: 'en' } as never, user)).rejects.toThrow('FORBIDDEN');
      await expect(controller.history('STAFF_INVITED', user)).rejects.toThrow('FORBIDDEN');
      expect(bindings.assign).not.toHaveBeenCalled();
      expect(admin.testSend).not.toHaveBeenCalled();
    });

    it('nor can it hand a platform TEMPLATE to a business event', async () => {
      await expect(controller.assign('CUSTOMER_INVITED', { templateKey: 'STAFF_INVITATION' }, user)).rejects.toThrow('FORBIDDEN');
      expect(bindings.assign).not.toHaveBeenCalled();
    });

    it('the platform administrator administers a platform event', async () => {
      access = PLATFORM_EMAIL_ACCESS;
      bindings.assign.mockResolvedValue({});
      admin.get.mockResolvedValue({ code: 'STAFF_INVITED' });
      await controller.assign('STAFF_INVITED', { templateKey: 'STAFF_INVITATION' }, user);
      expect(bindings.assign).toHaveBeenCalledTimes(1);
    });

    // The mocked ownership service in this block mirrors only the business side's refusals; the platform administrator's refusal on a BUSINESS event is pinned against the real
    // EmailOwnershipService in email-ownership.service.spec.ts (it has no access to business e-mail).

    it('a mail-server error from a test send is hidden from a business administrator', async () => {
      admin.testSend.mockResolvedValue({ sent: false, error: 'Invalid login: 535 5.7.8 mailer@corp.internal', to: 'a***@x.com' });
      expect(await controller.testSend('CUSTOMER_INVITED', { locale: 'en' } as never, user)).toEqual({ sent: false, error: SMTP_ERROR_FOR_BUSINESS, to: 'a***@x.com' });
      access = PLATFORM_EMAIL_ACCESS;
      expect((await controller.testSend('CUSTOMER_INVITED', { locale: 'en' } as never, user)).error).toContain('mailer@corp.internal');
    });
  });
});
