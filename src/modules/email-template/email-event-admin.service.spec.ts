import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { findDefaultTemplate } from './default-templates';
import { EmailEventAdminService } from './email-event-admin.service';
import { EMAIL_EVENT_AUDIT_ACTION, EMAIL_EVENT_AUDIT_MODULE } from './email-event.constants';
import { EMAIL_EVENT, EMAIL_EVENTS, findEmailEvent } from './email-events';
import { UsableTemplate, resolveTemplateChain } from './email-template-resolution';
import { EMAIL_LOCALES } from './email-template.constants';

const ADMIN: AuthenticatedUser = { sub: 42, email: 'admin@example.com', roleId: 1, roleName: 'SUPER_ADMIN' };

interface Row {
  id: number;
  key: string;
  locale: string;
  name: string;
  subject: string;
  bodyHtml: string;
  bodyText: string | null;
  isActive: boolean;
  isSystem: boolean;
}

/** The stored copy of a built-in template, as the database has it after the first start. */
const builtInRows = (): Row[] =>
  EMAIL_EVENTS.flatMap((event) => (event.defaultTemplateKey ? EMAIL_LOCALES.map((locale) => findDefaultTemplate(event.defaultTemplateKey as string, locale)!) : []))
    .filter((template, index, all) => all.findIndex((other) => other.key === template.key && other.locale === template.locale) === index)
    .map((template, index) => ({ id: index + 1, key: template.key, locale: template.locale, name: template.name, subject: template.subject, bodyHtml: template.bodyHtml, bodyText: null, isActive: true, isSystem: true }));

const custom = (key: string, locale: string, bodyHtml: string, isActive = true): Row => ({ id: 900, key, locale, name: `Custom ${key}`, subject: 'Hello {{firstName}}', bodyHtml, bodyText: null, isActive, isSystem: false });

function build(options: { rows?: Row[]; assigned?: Record<string, string>; statRows?: Array<{ eventCode: string; outcome: string | null; count: string }>; statsFail?: boolean; available?: boolean } = {}) {
  const rows = options.rows ?? builtInRows();
  const lookup = (key: string, locale: string): UsableTemplate | null => {
    const stored = rows.find((row) => row.key === key && row.locale === locale);
    if (stored?.isActive) return { key, locale, subject: stored.subject, bodyHtml: stored.bodyHtml, bodyText: stored.bodyText, source: 'stored' };
    const shipped = findDefaultTemplate(key, locale);
    return shipped ? { key, locale, subject: shipped.subject, bodyHtml: shipped.bodyHtml, bodyText: null, source: 'shipped' } : null;
  };

  const templateRows = { find: jest.fn(async () => rows) };
  const statsQb = {
    select: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    groupBy: jest.fn().mockReturnThis(),
    addGroupBy: jest.fn().mockReturnThis(),
    getRawMany: jest.fn(async () => {
      if (options.statsFail) throw new Error("Unknown column 't.event_code'");
      return options.statRows ?? [];
    }),
  };
  const taskRuns = { createQueryBuilder: jest.fn(() => statsQb) };
  const bindings = {
    getAllEffective: jest.fn(async () =>
      EMAIL_EVENTS.map((event) => ({
        eventCode: event.code,
        templateKey: event.reserved ? null : (options.assigned?.[event.code] ?? event.defaultTemplateKey),
        isEnabled: !event.reserved,
        persisted: !event.reserved,
        updatedAt: null,
        updatedBy: null,
      })),
    ),
    getEffective: jest.fn(async (code: string) => ({ eventCode: code, templateKey: options.assigned?.[code] ?? findEmailEvent(code)?.defaultTemplateKey ?? null, isEnabled: true, persisted: true, updatedAt: null, updatedBy: null })),
    isAvailable: jest.fn(async () => options.available ?? true),
    assertAssignable: jest.fn().mockResolvedValue(undefined),
    history: jest.fn().mockResolvedValue([]),
  };
  const dispatch = { resolveTemplate: jest.fn((event, key, locale) => resolveTemplateChain(event, key, locale, lookup)) };
  const templates = {
    sampleContext: jest.fn((locale: string) => ({ locale, portalBaseUrl: 'https://portal.example.test', now: new Date('2026-11-24T10:00:00Z') })),
    renderUsable: jest.fn(async (template: UsableTemplate, values: Record<string, string>) => ({ subject: `${template.key}/${template.locale}`, html: `<p>${JSON.stringify(values)}</p>`, text: 'plain' })),
  };
  const users = { findOne: jest.fn().mockResolvedValue({ id: 42, email: 'admin@example.com' }) };
  const mail = { send: jest.fn().mockResolvedValue({ sent: true }) };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const dataSource = { getRepository: jest.fn(() => ({ find: jest.fn().mockResolvedValue([]) })) };
  const service = new EmailEventAdminService(templateRows as never, taskRuns as never, bindings as never, dispatch as never, templates as never, users as never, mail as never, audit as never, dataSource as never);
  return { service, bindings, dispatch, templates, users, mail, audit, taskRuns, statsQb };
}

describe('EmailEventAdminService', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  describe('list()', () => {
    it('describes every event of the catalogue — the active ones with their assignment, the reserved ones without', async () => {
      const { service } = build();
      const list = await service.list();
      expect(list.events).toHaveLength(EMAIL_EVENTS.length);
      expect(list.assignmentsAvailable).toBe(true);
      expect(list.statsWindowHours).toBe(24);

      const staff = list.events.find((event) => event.code === 'STAFF_INVITED')!;
      expect(staff).toMatchObject({ mandatory: true, reserved: false, defaultTemplateKey: 'STAFF_INVITATION', notificationCategory: null });
      expect(staff.assignment).toMatchObject({ templateKey: 'STAFF_INVITATION', templateName: 'Staff Invitation', isEnabled: true, isDefault: true });
      expect(staff.variables.find((variable) => variable.name === 'invitationLink')).toMatchObject({ required: true, sample: { en: expect.stringContaining('/accept-invitation?token='), ar: expect.any(String) } });

      const reserved = list.events.find((event) => event.code === 'BILL_GENERATED')!;
      expect(reserved).toMatchObject({ reserved: true, assignment: null, compatibleTemplates: [] });
      expect(list.events.find((event) => event.code === 'WORKFLOW_SLA_BREACHED')).toMatchObject({ mandatory: false, notificationCategory: 'approvals' });
    });

    it('offers each event only the templates whose every language it can fully supply — a custom template using another event\'s value is not offered', async () => {
      const rows = [
        ...builtInRows(),
        custom('GOOD_INVITE', 'en', '<p>{{invitationLink}}</p>'),
        custom('GOOD_INVITE', 'ar', '<p>{{invitationLink}}</p>'),
        custom('ENGLISH_OK_ARABIC_BAD', 'en', '<p>{{invitationLink}}</p>'),
        custom('ENGLISH_OK_ARABIC_BAD', 'ar', '<p>{{recoveryLink}}</p>'),
        custom('RESET_ONLY', 'en', '<p>{{recoveryLink}}</p>'),
      ];
      const { service } = build({ rows });
      const events = (await service.list()).events;
      const keysOf = (code: string) => events.find((event) => event.code === code)!.compatibleTemplates.map((template) => template.key);

      expect(keysOf('STAFF_INVITED')).toContain('GOOD_INVITE');
      expect(keysOf('STAFF_INVITED')).not.toContain('ENGLISH_OK_ARABIC_BAD');
      expect(keysOf('STAFF_INVITED')).not.toContain('RESET_ONLY');
      expect(keysOf('PASSWORD_RECOVERY_REQUESTED')).toContain('RESET_ONLY');
      expect(keysOf('PASSWORD_RECOVERY_REQUESTED')).not.toContain('GOOD_INVITE');
      // the event's own built-in template is listed first
      expect(keysOf('STAFF_INVITED')[0]).toBe('STAFF_INVITATION');
      expect(events.find((event) => event.code === 'STAFF_INVITED')!.compatibleTemplates.find((template) => template.key === 'GOOD_INVITE')).toMatchObject({ isSystem: false, locales: [{ locale: 'ar', isActive: true }, { locale: 'en', isActive: true }] });
    });

    it('says what each language would send now: a language the assigned template lacks (or has switched off) falls back, and the screen can warn', async () => {
      const rows = [...builtInRows(), custom('MY_INVITE', 'en', '<p>{{invitationLink}}</p>'), custom('MY_INVITE', 'ar', '<p>{{invitationLink}}</p>', false)];
      const { service } = build({ rows, assigned: { STAFF_INVITED: 'MY_INVITE' } });
      const staff = (await service.list()).events.find((event) => event.code === 'STAFF_INVITED')!;
      expect(staff.assignment).toMatchObject({ templateKey: 'MY_INVITE', isDefault: false });
      expect(staff.assignment!.resolution).toEqual([
        { locale: 'en', templateKey: 'MY_INVITE', source: 'custom', fellBack: false, usedLocale: 'en' },
        { locale: 'ar', templateKey: 'MY_INVITE', source: 'custom', fellBack: true, usedLocale: 'en' },
      ]);
    });

    it('shows a built-in template that was switched off as sending its built-in words', async () => {
      const rows = builtInRows().map((row) => (row.key === 'STAFF_INVITATION' && row.locale === 'en' ? { ...row, isActive: false } : row));
      const { service } = build({ rows });
      const staff = (await service.list()).events.find((event) => event.code === 'STAFF_INVITED')!;
      expect(staff.assignment!.resolution[0]).toMatchObject({ locale: 'en', source: 'shipped', fellBack: false });
      expect(staff.assignment!.resolution[1]).toMatchObject({ locale: 'ar', source: 'custom' });
    });

    it('counts the last day\'s e-mails per event and outcome', async () => {
      const { service, statsQb } = build({
        statRows: [
          { eventCode: 'STAFF_INVITED', outcome: 'sent', count: '7' },
          { eventCode: 'STAFF_INVITED', outcome: 'failed', count: '2' },
          { eventCode: 'INVITATION_EXPIRED', outcome: 'skipped', count: '3' },
          { eventCode: 'INVITATION_EXPIRED', outcome: null, count: '5' },
        ],
      });
      const list = await service.list();
      expect(list.statsAvailable).toBe(true);
      expect(list.events.find((event) => event.code === 'STAFF_INVITED')!.stats).toEqual({ sent: 7, failed: 2, skipped: 0 });
      expect(list.events.find((event) => event.code === 'INVITATION_EXPIRED')!.stats).toEqual({ sent: 0, failed: 0, skipped: 3 });
      expect(list.events.find((event) => event.code === 'CUSTOMER_INVITED')!.stats).toEqual({ sent: 0, failed: 0, skipped: 0 });
      expect(statsQb.where).toHaveBeenCalledWith('t.kind = :kind', { kind: 'email' });
      expect(statsQb.andWhere).toHaveBeenCalledWith('t.eventCode IS NOT NULL');
    });

    it('still lists everything, with zero counts and a flag, while the task run log has no event columns (the migration is not applied)', async () => {
      const { service } = build({ statsFail: true, available: false });
      const list = await service.list();
      expect(list.statsAvailable).toBe(false);
      expect(list.assignmentsAvailable).toBe(false);
      expect(list.events.every((event) => event.stats.sent === 0 && event.stats.failed === 0)).toBe(true);
    });

    it('never exposes a recipient address, a secret or a link that works', async () => {
      const { service } = build();
      const json = JSON.stringify(await service.list());
      expect(json).not.toMatch(/@(?!example\.com|example\.test)/);
      expect(json).toContain('SAMPLE-LINK-THAT-DOES-NOT-WORK');
      expect(json).not.toMatch(/token=(?!SAMPLE)/);
    });

    it('get() answers one event, 404 for an unknown one', async () => {
      const { service } = build();
      expect((await service.get('ACCOUNT_ACTIVATED')).code).toBe('ACCOUNT_ACTIVATED');
      await expect(service.get('NO_SUCH_EVENT')).rejects.toThrow(NotFoundException);
    });
  });

  describe('preview()', () => {
    it('renders the assigned template from the event\'s own samples', async () => {
      const { service, templates } = build();
      const preview = await service.preview('PASSWORD_RECOVERY_REQUESTED', { locale: 'en' });
      expect(preview).toMatchObject({ subject: 'PASSWORD_RECOVERY/en', locale: 'en', requestedLocale: 'en', direction: 'ltr', templateKey: 'PASSWORD_RECOVERY', assigned: true, fellBack: false, skipped: [] });
      const values = templates.renderUsable.mock.calls[0][1];
      expect(values.recoveryLink).toBe('https://portal.example.test/reset-password?token=SAMPLE-LINK-THAT-DOES-NOT-WORK');
      expect(values).not.toHaveProperty('invitationLink');
    });

    it('lays an Arabic preview out right to left and reports a fallback to English when the template has no Arabic version', async () => {
      const rows = [...builtInRows(), custom('MY_INVITE', 'en', '<p>{{invitationLink}}</p>')];
      const { service } = build({ rows, assigned: { STAFF_INVITED: 'MY_INVITE' } });
      const preview = await service.preview('STAFF_INVITED', { locale: 'ar' });
      expect(preview).toMatchObject({ requestedLocale: 'ar', locale: 'en', direction: 'ltr', fellBack: true, templateKey: 'MY_INVITE' });
      const arabic = await build().service.preview('STAFF_INVITED', { locale: 'ar' });
      expect(arabic).toMatchObject({ locale: 'ar', direction: 'rtl' });
    });

    it('tries a candidate template before it is assigned, after checking that it can be assigned', async () => {
      const rows = [...builtInRows(), custom('MY_INVITE', 'en', '<p>{{invitationLink}}</p>')];
      const { service, bindings } = build({ rows });
      const preview = await service.preview('STAFF_INVITED', { locale: 'en', templateKey: 'MY_INVITE' });
      expect(preview).toMatchObject({ templateKey: 'MY_INVITE', assigned: true });
      expect(bindings.assertAssignable).toHaveBeenCalledWith(findEmailEvent('STAFF_INVITED'), 'MY_INVITE');
    });

    it('refuses a candidate the event cannot supply (the check\'s own message goes back)', async () => {
      const { service, bindings } = build();
      bindings.assertAssignable.mockRejectedValue(new BadRequestException('The template X cannot be assigned to "Staff invitation sent" (STAFF_INVITED): {{recoveryLink}} is not supplied by that event'));
      await expect(service.preview('STAFF_INVITED', { locale: 'en', templateKey: 'X' })).rejects.toThrow('{{recoveryLink}}');
    });

    it('404 for an unknown event, 400 for a reserved one', async () => {
      const { service } = build();
      await expect(service.preview('NO_SUCH_EVENT', { locale: 'en' })).rejects.toThrow(NotFoundException);
      await expect(service.preview('BILL_GENERATED', { locale: 'en' })).rejects.toThrow(/no business trigger/);
    });

    it('a missing assigned template falls back to the event\'s built-in words (and says so) instead of failing', async () => {
      const { service } = build({ assigned: { STAFF_INVITED: 'NOT_THERE' } });
      expect(await service.preview('STAFF_INVITED', { locale: 'en' })).toMatchObject({ templateKey: 'STAFF_INVITATION', assigned: false, fellBack: true });
    });
  });

  describe('testSend()', () => {
    it('sends the preview to the signed-in administrator\'s own address only, marked as a test', async () => {
      const { service, mail, users } = build();
      const result = await service.testSend('STAFF_INVITED', { locale: 'en' }, ADMIN);
      expect(users.findOne).toHaveBeenCalledWith(42);
      expect(mail.send).toHaveBeenCalledTimes(1);
      expect(mail.send).toHaveBeenCalledWith(expect.objectContaining({ to: 'admin@example.com', subject: '[Test] STAFF_INVITATION/en', purpose: 'email event test', templateKey: 'STAFF_INVITATION' }));
      expect(result).toEqual({ sent: true, error: undefined, to: 'a***n@example.com' });
    });

    it('does not carry the event code, so a test never counts in the event\'s own sent and failed figures', async () => {
      const { service, mail } = build();
      await service.testSend('STAFF_INVITED', { locale: 'en' }, ADMIN);
      expect(mail.send.mock.calls[0][0]).not.toHaveProperty('eventCode');
    });

    it('is audited, with the event, the template and whether it was sent', async () => {
      const { service, audit, mail } = build();
      mail.send.mockResolvedValue({ sent: false, error: 'EAUTH' });
      const result = await service.testSend('STAFF_INVITED', { locale: 'ar' }, ADMIN);
      expect(result).toMatchObject({ sent: false, error: 'EAUTH' });
      expect(audit.record).toHaveBeenCalledWith({
        moduleName: EMAIL_EVENT_AUDIT_MODULE,
        entityId: 42,
        action: EMAIL_EVENT_AUDIT_ACTION.TEST_SENT,
        newValue: { eventCode: 'STAFF_INVITED', templateKey: 'STAFF_INVITATION', locale: 'ar', sent: false },
        performedBy: 42,
      });
    });

    it('400 when the administrator has no address, and sends nothing; a reserved event is refused', async () => {
      const { service, users, mail } = build();
      users.findOne.mockResolvedValue({ id: 42, email: null });
      await expect(service.testSend('STAFF_INVITED', { locale: 'en' }, ADMIN)).rejects.toThrow('Your account has no e-mail address');
      await expect(service.testSend('MISSING_DTU', { locale: 'en' }, ADMIN)).rejects.toThrow(BadRequestException);
      expect(mail.send).not.toHaveBeenCalled();
    });
  });

  it('answers the history of an event from the binding service', async () => {
    const { service, bindings } = build();
    bindings.history.mockResolvedValue([{ id: 1 }]);
    expect(await service.history('STAFF_INVITED')).toEqual([{ id: 1 }]);
    expect(bindings.history).toHaveBeenCalledWith('STAFF_INVITED');
  });

  it('lists the placeholders a template for an event may use', () => {
    const { service } = build();
    expect(service.supportedFor(EMAIL_EVENT.PASSWORD_RECOVERY_REQUESTED).sort()).toEqual(['buttonColor', 'companyName', 'email', 'expiryTime', 'firstName', 'recoveryLink']);
    expect(service.supportedFor('NO_SUCH_EVENT')).toEqual([]);
  });
});
