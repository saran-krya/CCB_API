import { Logger } from '@nestjs/common';
import { EmailDispatchService, prepareVariables } from './email-dispatch.service';
import { EMAIL_DELIVERY_OUTCOME, EMAIL_SKIP_REASON } from './email-event.constants';
import { EMAIL_EVENT, findEmailEvent } from './email-events';
import { UsableTemplate } from './email-template-resolution';

const STAFF_VALUES = {
  firstName: 'Sara',
  lastName: 'Ahmed',
  email: 'sara@example.com',
  invitedBy: 'Admin',
  invitationLink: 'https://app.example.com/accept-invitation?token=abc',
  expiryTime: 'in 24 hours',
};

const stored = (key: string, locale: string, overrides: Partial<UsableTemplate> = {}): UsableTemplate => ({
  key,
  locale,
  subject: 'Hello {{firstName}}',
  bodyHtml: '<p>{{invitationLink}}</p>',
  bodyText: null,
  source: 'stored',
  ...overrides,
});

interface Setup {
  templates?: UsableTemplate[];
  binding?: Partial<{ templateKey: string | null; isEnabled: boolean }>;
  mailResult?: { sent: boolean; error?: string };
  policyAllows?: boolean;
  withPolicy?: boolean;
}

function build(setup: Setup = {}) {
  const available = setup.templates ?? [stored('STAFF_INVITATION', 'en'), stored('STAFF_INVITATION', 'ar')];
  const templates = {
    findUsable: jest.fn(async (key: string, locale: string) => available.find((entry) => entry.key === key && entry.locale === locale) ?? null),
    renderUsable: jest.fn(async (template: UsableTemplate, values: Record<string, string>) => ({
      subject: `${template.key}/${template.locale}`,
      html: JSON.stringify(values),
      text: 'plain',
    })),
  };
  const bindings = {
    getEffective: jest.fn(async (code: string) => ({
      eventCode: code,
      templateKey: setup.binding && 'templateKey' in setup.binding ? setup.binding.templateKey : (findEmailEvent(code)?.defaultTemplateKey ?? null),
      isEnabled: setup.binding?.isEnabled ?? true,
      persisted: true,
      updatedAt: null,
      updatedBy: null,
    })),
  };
  const mail = { send: jest.fn(async () => setup.mailResult ?? { sent: true }) };
  const taskRunLog = { record: jest.fn(async (_name: string, fn: () => Promise<unknown>) => fn()) };
  const policy = { allowedRecipients: jest.fn(async (_category: string, _channel: string, ids: number[]) => (setup.policyAllows === false ? [] : ids)) };
  const service = new EmailDispatchService(templates as never, bindings as never, mail as never, taskRunLog as never, (setup.withPolicy === false ? undefined : policy) as never);
  return { service, templates, bindings, mail, taskRunLog, policy };
}

describe('prepareVariables — the event contract', () => {
  const event = findEmailEvent(EMAIL_EVENT.STAFF_INVITED)!;

  it('keeps the values of the contract as text, drops anything else, and reports what is missing', () => {
    const prepared = prepareVariables(event, { ...STAFF_VALUES, lastName: undefined, expiryTime: null, secret: 'x', companyName: 'ignored by the renderer anyway' });
    expect(prepared.values).toMatchObject({ firstName: 'Sara', invitationLink: STAFF_VALUES.invitationLink });
    expect(prepared.values).not.toHaveProperty('secret');
    expect(prepared.missingRequired).toEqual([]);
    expect(prepared.missingOptional.sort()).toEqual(['expiryTime', 'lastName']);
    expect(prepared.ignored).toEqual(['secret']);
  });

  it('a required value that is blank counts as missing; an optional value that is present but empty does not', () => {
    const prepared = prepareVariables(event, { ...STAFF_VALUES, invitationLink: '   ', lastName: '' });
    expect(prepared.missingRequired).toEqual(['invitationLink']);
    expect(prepared.missingOptional).toEqual([]);
    expect(prepared.values.lastName).toBe('');
  });

  it('turns numbers into text', () => {
    const escalation = findEmailEvent(EMAIL_EVENT.WORKFLOW_ESCALATED)!;
    const prepared = prepareVariables(escalation, { workflowTypeLabel: 'Tariff', businessObjectId: 12, fromLevel: 1, toLevel: 2, newSlaDueTime: '1 Dec 2026' });
    expect(prepared.values).toMatchObject({ businessObjectId: '12', fromLevel: '1', toLevel: '2' });
    expect(prepared.missingRequired).toEqual([]);
  });
});

describe('EmailDispatchService.sendForEvent', () => {
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'debug').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  describe('the normal send', () => {
    it('sends the assigned template once, through MailService.send, with the event code and the template key', async () => {
      const { service, mail } = build();
      const result = await service.sendForEvent(EMAIL_EVENT.STAFF_INVITED, { to: 'sara@example.com', locale: 'en' }, STAFF_VALUES);

      expect(result).toEqual({ sent: true, error: undefined, eventCode: 'STAFF_INVITED', templateKey: 'STAFF_INVITATION', locale: 'en' });
      expect(mail.send).toHaveBeenCalledTimes(1);
      expect(mail.send).toHaveBeenCalledWith({
        to: 'sara@example.com',
        subject: 'STAFF_INVITATION/en',
        html: JSON.stringify({ firstName: 'Sara', lastName: 'Ahmed', email: 'sara@example.com', invitedBy: 'Admin', invitationLink: STAFF_VALUES.invitationLink, expiryTime: 'in 24 hours' }),
        text: 'plain',
        purpose: 'account invitation',
        eventCode: 'STAFF_INVITED',
        templateKey: 'STAFF_INVITATION',
      });
    });

    it('applies the recipient\'s language: an Arabic recipient gets the Arabic version, a stored preference like "Arabic" counts', async () => {
      const { service, mail } = build();
      await service.sendForEvent(EMAIL_EVENT.STAFF_INVITED, { to: 'sara@example.com', locale: 'Arabic' }, STAFF_VALUES);
      expect(mail.send).toHaveBeenCalledWith(expect.objectContaining({ subject: 'STAFF_INVITATION/ar' }));
      await service.sendForEvent(EMAIL_EVENT.STAFF_INVITED, { to: 'sara@example.com', locale: 'fr' }, STAFF_VALUES);
      expect(mail.send).toHaveBeenLastCalledWith(expect.objectContaining({ subject: 'STAFF_INVITATION/en' }));
    });

    it('sends a CUSTOM template assigned to the event, in the recipient\'s language, and records that key', async () => {
      const { service, mail, taskRunLog } = build({
        binding: { templateKey: 'MY_INVITE' },
        templates: [stored('MY_INVITE', 'en'), stored('MY_INVITE', 'ar', { subject: 'مرحبا' }), stored('STAFF_INVITATION', 'en')],
      });
      const result = await service.sendForEvent(EMAIL_EVENT.STAFF_INVITED, { to: 'sara@example.com', locale: 'ar' }, STAFF_VALUES);
      expect(result).toMatchObject({ sent: true, templateKey: 'MY_INVITE', locale: 'ar' });
      expect(mail.send).toHaveBeenCalledWith(expect.objectContaining({ subject: 'MY_INVITE/ar', templateKey: 'MY_INVITE', eventCode: 'STAFF_INVITED' }));
      expect(taskRunLog.record).not.toHaveBeenCalled(); // MailService itself records a real send
    });

    it('falls back from the assigned template to English, then to the event\'s own default — and says so in the log', async () => {
      const english = build({ binding: { templateKey: 'MY_INVITE' }, templates: [stored('MY_INVITE', 'en'), stored('STAFF_INVITATION', 'ar')] });
      expect((await english.service.sendForEvent(EMAIL_EVENT.STAFF_INVITED, { to: 'a@b.test', locale: 'ar' }, STAFF_VALUES)).locale).toBe('en');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('after passing over'));

      const fallback = build({ binding: { templateKey: 'MY_INVITE' }, templates: [stored('STAFF_INVITATION', 'ar')] });
      expect(await fallback.service.sendForEvent(EMAIL_EVENT.STAFF_INVITED, { to: 'a@b.test', locale: 'ar' }, STAFF_VALUES)).toMatchObject({ sent: true, templateKey: 'STAFF_INVITATION', locale: 'ar' });
    });

    it('fails clearly — and sends nothing — when no usable template exists', async () => {
      const { service, mail, taskRunLog } = build({ templates: [] });
      const result = await service.sendForEvent(EMAIL_EVENT.STAFF_INVITED, { to: 'sara@example.com', locale: 'en' }, STAFF_VALUES);
      expect(result.sent).toBe(false);
      expect(result.error).toContain('No usable e-mail template for the event STAFF_INVITED');
      expect(mail.send).not.toHaveBeenCalled();
      const [name, , options] = taskRunLog.record.mock.calls[0] as unknown as [string, unknown, { eventCode: string; outcome: () => string; isFailure: () => boolean }];
      expect(name).toBe('email:account invitation');
      expect(options).toMatchObject({ eventCode: 'STAFF_INVITED' });
      expect(options.outcome()).toBe(EMAIL_DELIVERY_OUTCOME.FAILED);
      expect(options.isFailure()).toBe(true);
    });

    it('reports an SMTP failure as not sent, with the mail server\'s own reason', async () => {
      const { service } = build({ mailResult: { sent: false, error: 'EAUTH | responseCode=535' } });
      const result = await service.sendForEvent(EMAIL_EVENT.STAFF_INVITED, { to: 'sara@example.com', locale: 'en' }, STAFF_VALUES);
      expect(result).toMatchObject({ sent: false, error: 'EAUTH | responseCode=535', eventCode: 'STAFF_INVITED' });
    });

    it('never throws — an unexpected failure comes back as a result', async () => {
      const { service, templates, mail } = build();
      templates.findUsable.mockRejectedValue(new Error('database gone'));
      await expect(service.sendForEvent(EMAIL_EVENT.STAFF_INVITED, { to: 'sara@example.com' }, STAFF_VALUES)).resolves.toMatchObject({ sent: false, error: 'database gone' });
      expect(mail.send).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalled();
    });

    it('sends one e-mail per call, never two', async () => {
      const { service, mail } = build();
      await service.sendForEvent(EMAIL_EVENT.STAFF_INVITED, { to: 'sara@example.com' }, STAFF_VALUES);
      expect(mail.send).toHaveBeenCalledTimes(1);
    });
  });

  describe('events and recipients that cannot send', () => {
    it('an unknown event sends nothing', async () => {
      const { service, mail } = build();
      const result = await service.sendForEvent('NO_SUCH_EVENT', { to: 'sara@example.com' }, {});
      expect(result).toMatchObject({ sent: false, eventCode: 'NO_SUCH_EVENT' });
      expect(mail.send).not.toHaveBeenCalled();
    });

    it.each([
      EMAIL_EVENT.REGISTRATION_SUBMITTED,
      EMAIL_EVENT.REGISTRATION_REJECTED,
      EMAIL_EVENT.BILL_GENERATED,
      EMAIL_EVENT.PAYMENT_RECEIPT,
      EMAIL_EVENT.METER_READING_ANOMALY,
      EMAIL_EVENT.MISSING_DTU,
      EMAIL_EVENT.FIELD_INSPECTION_REQUESTED,
      EMAIL_EVENT.APPROVAL_REQUESTED,
    ])('the reserved event %s never sends, whatever it is handed, and the skip is recorded', async (code) => {
      const { service, mail, taskRunLog } = build();
      const result = await service.sendForEvent(code, { to: 'sara@example.com' }, { firstName: 'Sara' });
      expect(result).toMatchObject({ sent: false, skipped: EMAIL_SKIP_REASON.RESERVED, eventCode: code });
      expect(mail.send).not.toHaveBeenCalled();
      const options = (taskRunLog.record.mock.calls[0] as unknown[])[2] as { outcome: () => string; isFailure: () => boolean };
      expect(options.outcome()).toBe(EMAIL_DELIVERY_OUTCOME.SKIPPED);
      expect(options.isFailure()).toBe(false);
    });

    it('a recipient with no usable address fails without sending', async () => {
      const { service, mail } = build();
      expect(await service.sendForEvent(EMAIL_EVENT.STAFF_INVITED, { to: '  ' }, STAFF_VALUES)).toMatchObject({ sent: false, error: 'The recipient has no e-mail address' });
      expect(await service.sendForEvent(EMAIL_EVENT.STAFF_INVITED, { to: 'not-an-address' }, STAFF_VALUES)).toMatchObject({ sent: false });
      expect(mail.send).not.toHaveBeenCalled();
    });
  });

  describe('variables', () => {
    it('fails safely — and records the failure — when a required value is missing', async () => {
      const { service, mail, templates, taskRunLog } = build();
      const result = await service.sendForEvent(EMAIL_EVENT.STAFF_INVITED, { to: 'sara@example.com' }, { ...STAFF_VALUES, invitationLink: '' });
      expect(result).toMatchObject({ sent: false, error: 'Required value(s) missing for STAFF_INVITED: invitationLink' });
      expect(mail.send).not.toHaveBeenCalled();
      expect(templates.findUsable).not.toHaveBeenCalled();
      expect(taskRunLog.record).toHaveBeenCalledTimes(1);
    });

    it('logs a warning for a missing optional value and still sends (the message goes out with nothing in its place)', async () => {
      const { service, mail } = build();
      const { lastName: _lastName, ...withoutLastName } = STAFF_VALUES;
      void _lastName;
      const result = await service.sendForEvent(EMAIL_EVENT.STAFF_INVITED, { to: 'sara@example.com' }, withoutLastName);
      expect(result.sent).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('optional value(s) not supplied'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('lastName'));
      expect(mail.send).toHaveBeenCalledTimes(1);
    });

    it('hands the renderer only the values of the contract', async () => {
      const { service, templates } = build();
      await service.sendForEvent(EMAIL_EVENT.STAFF_INVITED, { to: 'sara@example.com' }, { ...STAFF_VALUES, passwordHash: 'must never reach a template' });
      const values = templates.renderUsable.mock.calls[0][1];
      expect(values).not.toHaveProperty('passwordHash');
    });

    it('never writes the recipient\'s full address to the log', async () => {
      const { service } = build({ templates: [] });
      await service.sendForEvent(EMAIL_EVENT.STAFF_INVITED, { to: 'sara.ahmed@example.com' }, STAFF_VALUES);
      for (const call of [...warn.mock.calls, ...error.mock.calls]) expect(String(call[0])).not.toContain('sara.ahmed@example.com');
    });
  });

  describe('mandatory and optional events', () => {
    it('an optional event that is switched off sends nothing and records the reason', async () => {
      const { service, mail, taskRunLog } = build({ binding: { isEnabled: false, templateKey: 'INVITATION_EXPIRED' } });
      const result = await service.sendForEvent(EMAIL_EVENT.INVITATION_EXPIRED, { to: 'sara@example.com', locale: 'en' }, { firstName: 'Sara', email: 'sara@example.com', invitedBy: 'Admin', lastName: 'Ahmed' });
      expect(result).toMatchObject({ sent: false, skipped: EMAIL_SKIP_REASON.DISABLED, eventCode: 'INVITATION_EXPIRED' });
      expect(mail.send).not.toHaveBeenCalled();
      const [, , options] = taskRunLog.record.mock.calls[0] as unknown as [string, () => Promise<unknown>, { summarize: () => string; outcome: () => string; eventCode: string }];
      expect(options.summarize()).toBe('Skipped: the event is switched off');
      expect(options.outcome()).toBe(EMAIL_DELIVERY_OUTCOME.SKIPPED);
      expect(options.eventCode).toBe('INVITATION_EXPIRED');
    });

    it('a mandatory event is sent whatever its assignment row says — the binding service answers "on" for it', async () => {
      // EmailEventBindingService.effectiveOf forces isEnabled for a mandatory event (see its spec); the dispatch trusts and obeys that answer.
      const { service, mail } = build({ binding: { isEnabled: true } });
      expect((await service.sendForEvent(EMAIL_EVENT.STAFF_INVITED, { to: 'sara@example.com' }, STAFF_VALUES)).sent).toBe(true);
      expect(mail.send).toHaveBeenCalledTimes(1);
    });
  });

  describe('notification policy (staff notices only)', () => {
    const SLA = { workflowTypeLabel: 'Tariff', businessObjectId: 12, levelNumber: 2, slaDueTime: '1 Dec 2026, 10:00' };
    const slaTemplates = [stored('WORKFLOW_SLA_BREACH', 'en', { subject: 'Overdue {{workflowTypeLabel}}', bodyHtml: '<p>{{businessObjectId}} {{levelNumber}} {{slaDueTime}}</p>' })];

    it('asks the policy about the staff recipient and skips when it says no', async () => {
      const { service, policy, mail, taskRunLog } = build({ templates: slaTemplates, policyAllows: false });
      const result = await service.sendForEvent(EMAIL_EVENT.WORKFLOW_SLA_BREACHED, { to: 'approver@example.com', userId: 5 }, SLA);
      expect(policy.allowedRecipients).toHaveBeenCalledWith('approvals', 'email', [5]);
      expect(result).toMatchObject({ sent: false, skipped: EMAIL_SKIP_REASON.POLICY });
      expect(mail.send).not.toHaveBeenCalled();
      expect(taskRunLog.record).toHaveBeenCalledTimes(1);
    });

    it('sends when the policy allows', async () => {
      const { service, mail } = build({ templates: slaTemplates });
      expect((await service.sendForEvent(EMAIL_EVENT.WORKFLOW_SLA_BREACHED, { to: 'approver@example.com', userId: 5 }, SLA)).sent).toBe(true);
      expect(mail.send).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'workflow SLA breach', eventCode: 'WORKFLOW_SLA_BREACHED', templateKey: 'WORKFLOW_SLA_BREACH' }));
    });

    it('does not ask again when the caller has already filtered the batch (policyChecked)', async () => {
      const { service, policy } = build({ templates: slaTemplates, policyAllows: false });
      const result = await service.sendForEvent(EMAIL_EVENT.WORKFLOW_SLA_BREACHED, { to: 'approver@example.com', userId: 5 }, SLA, { policyChecked: true });
      expect(policy.allowedRecipients).not.toHaveBeenCalled();
      expect(result.sent).toBe(true);
    });

    it('customer and transactional events never ask the policy — a staff preference can never block them', async () => {
      const { service, policy, mail } = build({ policyAllows: false });
      expect((await service.sendForEvent(EMAIL_EVENT.STAFF_INVITED, { to: 'sara@example.com', userId: 9 }, STAFF_VALUES)).sent).toBe(true);
      expect(policy.allowedRecipients).not.toHaveBeenCalled();
      expect(mail.send).toHaveBeenCalledTimes(1);
    });
  });
});
