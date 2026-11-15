import { BadRequestException } from '@nestjs/common';
import { SecurityPolicyService } from './security-policy.service';
import { SECURITY_POLICY_SETTINGS_ROW_ID } from './entities/security-policy-settings.entity';
import { getSecurityPolicyOverrides, NO_SECURITY_POLICY_OVERRIDES, setSecurityPolicyOverrides } from './security-policy.cache';
import { PASSWORD_MIN_LENGTH, REQUIRED_CHARACTER_CLASSES } from '../../common/validators/strong-password.validator';

describe('SecurityPolicyService', () => {
  let repo: { findOne: jest.Mock; findOneOrFail: jest.Mock; create: jest.Mock; save: jest.Mock };
  let audit: { record: jest.Mock };
  let config: { get: jest.Mock };
  let service: SecurityPolicyService;
  let actor: { sub: number; email: string; roleId: number; roleName: string };

  beforeEach(() => {
    setSecurityPolicyOverrides(NO_SECURITY_POLICY_OVERRIDES);
    repo = {
      findOne: jest.fn().mockResolvedValue(null),
      findOneOrFail: jest.fn(),
      create: jest.fn((v) => ({ ...v })),
      save: jest.fn(async (row) => ({ ...row, updatedAt: new Date('2026-11-14T00:00:00Z') })),
    };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    config = { get: jest.fn((_key: string, fallback?: string) => fallback) };
    actor = { sub: 42, email: 'admin@ccb.test', roleId: 1, roleName: 'SUPER_ADMIN' };
    service = new SecurityPolicyService(repo as never, audit as never, config as never);
  });

  afterEach(() => {
    setSecurityPolicyOverrides(NO_SECURITY_POLICY_OVERRIDES);
    jest.restoreAllMocks();
  });

  describe('fallback-to-default behaviour (no row has ever been written)', () => {
    it('reports every field as "effective === default" and override null when the table has no row', async () => {
      const policy = await service.getPolicy();
      expect(policy.passwordMinLength).toEqual({ effective: PASSWORD_MIN_LENGTH, default: PASSWORD_MIN_LENGTH, override: null });
      expect(policy.passwordRequiredCharacterClasses).toEqual({
        effective: REQUIRED_CHARACTER_CLASSES,
        default: REQUIRED_CHARACTER_CLASSES,
        override: null,
      });
      expect(policy.lockoutMaxFailedPerAccount.override).toBeNull();
      expect(policy.lockoutMaxFailedPerAccount.effective).toBe(policy.lockoutMaxFailedPerAccount.default);
      expect(policy.signInRateLimitMaxAttempts.override).toBeNull();
      expect(policy.refreshTokenLifetimeSeconds.override).toBeNull();
      expect(policy.refreshTokenLifetimeSeconds.effective).toBe(policy.refreshTokenLifetimeSeconds.default);
      expect(policy.updatedAt).toBeNull();
      expect(policy.updatedBy).toBeNull();
    });

    it('exposes the bounds for every field so the UI can enforce/display them', async () => {
      const policy = await service.getPolicy();
      expect(policy.bounds.passwordMinLength).toEqual({ min: 8, max: 72 });
      expect(policy.bounds.lockoutMaxFailedPerAccount).toEqual({ min: 3, max: 20 });
    });
  });

  describe('bounds validation (hard safety rail)', () => {
    it.each([
      ['passwordMinLength', 7], // below floor 8
      ['passwordMinLength', 73], // above ceiling 72
      ['passwordRequiredCharacterClasses', 1], // below floor 2
      ['passwordRequiredCharacterClasses', 5], // above ceiling 4
      ['lockoutMaxFailedPerAccount', 1], // below floor 3 — cannot hair-trigger lock out
      ['lockoutMaxFailedPerAccount', 9999], // above ceiling 20 — cannot effectively disable the lock-out
      ['lockoutMaxFailedPerIp', 1],
      ['lockoutWindowMinutes', 0],
      ['lockoutWindowMinutes', 100000],
      ['signInRateLimitMaxAttempts', 0],
      ['signInRateLimitWindowSeconds', 1],
      ['refreshTokenLifetimeSeconds', 60], // below floor 3600 (1 hour)
      ['refreshTokenLifetimeSeconds', 100_000_000], // above ceiling 7,776,000 (90 days)
    ])('rejects %s = %d as out of range, and never persists it', async (field, value) => {
      await expect(service.updatePolicy({ [field]: value } as never, actor as never)).rejects.toBeInstanceOf(BadRequestException);
      expect(repo.save).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
      // The in-memory cache (what every enforcement point reads) must still be untouched by a rejected write.
      expect(getSecurityPolicyOverrides()).toEqual(NO_SECURITY_POLICY_OVERRIDES);
    });

    it('rejects a non-integer value', async () => {
      await expect(service.updatePolicy({ passwordMinLength: 12.5 } as never, actor as never)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('accepts a value exactly at the floor and exactly at the ceiling', async () => {
      repo.findOne.mockResolvedValue(null);
      await expect(service.updatePolicy({ passwordMinLength: 8 }, actor as never)).resolves.toBeDefined();
      await expect(service.updatePolicy({ passwordMinLength: 72 }, actor as never)).resolves.toBeDefined();
    });
  });

  describe('a successful update', () => {
    it('writes the row, updates the live cache instantly (no restart), and returns the new effective value', async () => {
      const result = await service.updatePolicy({ passwordMinLength: 16 }, actor as never);
      expect(repo.save).toHaveBeenCalledWith(expect.objectContaining({ id: SECURITY_POLICY_SETTINGS_ROW_ID, passwordMinLength: 16, updatedBy: 42 }));
      expect(getSecurityPolicyOverrides().passwordMinLength).toBe(16);
      expect(result.passwordMinLength).toEqual({ effective: 16, default: PASSWORD_MIN_LENGTH, override: 16 });
    });

    it('leaves fields not present in the request unchanged', async () => {
      repo.findOne.mockResolvedValue({
        id: SECURITY_POLICY_SETTINGS_ROW_ID,
        passwordMinLength: 16,
        passwordRequiredCharacterClasses: null,
        lockoutMaxFailedPerAccount: null,
        lockoutMaxFailedPerIp: null,
        lockoutWindowMinutes: null,
        signInRateLimitMaxAttempts: null,
        signInRateLimitWindowSeconds: null,
        refreshTokenLifetimeSeconds: null,
        updatedBy: 1,
        updatedAt: new Date('2026-11-01T00:00:00Z'),
      });
      await service.updatePolicy({ lockoutMaxFailedPerAccount: 5 }, actor as never);
      expect(repo.save).toHaveBeenCalledWith(expect.objectContaining({ passwordMinLength: 16, lockoutMaxFailedPerAccount: 5 }));
    });

    it('null clears a field back to "use the default" and is accepted even though null is outside [min, max]', async () => {
      repo.findOne.mockResolvedValue({
        id: SECURITY_POLICY_SETTINGS_ROW_ID,
        passwordMinLength: 20,
        passwordRequiredCharacterClasses: null,
        lockoutMaxFailedPerAccount: null,
        lockoutMaxFailedPerIp: null,
        lockoutWindowMinutes: null,
        signInRateLimitMaxAttempts: null,
        signInRateLimitWindowSeconds: null,
        refreshTokenLifetimeSeconds: null,
        updatedBy: 1,
        updatedAt: new Date('2026-11-01T00:00:00Z'),
      });
      const result = await service.updatePolicy({ passwordMinLength: null }, actor as never);
      expect(repo.save).toHaveBeenCalledWith(expect.objectContaining({ passwordMinLength: null }));
      expect(result.passwordMinLength).toEqual({ effective: PASSWORD_MIN_LENGTH, default: PASSWORD_MIN_LENGTH, override: null });
    });

    it('retries as an update when two first-ever writes race on the fixed row id (duplicate-key)', async () => {
      const dupError = { code: 'ER_DUP_ENTRY' };
      repo.save.mockRejectedValueOnce(dupError);
      repo.findOneOrFail.mockResolvedValue({
        id: SECURITY_POLICY_SETTINGS_ROW_ID,
        passwordMinLength: 10, // the winner's value
        passwordRequiredCharacterClasses: null,
        lockoutMaxFailedPerAccount: null,
        lockoutMaxFailedPerIp: null,
        lockoutWindowMinutes: null,
        signInRateLimitMaxAttempts: null,
        signInRateLimitWindowSeconds: null,
        refreshTokenLifetimeSeconds: null,
        updatedBy: 7,
        updatedAt: new Date('2026-11-01T00:00:00Z'),
      });
      repo.save.mockResolvedValueOnce({
        id: SECURITY_POLICY_SETTINGS_ROW_ID,
        passwordMinLength: 16,
        updatedBy: 42,
        updatedAt: new Date('2026-11-14T00:00:00Z'),
      });
      const result = await service.updatePolicy({ passwordMinLength: 16 }, actor as never);
      expect(repo.findOneOrFail).toHaveBeenCalled();
      expect(result.passwordMinLength.override).toBe(16);
    });

    it('is audited: moduleName/action/entityId/performedBy and the before/after values', async () => {
      await service.updatePolicy({ lockoutMaxFailedPerAccount: 6, lockoutMaxFailedPerIp: 15 }, actor as never);
      expect(audit.record).toHaveBeenCalledTimes(1);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          moduleName: 'security_policy',
          entityId: SECURITY_POLICY_SETTINGS_ROW_ID,
          action: 'SECURITY_POLICY_UPDATED',
          performedBy: 42,
          oldValue: expect.objectContaining({ lockoutMaxFailedPerAccount: null, lockoutMaxFailedPerIp: null }),
          newValue: expect.objectContaining({ lockoutMaxFailedPerAccount: 6, lockoutMaxFailedPerIp: 15 }),
        }),
      );
    });

    it('never writes or audits anything when every field is bounds-rejected before the first database call', async () => {
      await expect(service.updatePolicy({ passwordMinLength: 1000 }, actor as never)).rejects.toBeInstanceOf(BadRequestException);
      expect(repo.findOne).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });
  });
});
