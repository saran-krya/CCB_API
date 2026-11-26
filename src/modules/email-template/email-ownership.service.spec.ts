import { ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { findDefaultTemplate } from './default-templates';
import { ACTIVE_EMAIL_EVENTS, EMAIL_EVENT, EMAIL_EVENT_MODULE, EMAIL_EVENT_OWNER, EMAIL_EVENTS, missingProtectedPlaceholders, protectedPlaceholders } from './email-events';
import { BUSINESS_EMAIL_ACCESS, EMAIL_OWNERSHIP_MESSAGE, EmailOwnershipService, FULL_EMAIL_ACCESS, NO_EMAIL_ACCESS, PLATFORM_EMAIL_ACCESS } from './email-ownership.service';
import { EMAIL_LOCALES, SYSTEM_TEMPLATE_KEY } from './email-template.constants';
import { EmailEventBindingService } from './email-event-binding.service';

const PLATFORM_EVENTS = [EMAIL_EVENT.STAFF_INVITED, EMAIL_EVENT.INVITATION_RESENT, EMAIL_EVENT.INVITATION_EXPIRED, EMAIL_EVENT.ACCOUNT_ACTIVATED, EMAIL_EVENT.PASSWORD_RECOVERY_REQUESTED];

/** `held` are the e-mail permissions the caller holds right now (what its live roles and inline policies resolve to); each lookup answers per code. */
function build(assignments: Record<string, string> = {}, held: string[] = [], stored: Record<string, 'SYSTEM' | 'BUSINESS'> = {}, installed = true) {
  const rolePermissions = {
    rolesHaveAction: jest.fn(async (_roleIds: number[], code: string) => held.includes(code)),
    rolesHaveAnyAction: jest.fn(async (_roleIds: number[], codes: string[]) => codes.some((code) => held.includes(code))),
  };
  const bindings = {
    getAllEffective: jest.fn(async () => EMAIL_EVENTS.map((event) => ({ eventCode: event.code, templateKey: assignments[event.code] ?? event.defaultTemplateKey, isEnabled: true, persisted: false, updatedAt: null, updatedBy: null }))),
  };
  // the stored scope of custom templates (email_templates.scope); `installed = false` is a database the staged migration has not reached
  const scopes = {
    isInstalled: jest.fn(async () => installed),
    storedScopes: jest.fn(async () => (installed ? new Map(Object.entries(stored)) : new Map())),
    assertInstalled: jest.fn(async () => {
      if (!installed) throw new ServiceUnavailableException('not installed');
    }),
    assign: jest.fn(async () => undefined),
  };
  const service = new EmailOwnershipService(rolePermissions as never, bindings as unknown as EmailEventBindingService, scopes as never);
  return { service, rolePermissions, bindings, scopes };
}

describe('the e-mail event registry declares who owns each event', () => {
  it('every event has exactly one owner, declared where the event is defined', () => {
    for (const event of EMAIL_EVENTS) expect({ [event.code]: Object.values(EMAIL_EVENT_OWNER).includes(event.owner) }).toEqual({ [event.code]: true });
  });

  it('the platform owns the system, authentication, account and security events — and only those', () => {
    expect(EMAIL_EVENTS.filter((event) => event.owner === EMAIL_EVENT_OWNER.PLATFORM).map((event) => event.code).sort()).toEqual([...PLATFORM_EVENTS].sort());
    for (const event of EMAIL_EVENTS.filter((candidate) => candidate.module === EMAIL_EVENT_MODULE.SECURITY)) expect(event.owner).toBe(EMAIL_EVENT_OWNER.PLATFORM);
  });

  it('the business owns the customer, workflow, billing, meter and field-operation events', () => {
    for (const module of [EMAIL_EVENT_MODULE.CUSTOMERS, EMAIL_EVENT_MODULE.WORKFLOW, EMAIL_EVENT_MODULE.BILLING, EMAIL_EVENT_MODULE.METERS, EMAIL_EVENT_MODULE.FIELD_OPERATIONS]) {
      for (const event of EMAIL_EVENTS.filter((candidate) => candidate.module === module)) expect({ [event.code]: event.owner }).toEqual({ [event.code]: EMAIL_EVENT_OWNER.BUSINESS });
    }
    // customer invitations are customer mail, even though they sit with the account events
    for (const code of [EMAIL_EVENT.CUSTOMER_INVITED, EMAIL_EVENT.CUSTOMER_DEPOSIT_INVITED]) expect({ [code]: EMAIL_EVENTS.find((event) => event.code === code)?.owner }).toEqual({ [code]: EMAIL_EVENT_OWNER.BUSINESS });
  });

  it('a customer creation / billing / agreement flow resolves to a business event and a business template: the business administrator owns the wording', () => {
    const customerEvents = ACTIVE_EMAIL_EVENTS.filter((event) => [EMAIL_EVENT.CUSTOMER_INVITED, EMAIL_EVENT.CUSTOMER_ACTIVATION_LINK, EMAIL_EVENT.CUSTOMER_DEPOSIT_PAYMENT_LINK].includes(event.code as never));
    expect(customerEvents).toHaveLength(3);
    for (const event of customerEvents) expect(event.owner).toBe(EMAIL_EVENT_OWNER.BUSINESS);
    for (const event of EMAIL_EVENTS.filter((candidate) => candidate.module === EMAIL_EVENT_MODULE.BILLING)) expect(event.owner).toBe(EMAIL_EVENT_OWNER.BUSINESS);
  });
});

describe('EmailOwnershipService', () => {
  const BUSINESS_EMAIL_CODES = [ACTION_CODES.EMAIL_TEMPLATE_VIEW, ACTION_CODES.EMAIL_TEMPLATE_MANAGE, ACTION_CODES.EMAIL_EVENT_VIEW, ACTION_CODES.EMAIL_EVENT_ASSIGN];
  const BOTH = [ACTION_CODES.EMAIL_PLATFORM_MANAGE, ...BUSINESS_EMAIL_CODES];

  /** A staff principal: its live role names decide its area (a platform role: System, any other: Business; the SUPER_ADMIN: the scope its request names). */
  const principalOf = (roleName: string, extra: Record<string, unknown> = {}) => ({ sub: 4, roleId: 1, roleIds: [1, 8], roleName, roleNames: [roleName], type: 'staff', ...extra }) as never;
  const SYSTEM_ADMIN = principalOf('SYSTEM_ADMIN', { platformScope: true });
  const BUSINESS_ADMIN = principalOf('BUSINESS_ADMIN');
  const SUPER_ADMIN_IN = (scope?: 'SYSTEM' | 'BUSINESS') => principalOf('SUPER_ADMIN', scope ? { requestedScope: scope } : {});

  describe('the caller\'s access — its permissions MASKED by the administration area the request works in', () => {
    it('a SYSTEM_ADMIN holding EMAIL_PLATFORM_MANAGE reaches System e-mail only, across the user\'s LIVE roles and inline policies', async () => {
      const { service, rolePermissions } = build({}, [ACTION_CODES.EMAIL_PLATFORM_MANAGE]);
      expect(await service.accessOf(SYSTEM_ADMIN)).toBe(PLATFORM_EMAIL_ACCESS);
      expect(rolePermissions.rolesHaveAction).toHaveBeenCalledWith([1, 8], ACTION_CODES.EMAIL_PLATFORM_MANAGE, 4);
      expect(rolePermissions.rolesHaveAnyAction).toHaveBeenCalledWith([1, 8], BUSINESS_EMAIL_CODES, 4);
    });

    it('a BUSINESS_ADMIN (or a business role holding any business e-mail code) reaches Business e-mail only', async () => {
      for (const code of BUSINESS_EMAIL_CODES) {
        const { service } = build({}, [code]);
        expect({ [code]: await service.accessOf(BUSINESS_ADMIN) }).toEqual({ [code]: BUSINESS_EMAIL_ACCESS });
      }
    });

    it('the SUPER_ADMIN holds BOTH kinds of permission — and in System Administration reaches System e-mail only, in Business Administration Business e-mail only, never both', async () => {
      const { service } = build({}, BOTH);
      expect(await service.accessOf(SUPER_ADMIN_IN('SYSTEM'))).toBe(PLATFORM_EMAIL_ACCESS);
      expect(await service.accessOf(SUPER_ADMIN_IN('BUSINESS'))).toBe(BUSINESS_EMAIL_ACCESS);
      // a request that names no area is the System's (what it always was)
      expect(await service.accessOf(SUPER_ADMIN_IN())).toBe(PLATFORM_EMAIL_ACCESS);
    });

    it('a permission of the OTHER area grants nothing: a SYSTEM_ADMIN holding only business codes, a BUSINESS_ADMIN holding only the platform code', async () => {
      expect(await build({}, BUSINESS_EMAIL_CODES).service.accessOf(SYSTEM_ADMIN)).toBe(NO_EMAIL_ACCESS);
      expect(await build({}, [ACTION_CODES.EMAIL_PLATFORM_MANAGE]).service.accessOf(BUSINESS_ADMIN)).toBe(NO_EMAIL_ACCESS);
    });

    it('only the SUPER_ADMIN chooses its area: a SYSTEM_ADMIN or BUSINESS_ADMIN naming the other one stays in its own', async () => {
      const both = build({}, BOTH).service;
      expect(await both.accessOf(principalOf('SYSTEM_ADMIN', { platformScope: true, requestedScope: 'BUSINESS' }))).toBe(PLATFORM_EMAIL_ACCESS);
      expect(await both.accessOf(principalOf('BUSINESS_ADMIN', { requestedScope: 'SYSTEM' }))).toBe(BUSINESS_EMAIL_ACCESS);
    });

    it('is no access for anyone holding no e-mail permission, a customer session, and no principal or no live role (no lookup is made)', async () => {
      const { service, rolePermissions } = build();
      expect(await service.accessOf(BUSINESS_ADMIN)).toBe(NO_EMAIL_ACCESS);
      expect(await service.accessOf(undefined)).toBe(NO_EMAIL_ACCESS);
      expect(await service.accessOf(principalOf('SYSTEM_ADMIN', { roleIds: [] }))).toBe(NO_EMAIL_ACCESS);
      expect(await build({}, BOTH).service.accessOf({ sub: 9, type: 'customer', roleId: 1, roleIds: [1] } as never)).toBe(NO_EMAIL_ACCESS);
      expect(rolePermissions.rolesHaveAction).toHaveBeenCalledTimes(1);
      expect(rolePermissions.rolesHaveAnyAction).toHaveBeenCalledTimes(1);
    });

    it('the System-only surfaces (the e-mail branding) need the System area: a SUPER_ADMIN in Business Administration is refused', async () => {
      const { service } = build({}, BOTH);
      expect(() => service.assertPlatformAccess(PLATFORM_EMAIL_ACCESS)).not.toThrow();
      for (const access of [BUSINESS_EMAIL_ACCESS, NO_EMAIL_ACCESS]) expect(() => service.assertPlatformAccess(access)).toThrow(new ForbiddenException(EMAIL_OWNERSHIP_MESSAGE.PLATFORM_SETTINGS));
      const inBusiness = await service.accessOf(SUPER_ADMIN_IN('BUSINESS'));
      expect(() => service.assertPlatformAccess(inBusiness)).toThrow(ForbiddenException);
    });
  });

  describe('events', () => {
    const { service } = build();

    it('a business administrator may administer a business event, never a platform one (403) — and an unknown event is a 404', () => {
      expect(service.assertMayAdminEvent(BUSINESS_EMAIL_ACCESS, EMAIL_EVENT.CUSTOMER_ACTIVATION_LINK).code).toBe(EMAIL_EVENT.CUSTOMER_ACTIVATION_LINK);
      for (const code of PLATFORM_EVENTS) expect(() => service.assertMayAdminEvent(BUSINESS_EMAIL_ACCESS, code)).toThrow(new ForbiddenException(EMAIL_OWNERSHIP_MESSAGE.PLATFORM_EVENT));
      expect(() => service.assertMayAdminEvent(BUSINESS_EMAIL_ACCESS, 'NO_SUCH_EVENT')).toThrow(NotFoundException);
    });

    it('the platform administrator may administer the platform events, never a business one (403) — it has no access to business e-mail', () => {
      for (const code of PLATFORM_EVENTS) expect(service.assertMayAdminEvent(PLATFORM_EMAIL_ACCESS, code).code).toBe(code);
      for (const event of EMAIL_EVENTS.filter((candidate) => !PLATFORM_EVENTS.includes(candidate.code as never))) {
        expect(() => service.assertMayAdminEvent(PLATFORM_EMAIL_ACCESS, event.code)).toThrow(new ForbiddenException(EMAIL_OWNERSHIP_MESSAGE.BUSINESS_EVENT));
      }
    });

    it('a caller holding both kinds of permission may administer every event', () => {
      for (const event of EMAIL_EVENTS) expect(service.assertMayAdminEvent(FULL_EMAIL_ACCESS, event.code).code).toBe(event.code);
    });

    it('a caller with no e-mail permission may administer no event', () => {
      for (const event of EMAIL_EVENTS) expect(() => service.assertMayAdminEvent(NO_EMAIL_ACCESS, event.code)).toThrow(ForbiddenException);
    });

    it('visibleEvents shows each side its own events only: the platform events to the platform administrator, the business events to the business side', () => {
      const all = EMAIL_EVENTS.map((event) => ({ code: event.code }));
      expect(service.visibleEvents(BUSINESS_EMAIL_ACCESS, all).map((event) => event.code)).not.toEqual(expect.arrayContaining([EMAIL_EVENT.STAFF_INVITED]));
      expect(service.visibleEvents(BUSINESS_EMAIL_ACCESS, all)).toHaveLength(EMAIL_EVENTS.length - PLATFORM_EVENTS.length);
      expect(service.visibleEvents(PLATFORM_EMAIL_ACCESS, all).map((event) => event.code).sort()).toEqual([...PLATFORM_EVENTS].sort());
      expect(service.visibleEvents(FULL_EMAIL_ACCESS, all)).toHaveLength(EMAIL_EVENTS.length);
      expect(service.visibleEvents(NO_EMAIL_ACCESS, all)).toEqual([]);
    });
  });

  describe('templates: a built-in one is classified by the events that send it, a custom one by the scope stamped on it', () => {
    const SYSTEM_KEYS = [SYSTEM_TEMPLATE_KEY.STAFF_INVITATION, SYSTEM_TEMPLATE_KEY.INVITATION_RESENT, SYSTEM_TEMPLATE_KEY.INVITATION_EXPIRED, SYSTEM_TEMPLATE_KEY.ACCOUNT_ACTIVATED, SYSTEM_TEMPLATE_KEY.PASSWORD_RECOVERY];
    const BUSINESS_KEYS = [SYSTEM_TEMPLATE_KEY.CUSTOMER_INVITATION, SYSTEM_TEMPLATE_KEY.CUSTOMER_DEPOSIT_INVITATION, SYSTEM_TEMPLATE_KEY.CUSTOMER_ACTIVATION, SYSTEM_TEMPLATE_KEY.CUSTOMER_SECURITY_DEPOSIT, SYSTEM_TEMPLATE_KEY.WORKFLOW_SLA_BREACH, SYSTEM_TEMPLATE_KEY.WORKFLOW_ESCALATION];

    it('the built-in templates of the System events are System\'s; the customer and workflow ones are Business\'s', async () => {
      const { service } = build();
      for (const key of SYSTEM_KEYS) expect({ [key]: await service.ownerOfTemplateKey(key) }).toEqual({ [key]: EMAIL_EVENT_OWNER.PLATFORM });
      for (const key of BUSINESS_KEYS) expect({ [key]: await service.ownerOfTemplateKey(key) }).toEqual({ [key]: EMAIL_EVENT_OWNER.BUSINESS });
    });

    it('a custom template is classified by its stamped scope; an event that uses it wins — a key a System event uses is the System\'s whatever was stamped', async () => {
      const { service } = build({ [EMAIL_EVENT.PASSWORD_RECOVERY_REQUESTED]: 'MY_RECOVERY' }, [], { PAYMENT_REMINDER: 'BUSINESS', OPS_NOTE: 'SYSTEM', MY_RECOVERY: 'BUSINESS' });
      expect(await service.ownerOfTemplateKey('PAYMENT_REMINDER')).toBe(EMAIL_EVENT_OWNER.BUSINESS);
      expect(await service.ownerOfTemplateKey('OPS_NOTE')).toBe(EMAIL_EVENT_OWNER.PLATFORM);
      expect(await service.ownerOfTemplateKey('MY_RECOVERY')).toBe(EMAIL_EVENT_OWNER.PLATFORM);
    });

    it('a custom template with NO stamped scope and no event is unclassified: nobody\'s — it is kept, never guessed', async () => {
      const { service } = build();
      expect(await service.ownerOfTemplateKey('PAYMENT_REMINDER')).toBeNull();
      for (const access of [BUSINESS_EMAIL_ACCESS, PLATFORM_EMAIL_ACCESS, FULL_EMAIL_ACCESS, NO_EMAIL_ACCESS]) {
        await expect(service.assertMayAdminTemplateKey(access, 'PAYMENT_REMINDER')).rejects.toThrow(new ForbiddenException(EMAIL_OWNERSHIP_MESSAGE.UNCLASSIFIED_TEMPLATE));
      }
    });

    it('each side is refused (403) on the other side\'s template and allowed on its own', async () => {
      const { service } = build({}, [], { PAYMENT_REMINDER: 'BUSINESS', OPS_NOTE: 'SYSTEM' });
      await expect(service.assertMayAdminTemplateKey(BUSINESS_EMAIL_ACCESS, SYSTEM_TEMPLATE_KEY.PASSWORD_RECOVERY)).rejects.toThrow(new ForbiddenException(EMAIL_OWNERSHIP_MESSAGE.PLATFORM_TEMPLATE));
      await expect(service.assertMayAdminTemplateKey(BUSINESS_EMAIL_ACCESS, 'OPS_NOTE')).rejects.toThrow(new ForbiddenException(EMAIL_OWNERSHIP_MESSAGE.PLATFORM_TEMPLATE));
      await expect(service.assertMayAdminTemplateKey(BUSINESS_EMAIL_ACCESS, SYSTEM_TEMPLATE_KEY.CUSTOMER_INVITATION)).resolves.toBeUndefined();
      await expect(service.assertMayAdminTemplateKey(BUSINESS_EMAIL_ACCESS, 'PAYMENT_REMINDER')).resolves.toBeUndefined();
      await expect(service.assertMayAdminTemplateKey(PLATFORM_EMAIL_ACCESS, SYSTEM_TEMPLATE_KEY.PASSWORD_RECOVERY)).resolves.toBeUndefined();
      await expect(service.assertMayAdminTemplateKey(PLATFORM_EMAIL_ACCESS, 'OPS_NOTE')).resolves.toBeUndefined();
      await expect(service.assertMayAdminTemplateKey(PLATFORM_EMAIL_ACCESS, SYSTEM_TEMPLATE_KEY.CUSTOMER_INVITATION)).rejects.toThrow(new ForbiddenException(EMAIL_OWNERSHIP_MESSAGE.BUSINESS_TEMPLATE));
      await expect(service.assertMayAdminTemplateKey(PLATFORM_EMAIL_ACCESS, 'PAYMENT_REMINDER')).rejects.toThrow(new ForbiddenException(EMAIL_OWNERSHIP_MESSAGE.BUSINESS_TEMPLATE));
      await expect(service.assertMayAdminTemplateKey(NO_EMAIL_ACCESS, SYSTEM_TEMPLATE_KEY.CUSTOMER_INVITATION)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('visibleTemplates shows each side its own templates (every language of them) — built-in and custom — and NEVER an unclassified one', async () => {
      const { service } = build({}, [], { PAYMENT_REMINDER: 'BUSINESS', OPS_NOTE: 'SYSTEM' });
      const rows = [
        { key: SYSTEM_TEMPLATE_KEY.PASSWORD_RECOVERY, locale: 'en' },
        { key: SYSTEM_TEMPLATE_KEY.PASSWORD_RECOVERY, locale: 'ar' },
        { key: SYSTEM_TEMPLATE_KEY.CUSTOMER_INVITATION, locale: 'en' },
        { key: 'PAYMENT_REMINDER', locale: 'en' },
        { key: 'OPS_NOTE', locale: 'en' },
        { key: 'NOBODYS', locale: 'en' },
      ];
      expect((await service.visibleTemplates(BUSINESS_EMAIL_ACCESS, rows)).map((row) => row.key)).toEqual([SYSTEM_TEMPLATE_KEY.CUSTOMER_INVITATION, 'PAYMENT_REMINDER']);
      expect((await service.visibleTemplates(PLATFORM_EMAIL_ACCESS, rows)).map((row) => `${row.key}/${row.locale}`)).toEqual([
        `${SYSTEM_TEMPLATE_KEY.PASSWORD_RECOVERY}/en`,
        `${SYSTEM_TEMPLATE_KEY.PASSWORD_RECOVERY}/ar`,
        'OPS_NOTE/en',
      ]);
      expect(await service.visibleTemplates(NO_EMAIL_ACCESS, rows)).toEqual([]);
    });

    it('a SUPER_ADMIN\'s list follows the area it works in: System templates in System Administration, Business templates in Business Administration — and the list changes when it switches', async () => {
      const { service } = build({}, BOTH, { PAYMENT_REMINDER: 'BUSINESS', OPS_NOTE: 'SYSTEM' });
      const rows = [{ key: SYSTEM_TEMPLATE_KEY.PASSWORD_RECOVERY }, { key: SYSTEM_TEMPLATE_KEY.CUSTOMER_INVITATION }, { key: 'PAYMENT_REMINDER' }, { key: 'OPS_NOTE' }];
      const inSystem = await service.visibleTemplates(await service.accessOf(SUPER_ADMIN_IN('SYSTEM')), rows);
      const inBusiness = await service.visibleTemplates(await service.accessOf(SUPER_ADMIN_IN('BUSINESS')), rows);
      expect(inSystem.map((row) => row.key)).toEqual([SYSTEM_TEMPLATE_KEY.PASSWORD_RECOVERY, 'OPS_NOTE']);
      expect(inBusiness.map((row) => row.key)).toEqual([SYSTEM_TEMPLATE_KEY.CUSTOMER_INVITATION, 'PAYMENT_REMINDER']);
    });

    it('works on a database the scope migration has not reached: the built-in templates are still classified by their events, and every custom one is unclassified', async () => {
      const { service } = build({}, [], { PAYMENT_REMINDER: 'BUSINESS' }, false);
      expect(await service.ownerOfTemplateKey(SYSTEM_TEMPLATE_KEY.PASSWORD_RECOVERY)).toBe(EMAIL_EVENT_OWNER.PLATFORM);
      expect(await service.ownerOfTemplateKey(SYSTEM_TEMPLATE_KEY.CUSTOMER_INVITATION)).toBe(EMAIL_EVENT_OWNER.BUSINESS);
      expect(await service.ownerOfTemplateKey('PAYMENT_REMINDER')).toBeNull();
    });

    it('assigning: the event must be the caller\'s side\'s and the template must be one the caller may administer — neither side can repurpose the other\'s template or event, and nobody can assign an unclassified one', async () => {
      const { service } = build({}, [], { MY_INVITE: 'BUSINESS', MY_RECOVERY: 'SYSTEM' });
      await expect(service.assertMayAssign(BUSINESS_EMAIL_ACCESS, EMAIL_EVENT.CUSTOMER_INVITED, 'MY_INVITE')).resolves.toBeUndefined();
      await expect(service.assertMayAssign(BUSINESS_EMAIL_ACCESS, EMAIL_EVENT.CUSTOMER_INVITED, undefined)).resolves.toBeUndefined();
      await expect(service.assertMayAssign(BUSINESS_EMAIL_ACCESS, EMAIL_EVENT.CUSTOMER_INVITED, SYSTEM_TEMPLATE_KEY.PASSWORD_RECOVERY)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.assertMayAssign(BUSINESS_EMAIL_ACCESS, EMAIL_EVENT.CUSTOMER_INVITED, 'MY_RECOVERY')).rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.assertMayAssign(BUSINESS_EMAIL_ACCESS, EMAIL_EVENT.PASSWORD_RECOVERY_REQUESTED, 'MY_INVITE')).rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.assertMayAssign(BUSINESS_EMAIL_ACCESS, EMAIL_EVENT.CUSTOMER_INVITED, 'NOBODYS')).rejects.toThrow(new ForbiddenException(EMAIL_OWNERSHIP_MESSAGE.UNCLASSIFIED_TEMPLATE));
      await expect(service.assertMayAssign(PLATFORM_EMAIL_ACCESS, EMAIL_EVENT.PASSWORD_RECOVERY_REQUESTED, 'MY_RECOVERY')).resolves.toBeUndefined();
      // the mirror image: System Administration may neither assign a business event nor hand a business template to a System event
      await expect(service.assertMayAssign(PLATFORM_EMAIL_ACCESS, EMAIL_EVENT.CUSTOMER_INVITED, 'MY_RECOVERY')).rejects.toThrow(new ForbiddenException(EMAIL_OWNERSHIP_MESSAGE.BUSINESS_EVENT));
      await expect(service.assertMayAssign(PLATFORM_EMAIL_ACCESS, EMAIL_EVENT.PASSWORD_RECOVERY_REQUESTED, SYSTEM_TEMPLATE_KEY.CUSTOMER_INVITATION)).rejects.toThrow(new ForbiddenException(EMAIL_OWNERSHIP_MESSAGE.BUSINESS_TEMPLATE));
      await expect(service.assertMayAssign(PLATFORM_EMAIL_ACCESS, EMAIL_EVENT.PASSWORD_RECOVERY_REQUESTED, 'MY_INVITE')).rejects.toThrow(new ForbiddenException(EMAIL_OWNERSHIP_MESSAGE.BUSINESS_TEMPLATE));
    });
  });

  describe('creating a template — the scope is the creator\'s, decided before anything is written', () => {
    it('a NEW key is stamped with the area the request works in (Business for a business administrator, System for System Administration) — the scope column must exist', async () => {
      const { service, scopes } = build();
      expect(await service.scopeForCreate(BUSINESS_EMAIL_ACCESS, 'PAYMENT_REMINDER')).toBe('BUSINESS');
      expect(await service.scopeForCreate(PLATFORM_EMAIL_ACCESS, 'OPS_NOTE')).toBe('SYSTEM');
      expect(scopes.assertInstalled).toHaveBeenCalledTimes(2);
    });

    it('a SUPER_ADMIN creates in the area it works in — never the other', async () => {
      const { service } = build({}, BOTH);
      expect(await service.scopeForCreate(await service.accessOf(SUPER_ADMIN_IN('SYSTEM')), 'NOTE_A')).toBe('SYSTEM');
      expect(await service.scopeForCreate(await service.accessOf(SUPER_ADMIN_IN('BUSINESS')), 'NOTE_B')).toBe('BUSINESS');
    });

    it('a new language of a key a side already owns takes the scope of that side (every language of a key carries the same one) and is refused for the other side', async () => {
      const { service } = build({}, [], { PAYMENT_REMINDER: 'BUSINESS', OPS_NOTE: 'SYSTEM' });
      expect(await service.scopeForCreate(BUSINESS_EMAIL_ACCESS, 'PAYMENT_REMINDER')).toBe('BUSINESS');
      expect(await service.scopeForCreate(BUSINESS_EMAIL_ACCESS, SYSTEM_TEMPLATE_KEY.CUSTOMER_INVITATION)).toBe('BUSINESS');
      expect(await service.scopeForCreate(PLATFORM_EMAIL_ACCESS, 'OPS_NOTE')).toBe('SYSTEM');
      expect(await service.scopeForCreate(PLATFORM_EMAIL_ACCESS, SYSTEM_TEMPLATE_KEY.PASSWORD_RECOVERY)).toBe('SYSTEM');
      await expect(service.scopeForCreate(PLATFORM_EMAIL_ACCESS, 'PAYMENT_REMINDER')).rejects.toThrow(new ForbiddenException(EMAIL_OWNERSHIP_MESSAGE.BUSINESS_TEMPLATE));
      await expect(service.scopeForCreate(BUSINESS_EMAIL_ACCESS, SYSTEM_TEMPLATE_KEY.PASSWORD_RECOVERY)).rejects.toThrow(new ForbiddenException(EMAIL_OWNERSHIP_MESSAGE.PLATFORM_TEMPLATE));
    });

    it('a caller with no e-mail access in this area creates nothing (403); before the migration a new key is a 503 naming it', async () => {
      await expect(build().service.scopeForCreate(NO_EMAIL_ACCESS, 'NOTE')).rejects.toThrow(new ForbiddenException(EMAIL_OWNERSHIP_MESSAGE.NO_ACCESS));
      await expect(build({}, [], {}, false).service.scopeForCreate(BUSINESS_EMAIL_ACCESS, 'NOTE')).rejects.toBeInstanceOf(ServiceUnavailableException);
      // a key that is already owned never needs the column: it is allowed, and the stamp is skipped while the column is missing
      const before = build({}, [], {}, false);
      await expect(before.service.scopeForCreate(BUSINESS_EMAIL_ACCESS, SYSTEM_TEMPLATE_KEY.CUSTOMER_INVITATION)).resolves.toBe('BUSINESS');
      await before.service.stampScope(SYSTEM_TEMPLATE_KEY.CUSTOMER_INVITATION, 'BUSINESS');
      expect(before.scopes.assign).not.toHaveBeenCalled();
    });

    it('stampScope hands the key and its scope to the store', async () => {
      const { service, scopes } = build();
      await service.stampScope('NOTE', 'BUSINESS');
      expect(scopes.assign).toHaveBeenCalledWith('NOTE', 'BUSINESS');
    });
  });
});

describe('a mandatory event\'s required values are protected', () => {
  it('only a MANDATORY event has protected placeholders: the link or reference its recipient needs', () => {
    expect(protectedPlaceholders(EMAIL_EVENTS.find((event) => event.code === EMAIL_EVENT.STAFF_INVITED)!)).toEqual(['invitationLink']);
    expect(protectedPlaceholders(EMAIL_EVENTS.find((event) => event.code === EMAIL_EVENT.PASSWORD_RECOVERY_REQUESTED)!)).toEqual(['recoveryLink']);
    expect(protectedPlaceholders(EMAIL_EVENTS.find((event) => event.code === EMAIL_EVENT.CUSTOMER_ACTIVATION_LINK)!)).toEqual(['activationLink']);
    expect(protectedPlaceholders(EMAIL_EVENTS.find((event) => event.code === EMAIL_EVENT.CUSTOMER_DEPOSIT_INVITED)!)).toEqual(['invitationLink', 'customerReference', 'depositAmount']);
    expect(protectedPlaceholders(EMAIL_EVENTS.find((event) => event.code === EMAIL_EVENT.WORKFLOW_SLA_BREACHED)!)).toEqual([]); // optional event: free wording
  });

  it('names what a template dropped, whichever of subject / body / text carries it', () => {
    const event = EMAIL_EVENTS.find((candidate) => candidate.code === EMAIL_EVENT.CUSTOMER_DEPOSIT_INVITED)!;
    expect(missingProtectedPlaceholders(event, 'Welcome', '<p>Hello</p>', null)).toEqual(['invitationLink', 'customerReference', 'depositAmount']);
    expect(missingProtectedPlaceholders(event, 'Ref {{customerReference}}', '<a href="{{invitationLink}}">x</a>', 'Pay {{ depositAmount }}')).toEqual([]);
  });

  it('every SHIPPED template of a mandatory event keeps its protected placeholders in every language — the protection never blocks a reset or an assignment of a built-in', () => {
    for (const event of ACTIVE_EMAIL_EVENTS.filter((candidate) => candidate.mandatory)) {
      for (const locale of EMAIL_LOCALES) {
        const shipped = findDefaultTemplate(event.defaultTemplateKey as string, locale);
        expect({ [`${event.code}/${locale}`]: shipped !== undefined }).toEqual({ [`${event.code}/${locale}`]: true });
        expect({ [`${event.code}/${locale}`]: missingProtectedPlaceholders(event, shipped?.subject, shipped?.bodyHtml) }).toEqual({ [`${event.code}/${locale}`]: [] });
      }
    }
  });
});
