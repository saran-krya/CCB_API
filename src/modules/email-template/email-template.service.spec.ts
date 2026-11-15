import { BadRequestException, NotFoundException } from '@nestjs/common';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { LOCK_MODE } from '../../common/constants/database.constants';
import { EmailTemplate } from './entities/email-template.entity';
import { EmailTemplateVersion } from './entities/email-template-version.entity';
import { EmailTemplateService } from './email-template.service';
import { EMAIL_TEMPLATE_AUDIT_ACTION, EMAIL_TEMPLATE_MESSAGE } from './email-template.constants';

/**
 * Phase 5 — "Add email template version history and management". These tests cover exactly what used to be
 * missing (see docs/AUDIT_REMEDIATION_TRACKER.md): EmailTemplateService.update() overwrote a template's
 * subject/body directly with no history and no transaction, so a version row could never be guaranteed to
 * exist for an edit, or guaranteed NOT to exist for a no-op.
 *
 * `dataSource.transaction` is mocked to run its callback against a stub manager and return whatever the
 * callback returns — the same technique `role-remove-safety.spec.ts` already uses for RoleService (see that
 * file's own comment: "Mirrors the real DataSource.transaction signature closely enough for this unit"). This
 * proves the SEQUENCE of operations inside one callback (lock → snapshot → overwrite → audit, all against the
 * same manager) and that a thrown error inside it propagates out uncommitted-looking (nothing after the throw
 * runs) — which is what makes a real `DataSource.transaction` roll back the whole thing. It does NOT exercise
 * real row locking or a real ROLLBACK; that needs a live database, out of reach of this unit suite (see the
 * audit remediation tracker's own repeated note that no migration has been run against any database).
 */
describe('EmailTemplateService — version history', () => {
  let service: EmailTemplateService;
  let templateRepo: { findOne: jest.Mock; createQueryBuilder: jest.Mock };
  let versionRepo: { count: jest.Mock; createQueryBuilder: jest.Mock };
  let templateQb: { where: jest.Mock; setLock: jest.Mock; getOne: jest.Mock };
  let managerTemplateRepo: { createQueryBuilder: jest.Mock; save: jest.Mock };
  let managerVersionRepo: { count: jest.Mock; create: jest.Mock; save: jest.Mock; findOne: jest.Mock };
  let managerQb: { where: jest.Mock; setLock: jest.Mock; getOne: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let audit: { record: jest.Mock };
  let sanitizer: { sanitize: jest.Mock; isAvailable: jest.Mock };
  let currentTemplate: EmailTemplate;
  let savedVersions: Partial<EmailTemplateVersion>[];

  const PRINCIPAL: AuthenticatedUser = { sub: 42, email: 'admin@example.com', roleId: 1, roleName: 'SUPER_ADMIN' };

  const baseTemplate = (): EmailTemplate =>
    ({
      id: 7,
      key: 'STAFF_INVITATION',
      locale: 'en',
      name: 'Staff invitation',
      subject: 'You are invited',
      bodyHtml: '<p>Welcome</p>',
      bodyText: null,
      isActive: true,
      isSystem: true,
      updatedBy: null,
      createdAt: new Date('2026-01-01'),
      updatedAt: new Date('2026-01-01'),
    }) as EmailTemplate;

  beforeEach(() => {
    currentTemplate = baseTemplate();
    savedVersions = [];

    managerQb = {
      where: jest.fn().mockReturnThis(),
      setLock: jest.fn().mockReturnThis(),
      getOne: jest.fn(() => Promise.resolve(currentTemplate)),
    };
    managerTemplateRepo = {
      createQueryBuilder: jest.fn(() => managerQb),
      save: jest.fn((entity: EmailTemplate) => {
        currentTemplate = { ...currentTemplate, ...entity };
        return Promise.resolve(currentTemplate);
      }),
    };
    managerVersionRepo = {
      count: jest.fn(() => Promise.resolve(savedVersions.length)),
      create: jest.fn((row: Partial<EmailTemplateVersion>) => row as EmailTemplateVersion),
      save: jest.fn((row: Partial<EmailTemplateVersion>) => {
        savedVersions.push(row);
        return Promise.resolve(row as EmailTemplateVersion);
      }),
      findOne: jest.fn(),
    };

    const manager = {
      getRepository: jest.fn((entity: unknown) => {
        if (entity === EmailTemplate) return managerTemplateRepo;
        if (entity === EmailTemplateVersion) return managerVersionRepo;
        throw new Error(`Unexpected getRepository(${String(entity)})`);
      }),
    };

    dataSource = { transaction: jest.fn((cb: (m: unknown) => unknown) => cb(manager)) };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    sanitizer = { sanitize: jest.fn((html: string) => html), isAvailable: jest.fn(() => true) };

    templateQb = { where: jest.fn().mockReturnThis(), setLock: jest.fn().mockReturnThis(), getOne: jest.fn() };
    templateRepo = { findOne: jest.fn(), createQueryBuilder: jest.fn(() => templateQb) };
    versionRepo = { count: jest.fn(), createQueryBuilder: jest.fn() };

    service = new EmailTemplateService(
      templateRepo as any,
      versionRepo as any,
      {} as any, // attributeRows
      {} as any, // attributes
      audit as any,
      sanitizer as any,
      {} as any, // mail
      {} as any, // users
      {} as any, // config
      dataSource as any,
    );
  });

  describe('update()', () => {
    it('snapshots the CURRENT content as version 1 before applying the first edit', async () => {
      const result = await service.update(7, { subject: 'New subject' }, PRINCIPAL);

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(managerQb.setLock).toHaveBeenCalledWith(LOCK_MODE.PESSIMISTIC_WRITE);

      expect(savedVersions).toHaveLength(1);
      expect(savedVersions[0]).toMatchObject({
        templateId: 7,
        versionNumber: 1,
        subject: 'You are invited', // the OLD subject, not the new one
        bodyHtml: '<p>Welcome</p>',
        performedBy: 42,
      });

      expect(result.subject).toBe('New subject');
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: EMAIL_TEMPLATE_AUDIT_ACTION.UPDATED, newValue: expect.objectContaining({ changedFields: ['subject'] }) }),
        expect.anything(),
      );
    });

    it('numbers a second edit sequentially (version 2), not restarting at 1', async () => {
      savedVersions.push({ templateId: 7, versionNumber: 1 } as Partial<EmailTemplateVersion>);

      await service.update(7, { subject: 'Another subject' }, PRINCIPAL);

      expect(savedVersions).toHaveLength(2);
      expect(savedVersions[1]).toMatchObject({ versionNumber: 2 });
    });

    it('creates NO version row for a no-op save (nothing actually changed)', async () => {
      await service.update(7, { subject: currentTemplate.subject }, PRINCIPAL);

      expect(savedVersions).toHaveLength(0);
      expect(managerTemplateRepo.save).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('404s when the template does not exist, and writes no version row', async () => {
      managerQb.getOne.mockResolvedValue(undefined);

      await expect(service.update(999, { subject: 'x' }, PRINCIPAL)).rejects.toBeInstanceOf(NotFoundException);
      expect(savedVersions).toHaveLength(0);
    });

    it('a failure after the snapshot (e.g. the overwrite itself failing) propagates out of the transaction instead of being swallowed', async () => {
      managerTemplateRepo.save.mockRejectedValueOnce(new Error('connection lost'));

      await expect(service.update(7, { subject: 'New subject' }, PRINCIPAL)).rejects.toThrow('connection lost');
      // The snapshot was written to the (mocked) manager before the failing save — in a REAL transaction this
      // row would roll back together with everything else in the same callback; this unit only proves the
      // callback never reaches `audit.record` (nothing commits past the point of failure).
      expect(audit.record).not.toHaveBeenCalled();
    });
  });

  describe('restoreVersion()', () => {
    const PAST_VERSION = {
      id: 501,
      templateId: 7,
      versionNumber: 1,
      name: 'Old name',
      subject: 'Old subject',
      bodyHtml: '<p>Old body</p>',
      bodyText: null,
      isActive: true,
      performedBy: 1,
    } as EmailTemplateVersion;

    it('restores the past version content AND creates a new version of what was current before the rollback', async () => {
      savedVersions.push({ templateId: 7, versionNumber: 1 } as Partial<EmailTemplateVersion>);
      managerVersionRepo.findOne.mockResolvedValue(PAST_VERSION);

      const result = await service.restoreVersion(7, 501, PRINCIPAL);

      // The pre-rollback state (the CURRENT row before this call) was snapshotted as version 2 — not overwritten,
      // not reused as version 1 again.
      expect(savedVersions).toHaveLength(2);
      expect(savedVersions[1]).toMatchObject({ versionNumber: 2, subject: 'You are invited', bodyHtml: '<p>Welcome</p>' });

      expect(result.subject).toBe('Old subject');
      expect(result.bodyHtml).toBe('<p>Old body</p>');
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: EMAIL_TEMPLATE_AUDIT_ACTION.RESTORED, newValue: expect.objectContaining({ restoredVersionNumber: 1 }) }),
        expect.anything(),
      );
    });

    it('404s on a version id that does not belong to this template (or does not exist), and writes nothing', async () => {
      managerVersionRepo.findOne.mockResolvedValue(undefined);

      await expect(service.restoreVersion(7, 999, PRINCIPAL)).rejects.toThrow(EMAIL_TEMPLATE_MESSAGE.VERSION_NOT_FOUND);
      expect(savedVersions).toHaveLength(0);
      expect(managerTemplateRepo.save).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('404s when the template itself does not exist', async () => {
      managerQb.getOne.mockResolvedValue(undefined);

      await expect(service.restoreVersion(999, 501, PRINCIPAL)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('resetToDefault()', () => {
    it('also snapshots the current content first — a reset overwrites content exactly like update() does', async () => {
      currentTemplate.key = 'STAFF_INVITATION';
      currentTemplate.locale = 'en';
      currentTemplate.isSystem = true;

      await service.resetToDefault(7, PRINCIPAL);

      expect(savedVersions).toHaveLength(1);
      expect(savedVersions[0]).toMatchObject({ versionNumber: 1, subject: 'You are invited' });
    });

    it('refuses a non-system template without writing a version row', async () => {
      currentTemplate.isSystem = false;

      await expect(service.resetToDefault(7, PRINCIPAL)).rejects.toBeInstanceOf(BadRequestException);
      expect(savedVersions).toHaveLength(0);
    });
  });

  describe('listVersions()', () => {
    it('404s when the template does not exist (never confused with "no history yet")', async () => {
      templateRepo.findOne.mockResolvedValue(undefined);

      await expect(service.listVersions(999)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('resolves the actor the same way AuditLogQueryService does: a recorded id with no matching user still returns an id, with name/email null', async () => {
      templateRepo.findOne.mockResolvedValue(currentTemplate);
      const qb = {
        withDeleted: jest.fn().mockReturnThis(),
        leftJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([
          {
            id: 1,
            templateId: 7,
            versionNumber: 2,
            name: 'Name',
            subject: 'Subject',
            bodyHtml: '<p>Body</p>',
            bodyText: null,
            isActive: 1,
            performedBy: 42,
            actorFirstName: null,
            actorLastName: null,
            actorEmail: null,
            createdAt: '2026-02-01T00:00:00.000Z',
          },
        ]),
      };
      versionRepo.createQueryBuilder.mockReturnValue(qb);

      const rows = await service.listVersions(7);

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: 1, versionNumber: 2, isActive: true, performedBy: { id: 42, name: null, email: null } });
    });
  });
});
