import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { PasswordRecoveryService } from './password-recovery.service';
import { CustomerAccountStatus } from '../modules/customer/entities/customer.entity';
import { PRINCIPAL_TYPE } from '../common/constants/auth.constants';
import { encryptSecret } from '../common/utils/encryption.util';
import { hashSecureToken } from '../common/utils/secure-token.util';
import { EMAIL_EVENT } from '../modules/email-template/email-events';

// RFC 4226 Appendix D secret, base32 — code at t=0 is '755224' (already proven against the official vectors in
// totp.util.spec.ts; reused here only as a KNOWN secret/code pair to exercise the MFA re-auth branch).
const FIXED_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const VALID_CODE_AT_EPOCH = '755224';
const ENCRYPTION_KEY = Buffer.alloc(32, 5).toString('base64');

describe('PasswordRecoveryService — X2', () => {
  let users: Record<string, jest.Mock>;
  let customers: Record<string, jest.Mock>;
  let auth: { logoutAll: jest.Mock };
  let config: { get: jest.Mock };
  let dispatch: { sendForEvent: jest.Mock };
  let audit: { record: jest.Mock };
  let security: { record: jest.Mock };
  let tokens: { findOne: jest.Mock; create: jest.Mock; save: jest.Mock; delete: jest.Mock };
  let attempts: { assertAllowed: jest.Mock; recordFailure: jest.Mock; recordSuccess: jest.Mock };
  let passwordHistory: { isReused: jest.Mock; record: jest.Mock };
  let service: PasswordRecoveryService;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = ENCRYPTION_KEY;
    jest.useFakeTimers().setSystemTime(new Date(0));
  });
  afterAll(() => {
    delete process.env.ENCRYPTION_KEY;
    jest.useRealTimers();
  });

  beforeEach(() => {
    users = {
      findByEmailWithPasswordHash: jest.fn().mockResolvedValue(null),
      findByIdWithMfaSecret: jest.fn(),
      findByIdWithPasswordHash: jest.fn().mockResolvedValue({ passwordHash: 'old-hash-being-replaced' }),
      setPasswordHash: jest.fn().mockResolvedValue(undefined),
      markRecoveryCodeUsed: jest.fn().mockResolvedValue(undefined),
    };
    customers = {
      findByEmailForLogin: jest.fn().mockResolvedValue(null),
      setPasswordHash: jest.fn().mockResolvedValue(undefined),
    };
    auth = { logoutAll: jest.fn().mockResolvedValue(undefined) };
    config = { get: jest.fn().mockReturnValue('https://app.example.test') };
    dispatch = { sendForEvent: jest.fn().mockResolvedValue({ sent: true, eventCode: EMAIL_EVENT.PASSWORD_RECOVERY_REQUESTED }) };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    security = { record: jest.fn().mockResolvedValue(undefined) };
    tokens = {
      findOne: jest.fn(),
      create: jest.fn((v) => v),
      save: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue(undefined),
    };
    attempts = {
      assertAllowed: jest.fn().mockResolvedValue(undefined),
      recordFailure: jest.fn().mockResolvedValue(undefined),
      recordSuccess: jest.fn().mockResolvedValue(undefined),
    };
    passwordHistory = { isReused: jest.fn().mockResolvedValue(false), record: jest.fn().mockResolvedValue(undefined) };

    service = new PasswordRecoveryService(
      users as never,
      customers as never,
      auth as never,
      {} as never, // MfaService — not called directly by this service
      dispatch as never,
      config as never,
      audit as never,
      security as never,
      tokens as never,
      attempts as never,
      passwordHistory as never,
    );
  });

  const staffUser = (overrides: Record<string, unknown> = {}) => ({
    id: 7,
    email: 'admin@example.test',
    firstName: 'Admin',
    active: true,
    passwordHash: 'hashed',
    preferredLanguageCode: 'en',
    ...overrides,
  });

  describe('requestRecovery', () => {
    it('refuses (429, propagated) while this email/IP is in the recovery lock-out window — nothing else runs', async () => {
      attempts.assertAllowed.mockRejectedValue(new Error('429'));
      await expect(service.requestRecovery('admin@example.test', '1.2.3.4')).rejects.toThrow('429');
      expect(users.findByEmailWithPasswordHash).not.toHaveBeenCalled();
      expect(attempts.recordFailure).not.toHaveBeenCalled();
    });

    it('counts the request itself against the recovery scope unconditionally, whether or not the account exists', async () => {
      await service.requestRecovery('nobody@example.test', '1.2.3.4');
      expect(attempts.recordFailure).toHaveBeenCalledWith('nobody@example.test', '1.2.3.4', 'recovery');
    });

    it('a non-existent e-mail: no token is written, no e-mail is sent, and nothing throws', async () => {
      await expect(service.requestRecovery('nobody@example.test', '1.2.3.4')).resolves.toBeUndefined();
      expect(tokens.save).not.toHaveBeenCalled();
      expect(dispatch.sendForEvent).not.toHaveBeenCalled();
    });

    it('an INACTIVE staff account is treated as ineligible — no token, no e-mail', async () => {
      users.findByEmailWithPasswordHash.mockResolvedValue(staffUser({ active: false }));
      await service.requestRecovery('admin@example.test', '1.2.3.4');
      expect(tokens.save).not.toHaveBeenCalled();
    });

    it('a staff account with NO password set (sign-in disabled by an admin) is ineligible — recovery must never undo that', async () => {
      users.findByEmailWithPasswordHash.mockResolvedValue(staffUser({ passwordHash: null }));
      await service.requestRecovery('admin@example.test', '1.2.3.4');
      expect(tokens.save).not.toHaveBeenCalled();
    });

    it('an eligible staff account: replaces any prior token, stores a fresh one, records the security event, and sends the e-mail', async () => {
      users.findByEmailWithPasswordHash.mockResolvedValue(staffUser());

      await service.requestRecovery('admin@example.test', '1.2.3.4');
      await Promise.resolve(); // let the fire-and-forget deliver() microtask run

      expect(tokens.delete).toHaveBeenCalledWith({ principalType: PRINCIPAL_TYPE.STAFF, principalId: 7 });
      expect(tokens.save).toHaveBeenCalledWith(expect.objectContaining({ principalType: PRINCIPAL_TYPE.STAFF, principalId: 7 }));
      expect(security.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'PASSWORD_RECOVERY_REQUESTED', entityId: 7 }));
      // The event is named, never a template: the recipient, their language and the single-use link (with the real token) are handed over.
      expect(dispatch.sendForEvent).toHaveBeenCalledTimes(1);
      expect(dispatch.sendForEvent).toHaveBeenCalledWith(
        EMAIL_EVENT.PASSWORD_RECOVERY_REQUESTED,
        { to: 'admin@example.test', locale: 'en' },
        expect.objectContaining({ firstName: 'Admin', email: 'admin@example.test', recoveryLink: expect.stringMatching(/^https:\/\/app\.example\.test\/reset-password\?token=[0-9a-f]{64}$/) }),
      );
    });

    it('writes the e-mail in the account holder\'s language (Arabic preference -> ar)', async () => {
      users.findByEmailWithPasswordHash.mockResolvedValue(staffUser({ preferredLanguageCode: 'ar' }));
      await service.requestRecovery('admin@example.test', '1.2.3.4');
      await Promise.resolve();
      expect(dispatch.sendForEvent).toHaveBeenCalledWith(EMAIL_EVENT.PASSWORD_RECOVERY_REQUESTED, expect.objectContaining({ locale: 'ar' }), expect.anything());
    });

    it('a message that was not sent (event refused, SMTP down) never surfaces to the requester', async () => {
      users.findByEmailWithPasswordHash.mockResolvedValue(staffUser());
      dispatch.sendForEvent.mockResolvedValue({ sent: false, error: 'The mail server did not accept the message', eventCode: EMAIL_EVENT.PASSWORD_RECOVERY_REQUESTED });
      await expect(service.requestRecovery('admin@example.test', '1.2.3.4')).resolves.toBeUndefined();
      await Promise.resolve();
    });

    it('a CUSTOMER account, eligible, gets its own token with principalType customer', async () => {
      customers.findByEmailForLogin.mockResolvedValue({
        id: 42,
        email: 'tenant@example.test',
        firstName: 'Tenant',
        fullName: 'Tenant Co.',
        passwordHash: 'hashed',
        accountStatus: CustomerAccountStatus.ACTIVE,
        preferredLanguage: 'English',
      });

      await service.requestRecovery('tenant@example.test', '1.2.3.4');

      expect(tokens.save).toHaveBeenCalledWith(expect.objectContaining({ principalType: PRINCIPAL_TYPE.CUSTOMER, principalId: 42 }));
    });

    it('an OVERDUE customer account is ineligible', async () => {
      customers.findByEmailForLogin.mockResolvedValue({ id: 42, passwordHash: 'hashed', accountStatus: CustomerAccountStatus.OVERDUE });
      await service.requestRecovery('tenant@example.test', '1.2.3.4');
      expect(tokens.save).not.toHaveBeenCalled();
    });

    it('a mail-send failure is swallowed, not thrown — the caller already got its (identical) response', async () => {
      users.findByEmailWithPasswordHash.mockResolvedValue(staffUser());
      dispatch.sendForEvent.mockRejectedValue(new Error('smtp down'));

      await expect(service.requestRecovery('admin@example.test', '1.2.3.4')).resolves.toBeUndefined();
      await Promise.resolve();
    });
  });

  describe('resetPassword', () => {
    it('refuses an unknown token with a generic message', async () => {
      tokens.findOne.mockResolvedValue(null);
      await expect(service.resetPassword('bad-token', 'New-Passw0rd!')).rejects.toThrow(BadRequestException);
      expect(users.setPasswordHash).not.toHaveBeenCalled();
    });

    it('refuses an EXPIRED token and deletes the stale row', async () => {
      tokens.findOne.mockResolvedValue({ id: 1, principalType: PRINCIPAL_TYPE.STAFF, principalId: 7, expiresAt: new Date(Date.now() - 1000) });
      await expect(service.resetPassword('old-token', 'New-Passw0rd!')).rejects.toThrow(BadRequestException);
      expect(tokens.delete).toHaveBeenCalledWith({ id: 1 });
      expect(users.setPasswordHash).not.toHaveBeenCalled();
    });

    it('a staff account with NO MFA: sets the password, logs out every session, deletes the token, audits completion', async () => {
      tokens.findOne.mockResolvedValue({ id: 1, principalType: PRINCIPAL_TYPE.STAFF, principalId: 7, expiresAt: new Date(Date.now() + 60_000) });
      users.findByIdWithMfaSecret.mockResolvedValue({ mfaEnabled: false });

      await service.resetPassword('good-token', 'New-Passw0rd!');

      expect(users.setPasswordHash).toHaveBeenCalledWith(7, expect.any(String));
      expect(auth.logoutAll).toHaveBeenCalledWith(PRINCIPAL_TYPE.STAFF, 7);
      expect(tokens.delete).toHaveBeenCalledWith({ id: 1 });
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'PASSWORD_RECOVERY_COMPLETED', entityId: 7 }));
    });

    it('a staff account WITH MFA enabled, no code given: refuses (403), password untouched', async () => {
      tokens.findOne.mockResolvedValue({ id: 1, principalType: PRINCIPAL_TYPE.STAFF, principalId: 7, expiresAt: new Date(Date.now() + 60_000) });
      users.findByIdWithMfaSecret.mockResolvedValue({ mfaEnabled: true, mfaSecretEncrypted: encryptSecret(FIXED_SECRET), mfaRecoveryCodes: [] });

      await expect(service.resetPassword('good-token', 'New-Passw0rd!')).rejects.toThrow(ForbiddenException);
      expect(users.setPasswordHash).not.toHaveBeenCalled();
      expect(tokens.delete).not.toHaveBeenCalled(); // the recovery token itself is still good; only the MFA step failed
    });

    it('a staff account WITH MFA enabled, wrong code: refuses (403)', async () => {
      tokens.findOne.mockResolvedValue({ id: 1, principalType: PRINCIPAL_TYPE.STAFF, principalId: 7, expiresAt: new Date(Date.now() + 60_000) });
      users.findByIdWithMfaSecret.mockResolvedValue({ mfaEnabled: true, mfaSecretEncrypted: encryptSecret(FIXED_SECRET), mfaRecoveryCodes: [] });

      await expect(service.resetPassword('good-token', 'New-Passw0rd!', '000000')).rejects.toThrow(ForbiddenException);
      expect(users.setPasswordHash).not.toHaveBeenCalled();
    });

    it('a staff account WITH MFA enabled, correct TOTP code: succeeds', async () => {
      tokens.findOne.mockResolvedValue({ id: 1, principalType: PRINCIPAL_TYPE.STAFF, principalId: 7, expiresAt: new Date(Date.now() + 60_000) });
      users.findByIdWithMfaSecret.mockResolvedValue({ mfaEnabled: true, mfaSecretEncrypted: encryptSecret(FIXED_SECRET), mfaRecoveryCodes: [] });

      await service.resetPassword('good-token', 'New-Passw0rd!', VALID_CODE_AT_EPOCH);

      expect(users.setPasswordHash).toHaveBeenCalledWith(7, expect.any(String));
      expect(auth.logoutAll).toHaveBeenCalledWith(PRINCIPAL_TYPE.STAFF, 7);
    });

    it('a staff account WITH MFA enabled, correct RECOVERY code: succeeds and consumes the code', async () => {
      tokens.findOne.mockResolvedValue({ id: 1, principalType: PRINCIPAL_TYPE.STAFF, principalId: 7, expiresAt: new Date(Date.now() + 60_000) });
      const recoveryEntries = [{ hash: hashSecureToken('RECOVERYCODE'), usedAt: null }];
      users.findByIdWithMfaSecret.mockResolvedValue({ mfaEnabled: true, mfaSecretEncrypted: encryptSecret(FIXED_SECRET), mfaRecoveryCodes: recoveryEntries });

      await service.resetPassword('good-token', 'New-Passw0rd!', 'RECO-VERY-CODE');

      expect(users.markRecoveryCodeUsed).toHaveBeenCalledWith(7, recoveryEntries, recoveryEntries[0].hash);
      expect(users.setPasswordHash).toHaveBeenCalled();
    });

    it('a CUSTOMER token needs no MFA check at all — MFA is staff-only', async () => {
      tokens.findOne.mockResolvedValue({ id: 2, principalType: PRINCIPAL_TYPE.CUSTOMER, principalId: 42, expiresAt: new Date(Date.now() + 60_000) });

      await service.resetPassword('good-token', 'New-Passw0rd!');

      expect(customers.setPasswordHash).toHaveBeenCalledWith(42, expect.any(String));
      expect(auth.logoutAll).toHaveBeenCalledWith(PRINCIPAL_TYPE.CUSTOMER, 42);
      expect(users.findByIdWithMfaSecret).not.toHaveBeenCalled();
    });

    it('USR-1: a staff reset records the OLD hash it replaces in password history', async () => {
      tokens.findOne.mockResolvedValue({ id: 1, principalType: PRINCIPAL_TYPE.STAFF, principalId: 7, expiresAt: new Date(Date.now() + 60_000) });
      users.findByIdWithMfaSecret.mockResolvedValue({ mfaEnabled: false });

      await service.resetPassword('good-token', 'New-Passw0rd!');

      expect(passwordHistory.record).toHaveBeenCalledWith(7, 'old-hash-being-replaced');
    });

    it('USR-1: a CUSTOMER reset never touches password history — no equivalent table for Customer accounts', async () => {
      tokens.findOne.mockResolvedValue({ id: 2, principalType: PRINCIPAL_TYPE.CUSTOMER, principalId: 42, expiresAt: new Date(Date.now() + 60_000) });

      await service.resetPassword('good-token', 'New-Passw0rd!');

      expect(passwordHistory.record).not.toHaveBeenCalled();
    });

    describe('MFA re-auth step is itself attempt-capped (Finding B: reuses the "recovery" scope)', () => {
      it('refuses (429, propagated) while this reset\'s MFA re-auth is already locked out — the code is never checked', async () => {
        tokens.findOne.mockResolvedValue({ id: 1, principalType: PRINCIPAL_TYPE.STAFF, principalId: 7, expiresAt: new Date(Date.now() + 60_000) });
        users.findByIdWithMfaSecret.mockResolvedValue({ mfaEnabled: true, mfaSecretEncrypted: encryptSecret(FIXED_SECRET), mfaRecoveryCodes: [] });
        attempts.assertAllowed.mockRejectedValue(new Error('429'));

        await expect(service.resetPassword('good-token', 'New-Passw0rd!', VALID_CODE_AT_EPOCH, '1.2.3.4')).rejects.toThrow('429');

        expect(attempts.assertAllowed).toHaveBeenCalledWith('mfa-reauth:7', '1.2.3.4', 'recovery');
        expect(users.setPasswordHash).not.toHaveBeenCalled();
      });

      it('a wrong code counts a failure against the "recovery" scope (its own mfa-reauth subject, separate from requestRecovery\'s e-mail-keyed one)', async () => {
        tokens.findOne.mockResolvedValue({ id: 1, principalType: PRINCIPAL_TYPE.STAFF, principalId: 7, expiresAt: new Date(Date.now() + 60_000) });
        users.findByIdWithMfaSecret.mockResolvedValue({ mfaEnabled: true, mfaSecretEncrypted: encryptSecret(FIXED_SECRET), mfaRecoveryCodes: [] });

        await expect(service.resetPassword('good-token', 'New-Passw0rd!', '000000', '1.2.3.4')).rejects.toThrow(ForbiddenException);

        expect(attempts.recordFailure).toHaveBeenCalledWith('mfa-reauth:7', '1.2.3.4', 'recovery');
        expect(attempts.recordSuccess).not.toHaveBeenCalled();
      });

      it('no code at all also counts a failure', async () => {
        tokens.findOne.mockResolvedValue({ id: 1, principalType: PRINCIPAL_TYPE.STAFF, principalId: 7, expiresAt: new Date(Date.now() + 60_000) });
        users.findByIdWithMfaSecret.mockResolvedValue({ mfaEnabled: true, mfaSecretEncrypted: encryptSecret(FIXED_SECRET), mfaRecoveryCodes: [] });

        await expect(service.resetPassword('good-token', 'New-Passw0rd!', undefined, '1.2.3.4')).rejects.toThrow(ForbiddenException);

        expect(attempts.recordFailure).toHaveBeenCalledWith('mfa-reauth:7', '1.2.3.4', 'recovery');
      });

      it('a correct code clears the "recovery" scope\'s mfa-reauth counters', async () => {
        tokens.findOne.mockResolvedValue({ id: 1, principalType: PRINCIPAL_TYPE.STAFF, principalId: 7, expiresAt: new Date(Date.now() + 60_000) });
        users.findByIdWithMfaSecret.mockResolvedValue({ mfaEnabled: true, mfaSecretEncrypted: encryptSecret(FIXED_SECRET), mfaRecoveryCodes: [] });

        await service.resetPassword('good-token', 'New-Passw0rd!', VALID_CODE_AT_EPOCH, '1.2.3.4');

        expect(attempts.recordSuccess).toHaveBeenCalledWith('mfa-reauth:7', '1.2.3.4', 'recovery');
        expect(attempts.recordFailure).not.toHaveBeenCalled();
      });
    });
  });
});
