import { BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { MfaService } from './mfa.service';
import { ACTOR_KIND } from '../common/constants/auth.constants';
import { Actor, SUPER_ADMIN_MODIFY_MESSAGE, initialSuperAdminProtectedMessage } from '../common/security/actor';
import { MFA_CHALLENGE_MAX_ATTEMPTS } from './mfa.constants';

// Fixes the secret beginEnrollment generates (otherwise random) so tests can compute a valid code for it —
// everything else in totp.util (the math itself) stays real, already proven against RFC vectors in its own spec.
const FIXED_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // RFC 4226 Appendix D's secret, base32 — code at t=0 is '755224'
jest.mock('./mfa.constants', () => ({ ...jest.requireActual('./mfa.constants'), MFA_RECOVERY_CODE_COUNT: 2 }));
jest.mock('../common/utils/totp.util', () => ({
  ...jest.requireActual('../common/utils/totp.util'),
  generateTotpSecret: jest.fn(() => FIXED_SECRET),
}));

const VALID_CODE_AT_EPOCH = '755224';
const ENCRYPTION_KEY = Buffer.alloc(32, 3).toString('base64');

describe('MfaService — X1 (TOTP + recovery codes), staff accounts only', () => {
  let users: Record<string, jest.Mock>;
  let userRoles: Record<string, jest.Mock>;
  let audit: { record: jest.Mock };
  let security: { record: jest.Mock };
  let challenges: { findOne: jest.Mock; create: jest.Mock; save: jest.Mock; update: jest.Mock; delete: jest.Mock };
  let attempts: { assertAllowed: jest.Mock; recordFailure: jest.Mock; recordSuccess: jest.Mock };
  let service: MfaService;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = ENCRYPTION_KEY;
    jest.useFakeTimers().setSystemTime(new Date(0)); // t=0 -> VALID_CODE_AT_EPOCH is the correct TOTP throughout
  });
  afterAll(() => {
    delete process.env.ENCRYPTION_KEY;
    jest.useRealTimers();
  });

  beforeEach(() => {
    users = {
      isMfaEnabled: jest.fn().mockResolvedValue(false),
      setMfaPending: jest.fn().mockResolvedValue(undefined),
      findByIdWithMfaSecret: jest.fn(),
      confirmMfaEnrollment: jest.fn().mockResolvedValue(undefined),
      clearMfa: jest.fn().mockResolvedValue(undefined),
      replaceMfaRecoveryCodes: jest.fn().mockResolvedValue(undefined),
      markRecoveryCodeUsed: jest.fn().mockResolvedValue(undefined),
    };
    userRoles = {
      assertActorMayModifyUser: jest.fn().mockResolvedValue(undefined),
      assertNotInitialAdministrator: jest.fn().mockResolvedValue(undefined),
      assertActorMayTakeOverAccount: jest.fn().mockResolvedValue(undefined),
    };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    security = { record: jest.fn().mockResolvedValue(undefined) };
    challenges = {
      findOne: jest.fn(),
      create: jest.fn((v) => v),
      save: jest.fn().mockResolvedValue(undefined),
      update: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue(undefined),
    };
    attempts = {
      assertAllowed: jest.fn().mockResolvedValue(undefined),
      recordFailure: jest.fn().mockResolvedValue({ clientLocked: false, accountProtected: false, ipLocked: false }),
      recordSuccess: jest.fn().mockResolvedValue(undefined),
    };
    service = new MfaService(users as never, userRoles as never, audit as never, security as never, challenges as never, attempts as never);
  });

  describe('beginEnrollment', () => {
    it('refuses with no ENCRYPTION_KEY configured', async () => {
      delete process.env.ENCRYPTION_KEY;
      await expect(service.beginEnrollment(7, 'admin@example.test')).rejects.toThrow(/ENCRYPTION_KEY/);
      process.env.ENCRYPTION_KEY = ENCRYPTION_KEY;
    });

    it('refuses when MFA is already enabled — no silent re-enrollment over an active secret', async () => {
      users.isMfaEnabled.mockResolvedValue(true);
      await expect(service.beginEnrollment(7, 'admin@example.test')).rejects.toThrow(BadRequestException);
      expect(users.setMfaPending).not.toHaveBeenCalled();
    });

    it('returns the secret, an otpauth URL, and recovery codes — and stores only hashes, never mfaEnabled', async () => {
      const result = await service.beginEnrollment(7, 'admin@example.test');

      expect(result.secret).toBe(FIXED_SECRET);
      expect(result.otpauthUrl).toContain('otpauth://totp/');
      expect(result.recoveryCodes).toHaveLength(2); // mocked MFA_RECOVERY_CODE_COUNT
      expect(users.setMfaPending).toHaveBeenCalledWith(7, expect.any(String), expect.arrayContaining([expect.any(String)]));
      // The stored value is the AES-GCM encoding, never the plaintext secret or recovery codes.
      const [, storedSecret, storedHashes] = users.setMfaPending.mock.calls[0];
      expect(storedSecret).not.toContain(FIXED_SECRET);
      expect(storedHashes).not.toEqual(expect.arrayContaining(result.recoveryCodes));
    });
  });

  describe('confirmEnrollment', () => {
    it('refuses when nothing is pending', async () => {
      users.findByIdWithMfaSecret.mockResolvedValue({ mfaSecretEncrypted: null });
      await expect(service.confirmEnrollment(7, VALID_CODE_AT_EPOCH)).rejects.toThrow(/No MFA enrollment/);
    });

    it('refuses a wrong code and records MFA_VERIFY_FAILED — mfaEnabled stays false', async () => {
      const enrollment = await service.beginEnrollment(7, 'admin@example.test');
      users.findByIdWithMfaSecret.mockResolvedValue({ mfaSecretEncrypted: (users.setMfaPending.mock.calls[0] as unknown[])[1] });

      await expect(service.confirmEnrollment(7, '000000')).rejects.toThrow(BadRequestException);

      expect(users.confirmMfaEnrollment).not.toHaveBeenCalled();
      expect(security.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'MFA_VERIFY_FAILED' }));
      expect(enrollment.secret).toBe(FIXED_SECRET); // sanity: this is really the secret the wrong code was checked against
    });

    it('enables MFA on the correct code and audits MFA_ENROLLED', async () => {
      await service.beginEnrollment(7, 'admin@example.test');
      users.findByIdWithMfaSecret.mockResolvedValue({ mfaSecretEncrypted: (users.setMfaPending.mock.calls[0] as unknown[])[1] });

      await service.confirmEnrollment(7, VALID_CODE_AT_EPOCH);

      expect(users.confirmMfaEnrollment).toHaveBeenCalledWith(7);
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'MFA_ENROLLED', entityId: 7 }));
    });
  });

  describe('disable / regenerateRecoveryCodes — always require a CURRENT TOTP code (never a recovery code)', () => {
    const enrolled = (overrides: Record<string, unknown> = {}) => ({
      mfaEnabled: true,
      mfaSecretEncrypted: null as unknown, // filled in per test from a real beginEnrollment call
      mfaRecoveryCodes: [],
      ...overrides,
    });

    async function enrollAndFetch() {
      const result = await service.beginEnrollment(7, 'admin@example.test');
      const [, secretEncrypted, hashes] = users.setMfaPending.mock.calls[0] as [number, string, string[]];
      return { result, secretEncrypted, hashes };
    }

    it('disable refuses when MFA is not enabled', async () => {
      users.findByIdWithMfaSecret.mockResolvedValue(enrolled({ mfaEnabled: false }));
      await expect(service.disable(7, VALID_CODE_AT_EPOCH)).rejects.toThrow(/not enabled/i);
    });

    it('disable refuses a wrong code (403) and does not clear anything', async () => {
      const { secretEncrypted } = await enrollAndFetch();
      users.findByIdWithMfaSecret.mockResolvedValue(enrolled({ mfaSecretEncrypted: secretEncrypted }));

      await expect(service.disable(7, '000000')).rejects.toThrow(ForbiddenException);
      expect(users.clearMfa).not.toHaveBeenCalled();
    });

    it('disable clears MFA on the correct code and audits MFA_DISABLED', async () => {
      const { secretEncrypted } = await enrollAndFetch();
      users.findByIdWithMfaSecret.mockResolvedValue(enrolled({ mfaSecretEncrypted: secretEncrypted }));

      await service.disable(7, VALID_CODE_AT_EPOCH);

      expect(users.clearMfa).toHaveBeenCalledWith(7);
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'MFA_DISABLED' }));
    });

    it('a recovery code is REFUSED for disable/regenerate — only a TOTP code satisfies this re-auth', async () => {
      const { secretEncrypted, result } = await enrollAndFetch();
      users.findByIdWithMfaSecret.mockResolvedValue(enrolled({ mfaSecretEncrypted: secretEncrypted }));

      await expect(service.disable(7, result.recoveryCodes[0])).rejects.toThrow(ForbiddenException);
    });

    it('regenerateRecoveryCodes replaces the stored hashes and returns a fresh plaintext batch, on the correct code', async () => {
      const { secretEncrypted, result: first } = await enrollAndFetch();
      users.findByIdWithMfaSecret.mockResolvedValue(enrolled({ mfaSecretEncrypted: secretEncrypted }));

      const fresh = await service.regenerateRecoveryCodes(7, VALID_CODE_AT_EPOCH);

      expect(fresh).toHaveLength(2);
      expect(fresh).not.toEqual(first.recoveryCodes);
      expect(users.replaceMfaRecoveryCodes).toHaveBeenCalledWith(7, expect.any(Array));
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'MFA_RECOVERY_CODES_REGENERATED' }));
    });
  });

  describe('getStatus', () => {
    it('reports enabled, enrolledAt and how many recovery codes are STILL unused', async () => {
      const enrolledAt = new Date('2026-01-01');
      users.findByIdWithMfaSecret.mockResolvedValue({
        mfaEnabled: true,
        mfaEnrolledAt: enrolledAt,
        mfaRecoveryCodes: [{ hash: 'a', usedAt: null }, { hash: 'b', usedAt: '2026-02-01T00:00:00.000Z' }, { hash: 'c', usedAt: null }],
      });

      await expect(service.getStatus(7)).resolves.toEqual({ enabled: true, enrolledAt, recoveryCodesRemaining: 2 });
    });

    it('reports disabled, with no account at all', async () => {
      users.findByIdWithMfaSecret.mockResolvedValue(undefined);
      await expect(service.getStatus(7)).resolves.toEqual({ enabled: false, enrolledAt: null, recoveryCodesRemaining: 0 });
    });
  });

  describe('adminReset — same shape as AuthService.adminResetPassword (M10)', () => {
    const ADMIN: Actor = { kind: ACTOR_KIND.USER, id: 99, roleNames: ['ADMIN'] };

    it('refuses a delegated administrator touching a SUPER_ADMIN account', async () => {
      userRoles.assertActorMayModifyUser.mockRejectedValue(new ForbiddenException(SUPER_ADMIN_MODIFY_MESSAGE));
      await expect(service.adminReset(5, ADMIN)).rejects.toThrow(SUPER_ADMIN_MODIFY_MESSAGE);
      expect(users.clearMfa).not.toHaveBeenCalled();
    });

    it('refuses resetting the INITIAL administrator — even for another SUPER_ADMIN', async () => {
      userRoles.assertNotInitialAdministrator.mockRejectedValue(new ForbiddenException(initialSuperAdminProtectedMessage('reset the MFA of')));
      await expect(service.adminReset(5, ADMIN)).rejects.toThrow(initialSuperAdminProtectedMessage('reset the MFA of'));
      expect(userRoles.assertActorMayTakeOverAccount).not.toHaveBeenCalled();
      expect(users.clearMfa).not.toHaveBeenCalled();
    });

    it('clears MFA and audits MFA_RESET_BY_ADMINISTRATOR on success', async () => {
      await service.adminReset(5, ADMIN);
      expect(users.clearMfa).toHaveBeenCalledWith(5);
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'MFA_RESET_BY_ADMINISTRATOR', entityId: 5, performedBy: 99 }));
    });
  });

  describe('login challenge (beginLoginChallenge / completeLoginChallenge)', () => {
    it('begin deletes any prior in-flight challenge for the user, then stores a fresh one with remember-me carried through', async () => {
      const token = await service.beginLoginChallenge(7, true);

      expect(challenges.delete).toHaveBeenCalledWith({ userId: 7 });
      expect(challenges.save).toHaveBeenCalledWith(expect.objectContaining({ userId: 7, rememberMe: true }));
      expect(typeof token).toBe('string');
      expect(token.length).toBeGreaterThan(20);
    });

    it('complete refuses an unknown/expired token (MFA_CHALLENGE_INVALID) — and deletes an expired row it does find', async () => {
      challenges.findOne.mockResolvedValue({ id: 1, userId: 7, expiresAt: new Date(Date.now() - 1000), attempts: 0 });
      await expect(service.completeLoginChallenge('whatever', VALID_CODE_AT_EPOCH)).rejects.toThrow(UnauthorizedException);
      expect(challenges.delete).toHaveBeenCalledWith({ id: 1 });
    });

    it('complete succeeds on a correct TOTP code: deletes the challenge, returns userId + rememberMe, no recovery code consumed', async () => {
      const { secretEncrypted } = await (async () => {
        await service.beginEnrollment(7, 'admin@example.test');
        return { secretEncrypted: (users.setMfaPending.mock.calls[0] as unknown[])[1] as string };
      })();
      challenges.findOne.mockResolvedValue({ id: 1, userId: 7, expiresAt: new Date(Date.now() + 60_000), attempts: 0, rememberMe: true });
      users.findByIdWithMfaSecret.mockResolvedValue({ mfaEnabled: true, mfaSecretEncrypted: secretEncrypted, mfaRecoveryCodes: [] });

      await expect(service.completeLoginChallenge('raw-token', VALID_CODE_AT_EPOCH)).resolves.toEqual({ userId: 7, rememberMe: true });

      expect(challenges.delete).toHaveBeenCalledWith({ id: 1 });
      expect(security.record).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'MFA_RECOVERY_CODE_USED' }));
    });

    it('complete succeeds on a correct RECOVERY code: consumes it (marks usedAt) and audits MFA_RECOVERY_CODE_USED', async () => {
      const enrollment = await service.beginEnrollment(7, 'admin@example.test');
      const [, secretEncrypted, hashes] = users.setMfaPending.mock.calls[0] as [number, string, string[]];
      const recoveryEntries = hashes.map((hash) => ({ hash, usedAt: null }));
      challenges.findOne.mockResolvedValue({ id: 1, userId: 7, expiresAt: new Date(Date.now() + 60_000), attempts: 0, rememberMe: false });
      users.findByIdWithMfaSecret.mockResolvedValue({ mfaEnabled: true, mfaSecretEncrypted: secretEncrypted, mfaRecoveryCodes: recoveryEntries });

      const result = await service.completeLoginChallenge('raw-token', enrollment.recoveryCodes[0]);

      expect(result).toEqual({ userId: 7, rememberMe: false });
      expect(users.markRecoveryCodeUsed).toHaveBeenCalledWith(7, recoveryEntries, hashes[0]);
      expect(security.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'MFA_RECOVERY_CODE_USED' }));
    });

    it('a recovery code already marked used does NOT verify again (single-use)', async () => {
      const enrollment = await service.beginEnrollment(7, 'admin@example.test');
      const [, secretEncrypted, hashes] = users.setMfaPending.mock.calls[0] as [number, string, string[]];
      const spentEntries = hashes.map((hash) => ({ hash, usedAt: '2026-01-01T00:00:00.000Z' })); // already used
      challenges.findOne.mockResolvedValue({ id: 1, userId: 7, expiresAt: new Date(Date.now() + 60_000), attempts: 0, rememberMe: false });
      users.findByIdWithMfaSecret.mockResolvedValue({ mfaEnabled: true, mfaSecretEncrypted: secretEncrypted, mfaRecoveryCodes: spentEntries });

      await expect(service.completeLoginChallenge('raw-token', enrollment.recoveryCodes[0])).rejects.toThrow(UnauthorizedException);
    });

    it('complete refuses a wrong code, increments attempts, and still allows a retry below the cap', async () => {
      challenges.findOne.mockResolvedValue({ id: 1, userId: 7, expiresAt: new Date(Date.now() + 60_000), attempts: 1, rememberMe: false });
      users.findByIdWithMfaSecret.mockResolvedValue({ mfaEnabled: true, mfaSecretEncrypted: (await (async () => { await service.beginEnrollment(7, 'x'); return (users.setMfaPending.mock.calls[0] as unknown[])[1]; })()), mfaRecoveryCodes: [] });

      await expect(service.completeLoginChallenge('raw-token', '000000')).rejects.toThrow('not valid');
      expect(challenges.update).toHaveBeenCalledWith({ id: 1 }, { attempts: 2 });
      expect(challenges.delete).not.toHaveBeenCalledWith({ id: 1 });
    });

    it('complete discards the challenge outright once the attempt cap is reached', async () => {
      challenges.findOne.mockResolvedValue({ id: 1, userId: 7, expiresAt: new Date(Date.now() + 60_000), attempts: MFA_CHALLENGE_MAX_ATTEMPTS - 1, rememberMe: false });
      await service.beginEnrollment(7, 'x');
      users.findByIdWithMfaSecret.mockResolvedValue({ mfaEnabled: true, mfaSecretEncrypted: (users.setMfaPending.mock.calls[0] as unknown[])[1], mfaRecoveryCodes: [] });

      await expect(service.completeLoginChallenge('raw-token', '000000')).rejects.toThrow('Too many');
      expect(challenges.delete).toHaveBeenCalledWith({ id: 1 });
      expect(challenges.update).not.toHaveBeenCalled();
    });

    it('complete refuses (and discards the challenge) if MFA was disabled between the password step and this one', async () => {
      challenges.findOne.mockResolvedValue({ id: 1, userId: 7, expiresAt: new Date(Date.now() + 60_000), attempts: 0, rememberMe: false });
      users.findByIdWithMfaSecret.mockResolvedValue({ mfaEnabled: false, mfaSecretEncrypted: null, mfaRecoveryCodes: null });

      await expect(service.completeLoginChallenge('raw-token', VALID_CODE_AT_EPOCH)).rejects.toThrow(UnauthorizedException);
      expect(challenges.delete).toHaveBeenCalledWith({ id: 1 });
    });
  });

  describe('login challenge — account-wide "mfa" lock-out (LoginAttemptsService), on top of the per-challenge cap above', () => {
    it('begin refuses (429, propagated) while this account/client is already mfa-locked — no fresh challenge is created', async () => {
      attempts.assertAllowed.mockRejectedValue(new Error('429'));

      await expect(service.beginLoginChallenge(7, true, '1.2.3.4')).rejects.toThrow('429');

      expect(attempts.assertAllowed).toHaveBeenCalledWith('7', '1.2.3.4', 'mfa');
      expect(challenges.delete).not.toHaveBeenCalled();
      expect(challenges.save).not.toHaveBeenCalled();
    });

    it('begin checks the "mfa" scope (account-wide, keyed by userId) before creating a fresh challenge', async () => {
      await service.beginLoginChallenge(7, false, '1.2.3.4');
      expect(attempts.assertAllowed).toHaveBeenCalledWith('7', '1.2.3.4', 'mfa');
      expect(challenges.save).toHaveBeenCalled();
    });

    it('complete refuses (429, propagated) while this account/client is already mfa-locked — the code is never even checked', async () => {
      challenges.findOne.mockResolvedValue({ id: 1, userId: 7, expiresAt: new Date(Date.now() + 60_000), attempts: 0, rememberMe: false });
      attempts.assertAllowed.mockRejectedValue(new Error('429'));

      await expect(service.completeLoginChallenge('raw-token', VALID_CODE_AT_EPOCH, '1.2.3.4')).rejects.toThrow('429');

      expect(attempts.assertAllowed).toHaveBeenCalledWith('7', '1.2.3.4', 'mfa');
      expect(users.findByIdWithMfaSecret).not.toHaveBeenCalled();
      expect(challenges.delete).not.toHaveBeenCalled();
    });

    it('complete records a failure against the "mfa" scope on a wrong code — account-wide, independent of the per-challenge attempts column', async () => {
      await service.beginEnrollment(7, 'admin@example.test');
      challenges.findOne.mockResolvedValue({ id: 1, userId: 7, expiresAt: new Date(Date.now() + 60_000), attempts: 0, rememberMe: false });
      users.findByIdWithMfaSecret.mockResolvedValue({ mfaEnabled: true, mfaSecretEncrypted: (users.setMfaPending.mock.calls[0] as unknown[])[1], mfaRecoveryCodes: [] });

      await expect(service.completeLoginChallenge('raw-token', '000000', '1.2.3.4')).rejects.toThrow(UnauthorizedException);

      expect(attempts.recordFailure).toHaveBeenCalledWith('7', '1.2.3.4', 'mfa');
      expect(attempts.recordSuccess).not.toHaveBeenCalled();
    });

    it('complete clears the "mfa" scope counters on a correct code — same convention as a correct password clearing "login"', async () => {
      await service.beginEnrollment(7, 'admin@example.test');
      challenges.findOne.mockResolvedValue({ id: 1, userId: 7, expiresAt: new Date(Date.now() + 60_000), attempts: 0, rememberMe: true });
      users.findByIdWithMfaSecret.mockResolvedValue({ mfaEnabled: true, mfaSecretEncrypted: (users.setMfaPending.mock.calls[0] as unknown[])[1], mfaRecoveryCodes: [] });

      await service.completeLoginChallenge('raw-token', VALID_CODE_AT_EPOCH, '1.2.3.4');

      expect(attempts.recordSuccess).toHaveBeenCalledWith('7', '1.2.3.4', 'mfa');
      expect(attempts.recordFailure).not.toHaveBeenCalled();
    });
  });
});
