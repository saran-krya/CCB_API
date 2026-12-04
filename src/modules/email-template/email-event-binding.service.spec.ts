import { BadRequestException, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { EMAIL_EVENT_AUDIT_ACTION, EMAIL_EVENT_AUDIT_MODULE, EMAIL_EVENT_BINDING_CACHE_TTL_MS } from './email-event.constants';
import { EmailEventBindingService } from './email-event-binding.service';
import { ACTIVE_EMAIL_EVENTS, EMAIL_EVENT, EMAIL_EVENTS } from './email-events';
import { EmailEventBinding } from './entities/email-event-binding.entity';

const ADMIN: AuthenticatedUser = { sub: 42, email: 'admin@example.com', roleId: 1, roleName: 'SUPER_ADMIN' };
const row = (eventCode: string, templateKey: string, isEnabled = true, id = 1): EmailEventBinding =>
  ({ id, eventCode, templateKey, isEnabled, updatedBy: null, createdAt: new Date('2026-11-24'), updatedAt: new Date('2026-11-24') }) as EmailEventBinding;
const template = (key: string, locale: string, bodyHtml: string, subject = 'Hello {{firstName}}') => ({ id: 1, key, locale, subject, bodyHtml, bodyText: null });
const missingTable = () => Object.assign(new Error("Table 'ccb.email_event_bindings' doesn't exist"), { code: 'ER_NO_SUCH_TABLE', errno: 1146 });

function build(initial: EmailEventBinding[] = []) {
  let stored = [...initial];
  const clock = { now: 1_000_000 };
  jest.spyOn(Date, 'now').mockImplementation(() => clock.now);

  // what the transaction's manager sees
  const lockQb = { where: jest.fn().mockReturnThis(), setLock: jest.fn().mockReturnThis(), getOne: jest.fn() };
  const txRepo = {
    findOne: jest.fn(async ({ where }: { where: { eventCode: string } }) => stored.find((entry) => entry.eventCode === where.eventCode) ?? null),
    createQueryBuilder: jest.fn(() => lockQb),
    create: jest.fn((value: Partial<EmailEventBinding>) => ({ ...value }) as EmailEventBinding),
    save: jest.fn(async (value: EmailEventBinding) => {
      if (!value.id) {
        const inserted = { ...value, id: stored.length + 100 } as EmailEventBinding;
        stored = [...stored, inserted];
        return inserted;
      }
      stored = stored.map((entry) => (entry.id === value.id ? value : entry));
      return value;
    }),
  };
  lockQb.getOne.mockImplementation(async () => stored.find((entry) => entry.eventCode === (lockQb as unknown as { code?: string }).code) ?? stored[0] ?? null);
  const manager = { getRepository: jest.fn(() => txRepo) };

  const bindings = {
    // A database hands back fresh objects on every read, so a cached row is a snapshot, not a live reference.
    find: jest.fn(async () => stored.map((entry) => ({ ...entry }))),
    findOne: jest.fn(async ({ where }: { where: { eventCode: string } }) => stored.find((entry) => entry.eventCode === where.eventCode) ?? null),
    insert: jest.fn(async (value: Partial<EmailEventBinding>) => {
      stored = [...stored, { ...value, id: stored.length + 1 } as EmailEventBinding];
    }),
  };
  const templates = { find: jest.fn(async () => [] as ReturnType<typeof template>[]) };
  const audit = { record: jest.fn().mockResolvedValue(undefined), findByModuleAndEntity: jest.fn().mockResolvedValue([]) };
  const users = { find: jest.fn().mockResolvedValue([]) };
  const dataSource = {
    transaction: jest.fn(async (callback: (m: unknown) => unknown) => callback(manager)),
    getRepository: jest.fn(() => users),
  };
  const service = new EmailEventBindingService(bindings as never, templates as never, audit as never, dataSource as never);
  /** Makes the locking read return the row of this event (the real query is `WHERE id = :id`). */
  const lockRowOf = (eventCode: string) => {
    lockQb.getOne.mockImplementation(async () => stored.find((entry) => entry.eventCode === eventCode) ?? null);
  };
  return { service, bindings, templates, audit, users, dataSource, txRepo, clock, lockRowOf, rows: () => stored };
}

describe('EmailEventBindingService', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  describe('what an event uses', () => {
    it('is its built-in template, switched on, while no row is stored (the migration or the first start has not written it yet)', async () => {
      const { service } = build();
      expect(await service.getEffective(EMAIL_EVENT.STAFF_INVITED)).toMatchObject({ templateKey: 'STAFF_INVITATION', isEnabled: true, persisted: false });
      expect(await service.getEffective(EMAIL_EVENT.PASSWORD_RECOVERY_REQUESTED)).toMatchObject({ templateKey: 'PASSWORD_RECOVERY' });
    });

    it('is the stored assignment — a custom template key is as good as a built-in one', async () => {
      const { service } = build([row('STAFF_INVITED', 'MY_INVITE')]);
      expect(await service.getEffective('STAFF_INVITED')).toMatchObject({ templateKey: 'MY_INVITE', isEnabled: true, persisted: true });
    });

    it('always switched on for a mandatory event, whatever is stored', async () => {
      const { service } = build([row('STAFF_INVITED', 'STAFF_INVITATION', false)]);
      expect((await service.getEffective('STAFF_INVITED')).isEnabled).toBe(true);
    });

    it('switched off for an optional event only when its row says so', async () => {
      const { service } = build([row('INVITATION_EXPIRED', 'INVITATION_EXPIRED', false, 5)]);
      expect((await service.getEffective('INVITATION_EXPIRED')).isEnabled).toBe(false);
      expect((await service.getEffective('ACCOUNT_ACTIVATED')).isEnabled).toBe(true);
    });

    it('nothing at all for a reserved event, and a 404 for an unknown one', async () => {
      const { service } = build();
      expect(await service.getEffective(EMAIL_EVENT.BILL_GENERATED)).toMatchObject({ templateKey: null, isEnabled: false, persisted: false });
      await expect(service.getEffective('NO_SUCH_EVENT')).rejects.toThrow(NotFoundException);
    });

    it('lists every event of the catalogue, reserved ones included', async () => {
      const { service } = build();
      expect((await service.getAllEffective()).map((entry) => entry.eventCode)).toContain(EMAIL_EVENT.MISSING_DTU);
      expect((await service.getAllEffective()).length).toBe(EMAIL_EVENTS.length);
    });
  });

  describe('cache', () => {
    it('reads the table once within the time to live, and again after it has passed', async () => {
      const { service, bindings, clock } = build([row('STAFF_INVITED', 'MY_INVITE')]);
      await service.getEffective('STAFF_INVITED');
      await service.getEffective('CUSTOMER_INVITED');
      expect(bindings.find).toHaveBeenCalledTimes(1);

      clock.now += EMAIL_EVENT_BINDING_CACHE_TTL_MS + 1;
      await service.getEffective('STAFF_INVITED');
      expect(bindings.find).toHaveBeenCalledTimes(2);
    });

    it('another instance\'s change is picked up within the time to live (the instance that changed it forgets at once)', async () => {
      const { service, bindings, clock, rows } = build([row('STAFF_INVITED', 'STAFF_INVITATION')]);
      expect((await service.getEffective('STAFF_INVITED')).templateKey).toBe('STAFF_INVITATION');
      // a second API instance writes a new assignment
      rows()[0].templateKey = 'MY_INVITE';
      expect((await service.getEffective('STAFF_INVITED')).templateKey).toBe('STAFF_INVITATION'); // still cached, for a short time only
      clock.now += EMAIL_EVENT_BINDING_CACHE_TTL_MS + 1;
      expect((await service.getEffective('STAFF_INVITED')).templateKey).toBe('MY_INVITE');
      expect(bindings.find).toHaveBeenCalledTimes(2);
    });

    it('invalidate() makes the next read go to the database', async () => {
      const { service, bindings } = build();
      await service.getEffective('STAFF_INVITED');
      service.invalidate();
      await service.getEffective('STAFF_INVITED');
      expect(bindings.find).toHaveBeenCalledTimes(2);
    });

    it('keeps serving the last good copy when a later read fails (a send is never lost to a blip), and tries again soon', async () => {
      const { service, bindings, clock } = build([row('STAFF_INVITED', 'MY_INVITE')]);
      await service.getEffective('STAFF_INVITED');
      clock.now += EMAIL_EVENT_BINDING_CACHE_TTL_MS + 1;
      bindings.find.mockRejectedValueOnce(new Error('connection lost'));
      expect((await service.getEffective('STAFF_INVITED')).templateKey).toBe('MY_INVITE');
      clock.now += 6_000;
      await service.getEffective('STAFF_INVITED');
      expect(bindings.find).toHaveBeenCalledTimes(3);
    });

    it('falls back to the built-in templates when the very first read fails', async () => {
      const { service, bindings } = build();
      bindings.find.mockRejectedValue(new Error('connection lost'));
      expect(await service.getEffective('STAFF_INVITED')).toMatchObject({ templateKey: 'STAFF_INVITATION', isEnabled: true });
    });
  });

  describe('before the table exists (the migration has not been applied)', () => {
    it('every event sends its built-in template, the table\'s absence is reported once, and the service says it is unavailable', async () => {
      const { service, bindings } = build();
      bindings.find.mockRejectedValue(missingTable());
      expect(await service.getEffective('STAFF_INVITED')).toMatchObject({ templateKey: 'STAFF_INVITATION', isEnabled: true, persisted: false });
      expect(await service.isAvailable()).toBe(false);
      service.invalidate();
      await service.getEffective('CUSTOMER_INVITED');
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('saving an assignment answers 503 naming the migration, and writes nothing', async () => {
      const { service, bindings, dataSource, templates } = build();
      bindings.find.mockRejectedValue(missingTable());
      templates.find.mockResolvedValue([template('MY_INVITE', 'en', '<p>{{invitationLink}}</p>')]);
      await expect(service.assign('STAFF_INVITED', { templateKey: 'MY_INVITE' }, ADMIN)).rejects.toThrow(ServiceUnavailableException);
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('starting up does not fail, and writes nothing', async () => {
      const { service, bindings } = build();
      bindings.find.mockRejectedValue(missingTable());
      await expect(service.onModuleInit()).resolves.toBeUndefined();
      expect(bindings.insert).not.toHaveBeenCalled();
    });
  });

  describe('ensureBindings (first start)', () => {
    it('writes the default row of every active event that has none, and leaves existing rows alone', async () => {
      const { service, bindings } = build([row('STAFF_INVITED', 'MY_INVITE')]);
      await service.ensureBindings();
      expect(bindings.insert).toHaveBeenCalledTimes(ACTIVE_EMAIL_EVENTS.length - 1); // every active event but the one that already has a row
      const written = bindings.insert.mock.calls.map(([value]) => value);
      expect(written).not.toContainEqual(expect.objectContaining({ eventCode: 'STAFF_INVITED' }));
      expect(written).toContainEqual({ eventCode: 'PASSWORD_RECOVERY_REQUESTED', templateKey: 'PASSWORD_RECOVERY', isEnabled: true, updatedBy: null });
      expect(written.some((value) => ['BILL_GENERATED', 'MISSING_DTU'].includes(String(value.eventCode)))).toBe(false); // reserved events get no row
    });

    it('is not upset by another instance writing the same row at the same moment', async () => {
      const { service, bindings } = build();
      bindings.insert.mockRejectedValue(Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' }));
      await expect(service.ensureBindings()).resolves.toBeUndefined();
    });

    it('lets any other failure surface', async () => {
      const { service, bindings } = build();
      bindings.insert.mockRejectedValue(new Error('disk full'));
      await expect(service.ensureBindings()).rejects.toThrow('disk full');
    });
  });

  describe('assign — validation', () => {
    it('404 for an unknown event; 400 for a reserved one (no template can be assigned to it)', async () => {
      const { service } = build();
      await expect(service.assign('NO_SUCH_EVENT', { isEnabled: true }, ADMIN)).rejects.toThrow(NotFoundException);
      await expect(service.assign(EMAIL_EVENT.BILL_GENERATED, { templateKey: 'MY_INVITE' }, ADMIN)).rejects.toThrow(/no business trigger/);
    });

    it('400 when there is nothing to change', async () => {
      const { service } = build();
      await expect(service.assign('STAFF_INVITED', {}, ADMIN)).rejects.toThrow(BadRequestException);
    });

    it('a mandatory event cannot be switched off — refused by the service itself, whatever the controller let through', async () => {
      const { service, dataSource } = build();
      await expect(service.assign(EMAIL_EVENT.PASSWORD_RECOVERY_REQUESTED, { isEnabled: false }, ADMIN)).rejects.toThrow(/mandatory/);
      await expect(service.assign(EMAIL_EVENT.STAFF_INVITED, { templateKey: 'MY_INVITE', isEnabled: false }, ADMIN)).rejects.toThrow(/mandatory/);
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('404 for a template key that does not exist — an arbitrary key cannot be assigned', async () => {
      const { service, templates } = build();
      templates.find.mockResolvedValue([]);
      await expect(service.assign('STAFF_INVITED', { templateKey: 'NOT_A_TEMPLATE' }, ADMIN)).rejects.toThrow('There is no e-mail template with the key NOT_A_TEMPLATE');
    });

    it('400 naming the placeholder and the event when the template uses a value the event does not supply — in ANY of the template\'s languages', async () => {
      const { service, templates, dataSource } = build();
      templates.find.mockResolvedValue([
        template('MY_RESET', 'en', '<p>{{invitationLink}}</p>'),
        template('MY_RESET', 'ar', '<p>{{recoveryLink}}</p>'),
      ]);
      const attempt = service.assign(EMAIL_EVENT.PASSWORD_RECOVERY_REQUESTED, { templateKey: 'MY_RESET' }, ADMIN);
      await expect(attempt).rejects.toThrow(BadRequestException);
      await expect(service.assign(EMAIL_EVENT.PASSWORD_RECOVERY_REQUESTED, { templateKey: 'MY_RESET' }, ADMIN)).rejects.toThrow(
        'The template MY_RESET cannot be assigned to "Password recovery requested" (PASSWORD_RECOVERY_REQUESTED): {{invitationLink}} is not supplied by that event',
      );
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('accepts a custom template whose values all belong to the event (the branding\'s own values are always allowed)', async () => {
      const { service, templates, rows, lockRowOf } = build([row('STAFF_INVITED', 'STAFF_INVITATION')]);
      templates.find.mockResolvedValue([template('MY_INVITE', 'en', '<td bgcolor="{{buttonColor}}">{{invitationLink}} {{companyName}}</td>')]);
      lockRowOf('STAFF_INVITED');
      const result = await service.assign('STAFF_INVITED', { templateKey: 'MY_INVITE' }, ADMIN);
      expect(result.templateKey).toBe('MY_INVITE');
      expect(rows()[0]).toMatchObject({ templateKey: 'MY_INVITE', updatedBy: 42 });
    });
  });

  describe('assign — writing and audit', () => {
    it('saves the change and audits it in the SAME transaction, with who, and the values before and after', async () => {
      const { service, templates, audit, txRepo, lockRowOf } = build([row('STAFF_INVITED', 'STAFF_INVITATION', true, 7)]);
      templates.find.mockResolvedValue([template('MY_INVITE', 'en', '<p>{{invitationLink}}</p>')]);
      lockRowOf('STAFF_INVITED');

      await service.assign('STAFF_INVITED', { templateKey: 'MY_INVITE' }, ADMIN);

      expect(txRepo.save).toHaveBeenCalledTimes(1);
      expect(audit.record).toHaveBeenCalledTimes(1);
      const [dto, manager] = audit.record.mock.calls[0];
      expect(dto).toEqual({
        moduleName: EMAIL_EVENT_AUDIT_MODULE,
        entityId: 7,
        action: EMAIL_EVENT_AUDIT_ACTION.BINDING_CHANGED,
        oldValue: { eventCode: 'STAFF_INVITED', templateKey: 'STAFF_INVITATION', isEnabled: true },
        newValue: { eventCode: 'STAFF_INVITED', templateKey: 'MY_INVITE', isEnabled: true, changedFields: ['templateKey'] },
        performedBy: 42,
      });
      expect(manager).toBeDefined();
    });

    it('switches an optional event off and on, and audits each', async () => {
      const { service, audit, lockRowOf, rows } = build([row('INVITATION_EXPIRED', 'INVITATION_EXPIRED', true, 5)]);
      lockRowOf('INVITATION_EXPIRED');
      await service.assign('INVITATION_EXPIRED', { isEnabled: false }, ADMIN);
      expect(rows()[0].isEnabled).toBe(false);
      expect(audit.record.mock.calls[0][0].newValue).toMatchObject({ isEnabled: false, changedFields: ['isEnabled'] });
      expect((await service.getEffective('INVITATION_EXPIRED')).isEnabled).toBe(false);

      await service.assign('INVITATION_EXPIRED', { isEnabled: true }, ADMIN);
      expect(rows()[0].isEnabled).toBe(true);
      expect(audit.record).toHaveBeenCalledTimes(2);
    });

    it('forgets the cached assignments at once, so the change is in effect on this instance immediately', async () => {
      const { service, templates, bindings, lockRowOf } = build([row('STAFF_INVITED', 'STAFF_INVITATION', true, 7)]);
      templates.find.mockResolvedValue([template('MY_INVITE', 'en', '<p>{{invitationLink}}</p>')]);
      lockRowOf('STAFF_INVITED');
      await service.getEffective('STAFF_INVITED');
      expect(bindings.find).toHaveBeenCalledTimes(1);
      await service.assign('STAFF_INVITED', { templateKey: 'MY_INVITE' }, ADMIN);
      expect((await service.getEffective('STAFF_INVITED')).templateKey).toBe('MY_INVITE');
      expect(bindings.find.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it('a request that changes nothing writes nothing and audits nothing', async () => {
      const { service, templates, audit, txRepo, lockRowOf } = build([row('STAFF_INVITED', 'STAFF_INVITATION', true, 7)]);
      templates.find.mockResolvedValue([template('STAFF_INVITATION', 'en', '<p>{{invitationLink}}</p>')]);
      lockRowOf('STAFF_INVITED');
      await service.assign('STAFF_INVITED', { templateKey: 'STAFF_INVITATION' }, ADMIN);
      expect(txRepo.save).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('creates a missing row, auditing only when it differs from the built-in default', async () => {
      const first = build();
      first.templates.find.mockResolvedValue([template('MY_INVITE', 'en', '<p>{{invitationLink}}</p>')]);
      await first.service.assign('STAFF_INVITED', { templateKey: 'MY_INVITE' }, ADMIN);
      expect(first.rows()).toHaveLength(1);
      expect(first.rows()[0]).toMatchObject({ eventCode: 'STAFF_INVITED', templateKey: 'MY_INVITE', updatedBy: 42 });
      expect(first.audit.record).toHaveBeenCalledTimes(1);

      const second = build();
      second.templates.find.mockResolvedValue([template('STAFF_INVITATION', 'en', '<p>{{invitationLink}}</p>')]);
      await second.service.assign('STAFF_INVITED', { templateKey: 'STAFF_INVITATION' }, ADMIN);
      expect(second.audit.record).not.toHaveBeenCalled();
    });

    it('retries once when two administrators create the missing row at the same moment', async () => {
      const { service, templates, txRepo, audit } = build();
      templates.find.mockResolvedValue([template('MY_INVITE', 'en', '<p>{{invitationLink}}</p>')]);
      txRepo.save.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' }));
      await service.assign('STAFF_INVITED', { templateKey: 'MY_INVITE' }, ADMIN);
      expect(audit.record).toHaveBeenCalledTimes(1);
    });
  });

  describe('templates in use cannot be edited into an incompatible state', () => {
    it('refuses content that an event assigned to the key cannot supply, naming each event', async () => {
      const { service } = build([row('STAFF_INVITED', 'MY_INVITE'), row('CUSTOMER_INVITED', 'MY_INVITE', true, 2)]);
      await expect(service.assertContentCompatible('MY_INVITE', ['Hi {{firstName}}', '<a href="{{invitationLink}}">x</a> {{recoveryLink}}', null])).rejects.toMatchObject({
        response: {
          message: [
            expect.stringContaining('{{recoveryLink}} is not available to the event "Staff invitation sent" (STAFF_INVITED)'),
            expect.stringContaining('(CUSTOMER_INVITED)'),
          ],
        },
      });
    });

    it("refuses content that DROPS the value a mandatory event's recipient needs (the invitation link), naming the placeholder and the event — wording may change, the link may not", async () => {
      const { service } = build([row('STAFF_INVITED', 'MY_INVITE')]);
      await expect(service.assertContentCompatible('MY_INVITE', ['Hi {{firstName}}', '<p>You are invited.</p>', null])).rejects.toMatchObject({
        response: { message: [expect.stringContaining('{{invitationLink}} must stay in the message: the event "Staff invitation sent" (STAFF_INVITED) is mandatory')] },
      });
    });

    it('does not protect an OPTIONAL event: a workflow notice may be worded freely', async () => {
      const { service } = build([row('WORKFLOW_SLA_BREACHED', 'MY_SLA')]);
      await expect(service.assertContentCompatible('MY_SLA', ['Overdue', '<p>Please act.</p>', null])).resolves.toBeUndefined();
    });

    it("refuses to ASSIGN a template that leaves out a mandatory event's required value in one of its languages", async () => {
      const { service, templates } = build([]);
      templates.find.mockResolvedValue([
        { id: 1, locale: 'en', subject: 'Hi', bodyHtml: '<a href="{{invitationLink}}">x</a>', bodyText: null },
        { id: 2, locale: 'ar', subject: 'مرحبا', bodyHtml: '<p>no link</p>', bodyText: null },
      ] as never);
      await expect(service.assertAssignable(EMAIL_EVENTS.find((e) => e.code === 'STAFF_INVITED')!, 'MY_INVITE')).rejects.toMatchObject({
        response: expect.objectContaining({ message: expect.stringContaining('{{invitationLink}}') }),
      });
    });

    it('allows content every one of those events supplies', async () => {
      const { service } = build([row('STAFF_INVITED', 'MY_INVITE')]);
      await expect(service.assertContentCompatible('MY_INVITE', ['Hi {{firstName}}', '<a href="{{invitationLink}}">{{companyName}}</a>', 'text'])).resolves.toBeUndefined();
    });

    it('a built-in template is also protected through the event it is the default of, even when another template is assigned (it is that event\'s fallback)', async () => {
      const { service } = build([row('PASSWORD_RECOVERY_REQUESTED', 'MY_RESET')]);
      await expect(service.assertContentCompatible('PASSWORD_RECOVERY', ['<a href="{{invitationLink}}">x</a>'])).rejects.toThrow(BadRequestException);
    });

    it('a template no event uses is not constrained here (only the global placeholder list applies)', async () => {
      const { service } = build();
      await expect(service.assertContentCompatible('UNUSED_DRAFT', ['{{recoveryLink}} {{invitationLink}}'])).resolves.toBeUndefined();
    });

    it('says which events use a key', async () => {
      const { service } = build([row('STAFF_INVITED', 'MY_INVITE'), row('INVITATION_RESENT', 'MY_INVITE', true, 4)]);
      expect((await service.eventsAssignedTemplate('MY_INVITE')).map((event) => event.code).sort()).toEqual(['INVITATION_RESENT', 'STAFF_INVITED']);
      expect((await service.eventsAssignedTemplate('STAFF_INVITATION')).map((event) => event.code)).toEqual([]);
      expect((await service.eventsReferencingTemplate('STAFF_INVITATION')).map((event) => event.code)).toEqual(['STAFF_INVITED']);
    });
  });

  describe('history', () => {
    it('lists the changes of one event newest first, with the actor\'s name and the values before and after', async () => {
      const { service, audit, users } = build([row('STAFF_INVITED', 'MY_INVITE', true, 7)]);
      audit.findByModuleAndEntity.mockResolvedValue([
        {
          id: 91,
          createdAt: new Date('2026-11-24T10:00:00Z'),
          performedBy: 42,
          oldValue: JSON.stringify({ eventCode: 'STAFF_INVITED', templateKey: 'STAFF_INVITATION', isEnabled: true }),
          newValue: JSON.stringify({ eventCode: 'STAFF_INVITED', templateKey: 'MY_INVITE', isEnabled: true, changedFields: ['templateKey'] }),
        },
      ]);
      users.find.mockResolvedValue([{ id: 42, firstName: 'Mona', lastName: 'Admin' }]);

      const history = await service.history('STAFF_INVITED');

      expect(audit.findByModuleAndEntity).toHaveBeenCalledWith(EMAIL_EVENT_AUDIT_MODULE, 7, EMAIL_EVENT_AUDIT_ACTION.BINDING_CHANGED, expect.any(Number));
      expect(history).toEqual([
        {
          id: 91,
          at: new Date('2026-11-24T10:00:00Z'),
          actor: { id: 42, name: 'Mona Admin' },
          before: { templateKey: 'STAFF_INVITATION', isEnabled: true },
          after: { templateKey: 'MY_INVITE', isEnabled: true },
          changedFields: ['templateKey'],
        },
      ]);
    });

    it('is empty for an event with no stored row, for a reserved event and while the table does not exist; 404 for an unknown event', async () => {
      const { service, bindings } = build();
      expect(await service.history('STAFF_INVITED')).toEqual([]);
      expect(await service.history(EMAIL_EVENT.BILL_GENERATED)).toEqual([]);
      bindings.findOne.mockRejectedValue(missingTable());
      expect(await service.history('STAFF_INVITED')).toEqual([]);
      await expect(service.history('NO_SUCH_EVENT')).rejects.toThrow(NotFoundException);
    });

    it('keeps a change by an account that no longer exists, with no name', async () => {
      const { service, audit } = build([row('STAFF_INVITED', 'MY_INVITE', true, 7)]);
      audit.findByModuleAndEntity.mockResolvedValue([{ id: 1, createdAt: new Date(), performedBy: 99, oldValue: null, newValue: null }]);
      expect((await service.history('STAFF_INVITED'))[0]).toMatchObject({ actor: { id: 99, name: null }, before: null, after: null, changedFields: [] });
    });
  });
});
