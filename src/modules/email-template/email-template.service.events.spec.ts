import { BadRequestException, NotFoundException } from '@nestjs/common';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { findDefaultTemplate } from './default-templates';
import { EMAIL_TEMPLATE_AUDIT_ACTION } from './email-template.constants';
import { EmailTemplateService } from './email-template.service';
import { EmailTemplate } from './entities/email-template.entity';
import { EmailTemplateVersion } from './entities/email-template-version.entity';

const PRINCIPAL: AuthenticatedUser = { sub: 42, email: 'admin@example.com', roleId: 1, roleName: 'SUPER_ADMIN' };

/**
 * The Event Assignments work on EmailTemplateService: the Enabled switch is as undoable as an edit (setActive snapshots), a template an e-mail
 * event uses cannot be saved into a state that would send blanks, and a preview or test e-mail can be written for one event — with that event's
 * own sample values (so Password Recovery no longer shows an empty link).
 */
describe('EmailTemplateService — events', () => {
  let templateRepo: { findOne: jest.Mock; save: jest.Mock; create: jest.Mock };
  let managerQb: { where: jest.Mock; setLock: jest.Mock; getOne: jest.Mock };
  let managerTemplateRepo: { createQueryBuilder: jest.Mock; save: jest.Mock };
  let managerVersionRepo: { count: jest.Mock; create: jest.Mock; save: jest.Mock; findOne: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let audit: { record: jest.Mock };
  let mail: { send: jest.Mock };
  let users: { findOne: jest.Mock };
  let bindings: { assertContentCompatible: jest.Mock };
  let current: EmailTemplate;
  let versions: Partial<EmailTemplateVersion>[];
  let service: EmailTemplateService;

  const base = (): EmailTemplate =>
    ({ id: 7, key: 'STAFF_INVITATION', locale: 'en', name: 'Staff invitation', subject: 'You are invited', bodyHtml: '<p>{{invitationLink}}</p>', bodyText: null, isActive: true, isSystem: true, updatedBy: null, createdAt: new Date('2026-01-01'), updatedAt: new Date('2026-01-01') }) as EmailTemplate;

  beforeEach(() => {
    current = base();
    versions = [];
    managerQb = { where: jest.fn().mockReturnThis(), setLock: jest.fn().mockReturnThis(), getOne: jest.fn(async () => current) };
    managerTemplateRepo = {
      createQueryBuilder: jest.fn(() => managerQb),
      save: jest.fn(async (entity: EmailTemplate) => {
        current = { ...current, ...entity };
        return current;
      }),
    };
    managerVersionRepo = {
      count: jest.fn(async () => versions.length),
      create: jest.fn((row: Partial<EmailTemplateVersion>) => row as EmailTemplateVersion),
      save: jest.fn(async (row: Partial<EmailTemplateVersion>) => {
        versions.push(row);
        return row as EmailTemplateVersion;
      }),
      findOne: jest.fn(),
    };
    const manager = { getRepository: jest.fn((entity: unknown) => (entity === EmailTemplate ? managerTemplateRepo : managerVersionRepo)) };
    dataSource = { transaction: jest.fn((callback: (m: unknown) => unknown) => callback(manager)) };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    mail = { send: jest.fn().mockResolvedValue({ sent: true }) };
    users = { findOne: jest.fn().mockResolvedValue({ id: 42, email: 'admin@example.com' }) };
    bindings = { assertContentCompatible: jest.fn().mockResolvedValue(undefined) };
    templateRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      save: jest.fn(async (entity: EmailTemplate) => ({ ...entity, id: 77, updatedAt: new Date() })),
      create: jest.fn((entity: Partial<EmailTemplate>) => entity as EmailTemplate),
    };
    service = new EmailTemplateService(
      templateRepo as never,
      {} as never, // version repository (the versions are written through the manager)
      {} as never, // attribute rows
      { getValueByKey: jest.fn().mockResolvedValue(null) } as never, // attributes: no branding saved yet
      audit as never,
      { sanitize: jest.fn((html: string) => html), isAvailable: jest.fn(() => true) } as never,
      mail as never,
      users as never,
      { get: jest.fn((key: string) => (key === 'STAFF_PORTAL_URL' ? 'https://portal.example.test/' : undefined)) } as never,
      dataSource as never,
      bindings as never,
    );
  });

  describe('setActive() — the Enabled switch is versioned like an edit', () => {
    it('saves the state it replaces as a version FIRST, in the same locked transaction, then switches', async () => {
      const result = await service.setActive(7, false, PRINCIPAL);

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(managerQb.setLock).toHaveBeenCalledWith('pessimistic_write');
      expect(versions).toHaveLength(1);
      expect(versions[0]).toMatchObject({ templateId: 7, versionNumber: 1, isActive: true, subject: 'You are invited', performedBy: 42 }); // the state BEFORE
      expect(result.isActive).toBe(false);
      expect(managerTemplateRepo.save).toHaveBeenCalledWith(expect.objectContaining({ isActive: false, updatedBy: 42 }));
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: EMAIL_TEMPLATE_AUDIT_ACTION.DEACTIVATED, entityId: 7 }), expect.anything());
    });

    it('records the activation too, numbering versions in sequence', async () => {
      current.isActive = false;
      versions.push({ templateId: 7, versionNumber: 1 });
      await service.setActive(7, true, PRINCIPAL);
      expect(versions[1]).toMatchObject({ versionNumber: 2, isActive: false });
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: EMAIL_TEMPLATE_AUDIT_ACTION.ACTIVATED }), expect.anything());
    });

    it('a switch that changes nothing writes no version, no row and no audit', async () => {
      await service.setActive(7, true, PRINCIPAL);
      expect(versions).toHaveLength(0);
      expect(managerTemplateRepo.save).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('404s for a template that does not exist, writing nothing', async () => {
      managerQb.getOne.mockResolvedValue(null);
      await expect(service.setActive(999, false, PRINCIPAL)).rejects.toBeInstanceOf(NotFoundException);
      expect(versions).toHaveLength(0);
    });

    it('a failure after the snapshot propagates (the real transaction rolls the snapshot back with it) and nothing is audited', async () => {
      managerTemplateRepo.save.mockRejectedValueOnce(new Error('connection lost'));
      await expect(service.setActive(7, false, PRINCIPAL)).rejects.toThrow('connection lost');
      expect(audit.record).not.toHaveBeenCalled();
    });
  });

  describe('a template an event uses cannot be saved into a state that would send blanks', () => {
    const refusal = new BadRequestException(['{{recoveryLink}} is not available to the event "Staff invitation sent" (STAFF_INVITED), which uses this template']);

    it('update(): refused BEFORE the version is written or anything is overwritten', async () => {
      bindings.assertContentCompatible.mockRejectedValue(refusal);
      await expect(service.update(7, { bodyHtml: '<p>{{recoveryLink}}</p>' }, PRINCIPAL)).rejects.toBe(refusal);
      expect(bindings.assertContentCompatible).toHaveBeenCalledWith('STAFF_INVITATION', ['You are invited', '<p>{{recoveryLink}}</p>', null]);
      expect(versions).toHaveLength(0);
      expect(managerTemplateRepo.save).not.toHaveBeenCalled();
    });

    it('update(): the subject and the plain-text version are checked too', async () => {
      await service.update(7, { subject: 'Hi {{firstName}}', bodyText: 'Open {{invitationLink}}' }, PRINCIPAL);
      expect(bindings.assertContentCompatible).toHaveBeenCalledWith('STAFF_INVITATION', ['Hi {{firstName}}', '<p>{{invitationLink}}</p>', 'Open {{invitationLink}}']);
    });

    it('update(): a rename or a switch alone (no content change) does not ask', async () => {
      await service.update(7, { name: 'Renamed' }, PRINCIPAL);
      expect(bindings.assertContentCompatible).not.toHaveBeenCalled();
    });

    it('create(): a new language version of a template that is already in use is checked against the events that use it', async () => {
      await service.create({ key: 'MY_INVITE', locale: 'ar', name: 'My invite', subject: 'مرحبا {{firstName}}', bodyHtml: '<p>{{invitationLink}}</p>' }, PRINCIPAL);
      expect(bindings.assertContentCompatible).toHaveBeenCalledWith('MY_INVITE', ['مرحبا {{firstName}}', '<p>{{invitationLink}}</p>', null]);
      expect(templateRepo.save).toHaveBeenCalled();
    });

    it('create(): refused, and nothing is stored, when an event using that key cannot supply a value', async () => {
      bindings.assertContentCompatible.mockRejectedValue(refusal);
      await expect(service.create({ key: 'MY_INVITE', locale: 'ar', name: 'x', subject: 's', bodyHtml: '<p>{{recoveryLink}}</p>' }, PRINCIPAL)).rejects.toBe(refusal);
      expect(templateRepo.save).not.toHaveBeenCalled();
    });

    it('restoreVersion(): an old version is not restored into an incompatible state', async () => {
      const version = { id: 501, templateId: 7, versionNumber: 1, name: 'Old', subject: 'Old {{firstName}}', bodyHtml: '<p>{{recoveryLink}}</p>', bodyText: null, isActive: true } as EmailTemplateVersion;
      managerVersionRepo.findOne.mockResolvedValue(version);
      bindings.assertContentCompatible.mockRejectedValue(refusal);
      await expect(service.restoreVersion(7, 501, PRINCIPAL)).rejects.toBe(refusal);
      expect(bindings.assertContentCompatible).toHaveBeenCalledWith('STAFF_INVITATION', ['Old {{firstName}}', '<p>{{recoveryLink}}</p>', null]);
      expect(versions).toHaveLength(0);
      expect(managerTemplateRepo.save).not.toHaveBeenCalled();
    });
  });

  describe('preview and test e-mail written for an event', () => {
    const recoveryContent = {
      locale: 'en' as const,
      subject: 'Reset your {{companyName}} password',
      bodyHtml: '<p>Hi {{firstName}}</p><a href="{{recoveryLink}}">Reset</a>',
    };

    it('uses the event\'s own sample values: Password Recovery shows a recovery link, not an empty one', async () => {
      const preview = await service.preview({ ...recoveryContent, eventCode: 'PASSWORD_RECOVERY_REQUESTED' });
      expect(preview.html).toContain('href="https://portal.example.test/reset-password?token=SAMPLE-LINK-THAT-DOES-NOT-WORK"');
      expect(preview.html).not.toContain('href=""');
      expect(preview.text).toContain('SAMPLE-LINK-THAT-DOES-NOT-WORK');
      expect(preview.direction).toBe('ltr');
    });

    it('also without an event: every placeholder has a sample, the recovery link included', async () => {
      const preview = await service.preview(recoveryContent);
      expect(preview.html).toContain('/reset-password?token=SAMPLE-LINK-THAT-DOES-NOT-WORK');
      expect(preview.html).not.toContain('href=""');
    });

    it('previews the shipped Password Recovery message completely, in both languages', async () => {
      for (const locale of ['en', 'ar'] as const) {
        const shipped = findDefaultTemplate('PASSWORD_RECOVERY', locale)!;
        const preview = await service.preview({ locale, subject: shipped.subject, bodyHtml: shipped.bodyHtml, eventCode: 'PASSWORD_RECOVERY_REQUESTED' });
        expect(`${preview.subject}${preview.html}${preview.text}`).not.toContain('{{');
        expect(preview.html).toContain('SAMPLE-LINK-THAT-DOES-NOT-WORK');
        expect(preview.direction).toBe(locale === 'ar' ? 'rtl' : 'ltr');
      }
    });

    it('refuses a value the event does not supply, naming it and the event — the message would go out with a blank', async () => {
      const attempt = service.preview({ locale: 'en', subject: 'Hi', bodyHtml: '<a href="{{invitationLink}}">x</a>', eventCode: 'PASSWORD_RECOVERY_REQUESTED' });
      await expect(attempt).rejects.toThrow(BadRequestException);
      await expect(attempt).rejects.toThrow('{{invitationLink}} is not supplied by the event "Password recovery requested" (PASSWORD_RECOVERY_REQUESTED)');
    });

    it('refuses an unknown event and a reserved one', async () => {
      await expect(service.preview({ ...recoveryContent, eventCode: 'NO_SUCH_EVENT' })).rejects.toThrow('Unknown e-mail event');
      await expect(service.preview({ ...recoveryContent, eventCode: 'BILL_GENERATED' })).rejects.toThrow(/no business trigger/);
    });

    it('the test e-mail goes to the administrator\'s own address only, with the event\'s samples, and sends nothing for a refused message', async () => {
      const result = await service.sendTest({ ...recoveryContent, eventCode: 'PASSWORD_RECOVERY_REQUESTED' }, PRINCIPAL);
      expect(mail.send).toHaveBeenCalledTimes(1);
      expect(mail.send).toHaveBeenCalledWith(expect.objectContaining({ to: 'admin@example.com', subject: '[Test] Reset your CCB password', purpose: 'email template test' }));
      expect(mail.send.mock.calls[0][0].html).toContain('SAMPLE-LINK-THAT-DOES-NOT-WORK');
      expect(result).toMatchObject({ sent: true, to: 'a***n@example.com' });

      mail.send.mockClear();
      await expect(service.sendTest({ locale: 'en', subject: 'Hi', bodyHtml: '{{invitationLink}}', eventCode: 'PASSWORD_RECOVERY_REQUESTED' }, PRINCIPAL)).rejects.toThrow(BadRequestException);
      expect(mail.send).not.toHaveBeenCalled();
    });
  });

  describe('findUsable()', () => {
    it('is the active stored row (edited words win), else the built-in text of that key and language, else nothing', async () => {
      templateRepo.findOne.mockResolvedValueOnce({ key: 'STAFF_INVITATION', locale: 'en', subject: 'Edited', bodyHtml: '<p>edited</p>', bodyText: 'edited', isActive: true });
      expect(await service.findUsable('STAFF_INVITATION', 'en')).toMatchObject({ source: 'stored', subject: 'Edited' });

      templateRepo.findOne.mockResolvedValueOnce(null); // no ACTIVE row (the query filters on is_active)
      expect(await service.findUsable('STAFF_INVITATION', 'ar')).toMatchObject({ source: 'shipped', locale: 'ar', bodyText: null });

      templateRepo.findOne.mockResolvedValueOnce(null);
      expect(await service.findUsable('MY_CUSTOM', 'en')).toBeNull();
      expect(templateRepo.findOne).toHaveBeenLastCalledWith({ where: { key: 'MY_CUSTOM', locale: 'en', isActive: true } });
    });
  });
});
