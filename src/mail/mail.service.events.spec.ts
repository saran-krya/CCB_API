import * as nodemailer from 'nodemailer';
import { MailService } from './mail.service';

jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));

/**
 * Every e-mail attempt is recorded in the task run log with the event it was for, the template it was rendered from and how it ended, so the
 * Event Assignments screen can count sent / failed per event. MailService.send() itself keeps its contract: it never throws and answers
 * `{ sent, error? }`.
 */
describe('MailService — event, template and outcome in the task run log', () => {
  const createTransport = nodemailer.createTransport as jest.Mock;
  let transporter: { verify: jest.Mock; sendMail: jest.Mock };
  let taskRunLog: { record: jest.Mock };
  let service: MailService;

  beforeEach(() => {
    jest.clearAllMocks();
    transporter = { verify: jest.fn().mockResolvedValue(true), sendMail: jest.fn().mockResolvedValue({ messageId: 'm1', accepted: ['to@example.com'], rejected: [] }) };
    createTransport.mockReturnValue(transporter);
    taskRunLog = { record: jest.fn((_name: string, fn: () => Promise<unknown>) => fn()) };
    const smtpConfig = { getEffectiveConfig: jest.fn().mockResolvedValue({ host: 'h', port: 587, user: 'u@example.com', password: 'p', from: 'f@example.com' }) };
    service = new MailService({ get: jest.fn() } as never, taskRunLog as never, smtpConfig as never);
  });

  const optionsOf = () => taskRunLog.record.mock.calls[0][2] as {
    kind: string;
    recipientDomain: string;
    eventCode?: string;
    templateKey?: string;
    outcome: (result: { sent: boolean }) => string;
    isFailure: (result: { sent: boolean }) => boolean;
  };

  it('records the event code and the template key of an event e-mail, under the same task name as before', async () => {
    await service.send({ to: 'to@example.com', subject: 's', html: 'h', text: 't', purpose: 'account invitation', eventCode: 'STAFF_INVITED', templateKey: 'STAFF_INVITATION' });
    expect(taskRunLog.record).toHaveBeenCalledWith('email:account invitation', expect.any(Function), expect.objectContaining({ kind: 'email', recipientDomain: 'example.com', eventCode: 'STAFF_INVITED', templateKey: 'STAFF_INVITATION' }));
  });

  it('leaves the event and the template empty for mail that is not an event (the SMTP test)', async () => {
    await service.send({ to: 'to@example.com', subject: 's', html: 'h', text: 't', purpose: 'SMTP configuration test' });
    expect(optionsOf().eventCode).toBeUndefined();
    expect(optionsOf().templateKey).toBeUndefined();
  });

  it('records the outcome: sent when the mail server accepted the message, failed otherwise', async () => {
    await service.send({ to: 'to@example.com', subject: 's', html: 'h', text: 't' });
    expect(optionsOf().outcome({ sent: true })).toBe('sent');
    expect(optionsOf().outcome({ sent: false })).toBe('failed');
    expect(optionsOf().isFailure({ sent: false })).toBe(true);
    expect(optionsOf().isFailure({ sent: true })).toBe(false);
  });

  it('still never throws: a refused message is reported as not sent', async () => {
    transporter.sendMail.mockResolvedValue({ messageId: 'm2', accepted: [], rejected: ['to@example.com'] });
    const result = await service.send({ to: 'to@example.com', subject: 's', html: 'h', text: 't', eventCode: 'STAFF_INVITED' });
    expect(result.sent).toBe(false);
    expect(result.error).toContain('did not accept');
  });
});
