import { SmtpConfigService } from './smtp-config.service';
import { SMTP_CONFIG_SINGLETON_ID } from './entities/smtp-config.entity';
import { SMTP_SETTINGS_AUDIT_ACTION, SMTP_SETTINGS_AUDIT_MODULE } from './smtp-settings.constants';

const ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');

const ENV = {
  SMTP_HOST: 'env-host.example.com',
  SMTP_PORT: '587',
  SMTP_USER: 'env-user@example.com',
  SMTP_PASSWORD: 'env-password',
  SMTP_FROM: 'env-from@example.com',
};

describe('SmtpConfigService', () => {
  let qb: { where: jest.Mock; addSelect: jest.Mock; getOne: jest.Mock };
  let repo: { createQueryBuilder: jest.Mock; create: jest.Mock; save: jest.Mock };
  let config: { get: jest.Mock };
  let audit: { record: jest.Mock };
  let service: SmtpConfigService;
  let overrideRow: Record<string, unknown> | null;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = ENCRYPTION_KEY;
  });
  afterAll(() => {
    delete process.env.ENCRYPTION_KEY;
  });

  beforeEach(() => {
    overrideRow = null;
    qb = {
      where: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      getOne: jest.fn(() => Promise.resolve(overrideRow)),
    };
    repo = {
      createQueryBuilder: jest.fn(() => qb),
      create: jest.fn((v) => ({ ...v })),
      save: jest.fn((v) => Promise.resolve({ ...v })),
    };
    config = { get: jest.fn((key: string) => (ENV as Record<string, string>)[key]) };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    service = new SmtpConfigService(repo as never, config as never, audit as never);
  });

  describe('getEffectiveConfig — fallback behaviour', () => {
    it('returns pure environment values when no override row exists at all (zero behaviour change by default)', async () => {
      overrideRow = null;
      const effective = await service.getEffectiveConfig();
      expect(effective).toEqual({
        host: 'env-host.example.com',
        port: 587,
        user: 'env-user@example.com',
        password: 'env-password',
        from: 'env-from@example.com',
      });
    });

    it('falls back to the environment variable field-by-field when the row only overrides SOME fields', async () => {
      overrideRow = { id: SMTP_CONFIG_SINGLETON_ID, host: 'db-host.example.com', port: null, user: null, passwordEncrypted: null, from: null };
      const effective = await service.getEffectiveConfig();
      expect(effective.host).toBe('db-host.example.com'); // overridden
      expect(effective.port).toBe(587); // env fallback
      expect(effective.user).toBe('env-user@example.com'); // env fallback
      expect(effective.password).toBe('env-password'); // env fallback
      expect(effective.from).toBe('env-from@example.com'); // env fallback
    });

    it('decrypts a stored password override and prefers it over the environment password', async () => {
      const { encryptSecret } = jest.requireActual('../common/utils/encryption.util');
      overrideRow = {
        id: SMTP_CONFIG_SINGLETON_ID,
        host: null,
        port: null,
        user: null,
        from: null,
        passwordEncrypted: encryptSecret('db-stored-password'),
      };
      const effective = await service.getEffectiveConfig();
      expect(effective.password).toBe('db-stored-password');
    });

    it('throws a clear error (never a silent fallback) when the stored password cannot be decrypted', async () => {
      overrideRow = { id: SMTP_CONFIG_SINGLETON_ID, host: null, port: null, user: null, from: null, passwordEncrypted: 'not-a-valid-encrypted-blob' };
      await expect(service.getEffectiveConfig()).rejects.toThrow(/could not be decrypted/);
    });
  });

  describe('getMaskedConfig — password masking', () => {
    it('never exposes the password value; reports passwordSet from the environment when there is no override', async () => {
      overrideRow = null;
      const masked = await service.getMaskedConfig();
      expect(masked).not.toHaveProperty('password');
      expect(masked.passwordSet).toBe(true); // SMTP_PASSWORD is set in env
      expect(masked.overrides).toEqual({ host: false, port: false, user: false, password: false, from: false });
    });

    it('reports overrides.password / passwordSet true when a DB override password is stored, still without the value', async () => {
      overrideRow = { id: SMTP_CONFIG_SINGLETON_ID, host: 'db-host', port: 25, user: 'db-user', from: 'db-from@example.com', passwordEncrypted: 'iv.tag.cipher' };
      const masked = await service.getMaskedConfig();
      expect(masked).toEqual({
        host: 'db-host',
        port: 25,
        user: 'db-user',
        from: 'db-from@example.com',
        passwordSet: true,
        overrides: { host: true, port: true, user: true, password: true, from: true },
      });
      expect(JSON.stringify(masked)).not.toContain('iv.tag.cipher');
    });
  });

  describe('updateConfig', () => {
    it('creates the override row when none existed, encrypts a provided password, and never puts the password value in the audit payload', async () => {
      overrideRow = null;
      const result = await service.updateConfig({ host: 'new-host.example.com', password: 'new-secret-password' } as never, 7);

      expect(result.passwordSet).toBe(true);
      expect(result).not.toHaveProperty('password');

      expect(repo.save).toHaveBeenCalledTimes(1);
      const saved = repo.save.mock.calls[0][0];
      expect(saved.passwordEncrypted).not.toBe('new-secret-password');
      expect(saved.passwordEncrypted).not.toContain('new-secret-password');
      expect(saved.host).toBe('new-host.example.com');
      expect(saved.updatedBy).toBe(7);

      expect(audit.record).toHaveBeenCalledTimes(1);
      const auditCall = audit.record.mock.calls[0][0];
      expect(auditCall.moduleName).toBe(SMTP_SETTINGS_AUDIT_MODULE);
      expect(auditCall.action).toBe(SMTP_SETTINGS_AUDIT_ACTION.UPDATE_CONFIG);
      expect(auditCall.performedBy).toBe(7);
      // The password must never appear anywhere in the audit payload — only that it changed.
      expect(JSON.stringify(auditCall)).not.toContain('new-secret-password');
      expect(auditCall.newValue.passwordChanged).toBe(true);
      expect(auditCall.newValue.passwordSet).toBe(true);
    });

    it('leaves the stored password untouched when the request omits `password` (undefined = unchanged)', async () => {
      overrideRow = { id: SMTP_CONFIG_SINGLETON_ID, host: 'db-host', port: null, user: null, from: null, passwordEncrypted: 'existing.encrypted.value' };
      await service.updateConfig({ host: 'updated-host.example.com' } as never, 7);

      const saved = repo.save.mock.calls[0][0];
      expect(saved.passwordEncrypted).toBe('existing.encrypted.value'); // unchanged
      expect(saved.host).toBe('updated-host.example.com');

      const auditCall = audit.record.mock.calls[0][0];
      expect(auditCall.newValue.passwordChanged).toBe(false);
    });

    it('clears the password override (falls back to env again) when `password` is sent as null', async () => {
      overrideRow = { id: SMTP_CONFIG_SINGLETON_ID, host: null, port: null, user: null, from: null, passwordEncrypted: 'existing.encrypted.value' };
      const result = await service.updateConfig({ password: null } as never, 7);

      const saved = repo.save.mock.calls[0][0];
      expect(saved.passwordEncrypted).toBeNull();
      expect(result.overrides.password).toBe(false);
      expect(result.passwordSet).toBe(true); // still set — now from the environment

      const auditCall = audit.record.mock.calls[0][0];
      expect(auditCall.newValue.passwordChanged).toBe(true);
    });

    it('clears a text field override (host) back to its environment fallback when sent as null', async () => {
      overrideRow = { id: SMTP_CONFIG_SINGLETON_ID, host: 'db-host', port: null, user: null, from: null, passwordEncrypted: null };
      const result = await service.updateConfig({ host: null } as never, 7);
      expect(result.host).toBe('env-host.example.com');
      expect(result.overrides.host).toBe(false);
    });

    it('treats a blank/whitespace-only string the same as null (clears the override, never stores "")', async () => {
      overrideRow = null;
      const result = await service.updateConfig({ host: '   ' } as never, 7);
      const saved = repo.save.mock.calls[0][0];
      expect(saved.host).toBeNull();
      expect(result.overrides.host).toBe(false);
    });

    it('refuses to store a new password override when ENCRYPTION_KEY is not configured, without writing anything', async () => {
      const original = process.env.ENCRYPTION_KEY;
      delete process.env.ENCRYPTION_KEY;
      try {
        overrideRow = null;
        await expect(service.updateConfig({ password: 'a-password' } as never, 7)).rejects.toThrow(/ENCRYPTION_KEY/);
        expect(repo.save).not.toHaveBeenCalled();
        expect(audit.record).not.toHaveBeenCalled();
      } finally {
        process.env.ENCRYPTION_KEY = original;
      }
    });
  });

  describe('recordTestEmailAudit', () => {
    it('masks the recipient and records success without ever including a credential', async () => {
      await service.recordTestEmailAudit('admin@example.com', { sent: true }, 9);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          moduleName: SMTP_SETTINGS_AUDIT_MODULE,
          action: SMTP_SETTINGS_AUDIT_ACTION.TEST_EMAIL_SENT,
          performedBy: 9,
          newValue: expect.objectContaining({ to: expect.stringContaining('@example.com') }),
        }),
      );
      const call = audit.record.mock.calls[0][0];
      expect(call.newValue.to).not.toBe('admin@example.com');
    });

    it('records a clear failure reason, never swallowed, on a failed attempt', async () => {
      await service.recordTestEmailAudit('admin@example.com', { sent: false, error: 'EAUTH' }, 9);
      const call = audit.record.mock.calls[0][0];
      expect(call.action).toBe(SMTP_SETTINGS_AUDIT_ACTION.TEST_EMAIL_FAILED);
      expect(call.newValue.error).toBe('EAUTH');
    });
  });
});
