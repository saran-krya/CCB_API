import * as nodemailer from 'nodemailer';
import { MailService } from './mail.service';
import { EffectiveSmtpConfig } from './smtp-config.service';

// Nodemailer is fully mocked for every test in this file — `createTransport`/`verify`/`sendMail` never touch a
// real socket, so these tests can never send a real e-mail or contact a real mail server.
jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));

const ENV_EFFECTIVE: EffectiveSmtpConfig = {
  host: 'env-host.example.com',
  port: 587,
  user: 'env-user@example.com',
  password: 'env-password',
  from: 'env-from@example.com',
};

describe('MailService — override-aware config source (Phase 5 SMTP Platform Settings)', () => {
  let smtpConfig: { getEffectiveConfig: jest.Mock };
  let config: { get: jest.Mock };
  let taskRunLog: { record: jest.Mock };
  let transporter: { verify: jest.Mock; sendMail: jest.Mock };
  let service: MailService;
  const createTransport = nodemailer.createTransport as jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks(); // createTransport is one shared jest.fn() across the whole file (module mock) — call counts must not leak between tests
    transporter = {
      verify: jest.fn().mockResolvedValue(true),
      sendMail: jest.fn().mockResolvedValue({ messageId: 'abc123', accepted: ['to@example.com'], rejected: [] }),
    };
    createTransport.mockReturnValue(transporter);
    smtpConfig = { getEffectiveConfig: jest.fn().mockResolvedValue(ENV_EFFECTIVE) };
    config = { get: jest.fn() };
    // Bypasses the real DB-backed recording entirely — just runs the wrapped send and returns its result,
    // which is all MailService's own send() behaviour depends on.
    taskRunLog = { record: jest.fn((_name: string, fn: () => Promise<unknown>) => fn()) };
    service = new MailService(config as never, taskRunLog as never, smtpConfig as never);
  });

  describe('fallback-to-env behaviour (no DB override set)', () => {
    it('sends using pure environment config when SmtpConfigService reports no override — identical to pre-feature behaviour', async () => {
      const result = await service.send({ to: 'to@example.com', subject: 's', html: '<p>h</p>', text: 't' });

      expect(result).toEqual({ sent: true });
      expect(smtpConfig.getEffectiveConfig).toHaveBeenCalledTimes(1);
      expect(createTransport).toHaveBeenCalledWith({
        host: 'env-host.example.com',
        port: 587,
        secure: false,
        auth: { user: 'env-user@example.com', pass: 'env-password' },
      });
      expect(transporter.sendMail).toHaveBeenCalledWith(
        expect.objectContaining({ from: 'env-from@example.com', to: 'to@example.com', subject: 's' }),
      );
    });

    it('never calls a real network API — nodemailer.createTransport is the mocked stub throughout', async () => {
      await service.send({ to: 'to@example.com', subject: 's', html: '<p>h</p>', text: 't' });
      expect(createTransport).toHaveBeenCalled();
      // The mock transporter never performs I/O; proven simply by these being jest.fn()s with canned resolves.
      expect(transporter.verify).toHaveBeenCalledTimes(1);
      expect(transporter.sendMail).toHaveBeenCalledTimes(1);
    });
  });

  describe('partial-override behaviour', () => {
    it('uses whatever EffectiveSmtpConfig SmtpConfigService resolves (DB override merged with env) without re-deriving it itself', async () => {
      smtpConfig.getEffectiveConfig.mockResolvedValue({
        host: 'db-override-host.example.com',
        port: 465,
        user: 'env-user@example.com', // not overridden — env fallback merged in by SmtpConfigService
        password: 'env-password',
        from: 'db-override-from@example.com',
      } satisfies EffectiveSmtpConfig);

      await service.send({ to: 'to@example.com', subject: 's', html: '<p>h</p>', text: 't' });

      expect(createTransport).toHaveBeenCalledWith(
        expect.objectContaining({ host: 'db-override-host.example.com', port: 465, secure: true }),
      );
      expect(transporter.sendMail).toHaveBeenCalledWith(expect.objectContaining({ from: 'db-override-from@example.com' }));
    });
  });

  describe('transporter caching and invalidation', () => {
    it('builds the transporter once and reuses it for a second send with the same effective config', async () => {
      await service.send({ to: 'a@example.com', subject: 's', html: '<p>h</p>', text: 't' });
      await service.send({ to: 'b@example.com', subject: 's', html: '<p>h</p>', text: 't' });
      expect(createTransport).toHaveBeenCalledTimes(1);
      expect(transporter.verify).toHaveBeenCalledTimes(1); // verifyOnce — shared, not re-checked per send
    });

    it('rebuilds the transporter after invalidateTransporter() so a saved config change takes effect without a restart', async () => {
      await service.send({ to: 'a@example.com', subject: 's', html: '<p>h</p>', text: 't' });
      expect(createTransport).toHaveBeenCalledTimes(1);

      smtpConfig.getEffectiveConfig.mockResolvedValue({ ...ENV_EFFECTIVE, host: 'new-host.example.com' });
      service.invalidateTransporter();
      const secondTransporter = { verify: jest.fn().mockResolvedValue(true), sendMail: jest.fn().mockResolvedValue({ messageId: 'x', accepted: ['b@example.com'], rejected: [] }) };
      createTransport.mockReturnValue(secondTransporter);

      await service.send({ to: 'b@example.com', subject: 's', html: '<p>h</p>', text: 't' });
      expect(createTransport).toHaveBeenCalledTimes(2);
      expect(createTransport).toHaveBeenLastCalledWith(expect.objectContaining({ host: 'new-host.example.com' }));
    });
  });

  describe('error reporting (never swallowed)', () => {
    it('reports a missing/incomplete effective config as a clear failure instead of throwing', async () => {
      smtpConfig.getEffectiveConfig.mockResolvedValue({ host: null, port: null, user: null, password: null, from: '' } as EffectiveSmtpConfig);
      const result = await service.send({ to: 'to@example.com', subject: 's', html: '<p>h</p>', text: 't' });
      expect(result.sent).toBe(false);
      expect(result.error).toMatch(/SMTP is not configured/);
      expect(createTransport).not.toHaveBeenCalled();
    });

    it('reports a failure from SmtpConfigService.getEffectiveConfig itself (e.g. undecryptable stored password) instead of throwing out of send()', async () => {
      smtpConfig.getEffectiveConfig.mockRejectedValue(new Error('The stored SMTP password could not be decrypted (check ENCRYPTION_KEY).'));
      const result = await service.send({ to: 'to@example.com', subject: 's', html: '<p>h</p>', text: 't' });
      expect(result).toEqual({ sent: false, error: 'The stored SMTP password could not be decrypted (check ENCRYPTION_KEY).' });
    });

    it('reports the mail server\'s own rejection reason when verify() fails', async () => {
      transporter.verify.mockRejectedValue({ message: 'Invalid login', code: 'EAUTH', responseCode: 535 });
      const result = await service.send({ to: 'to@example.com', subject: 's', html: '<p>h</p>', text: 't' });
      expect(result.sent).toBe(false);
      expect(result.error).toContain('EAUTH');
    });
  });

  describe('isConfigured() — unchanged, env-only (its only caller, account-invitation.service.ts, is out of this feature\'s scope)', () => {
    it('still reads only ConfigService, never SmtpConfigService — proving zero behaviour change for its existing caller', () => {
      config.get.mockImplementation((key: string) =>
        ({ SMTP_HOST: 'h', SMTP_PORT: 'p', SMTP_USER: 'u', SMTP_PASSWORD: 'pw' }[key]),
      );
      expect(service.isConfigured()).toBe(true);
      expect(smtpConfig.getEffectiveConfig).not.toHaveBeenCalled();
    });

    it('returns false when an environment variable is missing, regardless of any DB override SmtpConfigService might report', () => {
      config.get.mockReturnValue(undefined);
      expect(service.isConfigured()).toBe(false);
    });
  });
});
