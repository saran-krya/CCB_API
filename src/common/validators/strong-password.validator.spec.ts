import {
  effectivePasswordLimits,
  isStrongPassword,
  PASSWORD_MAX_BYTES,
  PASSWORD_MIN_LENGTH,
  passwordPolicyMessage,
  passwordPolicyViolations,
  REQUIRED_CHARACTER_CLASSES,
} from './strong-password.validator';
import { NO_SECURITY_POLICY_OVERRIDES, setSecurityPolicyOverrides } from '../../modules/security-policy/security-policy.cache';

describe('strong-password.validator — Security Policy override', () => {
  afterEach(() => setSecurityPolicyOverrides(NO_SECURITY_POLICY_OVERRIDES));

  it('enforces exactly the hardcoded defaults when no override has ever been set (zero behaviour change)', () => {
    expect(effectivePasswordLimits()).toEqual({ minLength: PASSWORD_MIN_LENGTH, requiredCharacterClasses: REQUIRED_CHARACTER_CLASSES });
    // 11 chars, 3 classes: fails only the length rule at the default minimum (12).
    expect(passwordPolicyViolations('Abcdefg1!@a')).toEqual(expect.arrayContaining([`at least ${PASSWORD_MIN_LENGTH} characters`]));
  });

  it('a raised minLength override is enforced immediately', () => {
    setSecurityPolicyOverrides({ ...NO_SECURITY_POLICY_OVERRIDES, passwordMinLength: 16 });
    expect(effectivePasswordLimits().minLength).toBe(16);
    // 14 characters, 3 classes: meets the default minimum (12) but not the override (16).
    expect(isStrongPassword('Abcdefgh1!2345')).toBe(false); // 14 chars
    expect(passwordPolicyViolations('Abcdefgh1!2345')).toEqual(expect.arrayContaining(['at least 16 characters']));
    expect(isStrongPassword('Abcdefgh1!234567')).toBe(true); // 16 chars — meets the override
  });

  it('a lowered minLength override (within the safe floor already enforced by SecurityPolicyService) is also enforced immediately', () => {
    setSecurityPolicyOverrides({ ...NO_SECURITY_POLICY_OVERRIDES, passwordMinLength: 8 });
    expect(isStrongPassword('Abcd1!2x')).toBe(true); // 8 chars, 3 classes — would fail the default of 12
  });

  it('a raised requiredCharacterClasses override is enforced immediately', () => {
    setSecurityPolicyOverrides({ ...NO_SECURITY_POLICY_OVERRIDES, passwordRequiredCharacterClasses: 4 });
    // 12 chars but only 3 classes (no symbol) — passes the default (3) but fails the override (4).
    expect(isStrongPassword('Abcdefgh1234')).toBe(false);
  });

  it('never allows PASSWORD_MAX_BYTES itself to be overridden — only the service-level bound governs it, and this validator always enforces the fixed ceiling', () => {
    setSecurityPolicyOverrides({ ...NO_SECURITY_POLICY_OVERRIDES, passwordMinLength: 8 });
    const tooLong = 'A1!'.repeat(30); // 90 bytes, all ASCII
    expect(passwordPolicyViolations(tooLong)).toEqual(expect.arrayContaining([`at most ${PASSWORD_MAX_BYTES} bytes`]));
  });

  it('passwordPolicyMessage() reports the numbers actually in force, live', () => {
    expect(passwordPolicyMessage()).toContain(`at least ${PASSWORD_MIN_LENGTH} characters`);
    setSecurityPolicyOverrides({ ...NO_SECURITY_POLICY_OVERRIDES, passwordMinLength: 20 });
    expect(passwordPolicyMessage()).toContain('at least 20 characters');
  });
});
