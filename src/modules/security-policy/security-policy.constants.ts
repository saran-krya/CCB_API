import { PASSWORD_MAX_BYTES } from '../../common/validators/strong-password.validator';

/** One editable field's safe range. Chosen so a SUPER_ADMIN can make the enforced policy STRICTER or relax it
 *  within a range that is still a real protection — never so far that it is effectively disabled. Every bound
 *  below is cross-checked against docs/SECURITY_HARDENING.md's documented current defaults (quoted in each
 *  comment) so the range is anchored to what this codebase already judged reasonable, not invented fresh. */
export interface SecurityPolicyBound {
  min: number;
  max: number;
}

/**
 * The floor/ceiling enforced on every security-policy field, in BOTH the DTO (class-validator `@Min`/`@Max`,
 * defence at the HTTP boundary) and the service (defence in depth for any future caller that is not a
 * controller). Never derived from whatever the CURRENT env default happens to be — these are absolute,
 * independent of configuration, so they cannot drift if an operator's env file already holds an unusual value.
 */
export const SECURITY_POLICY_BOUNDS = {
  /** Current default: 12 (PASSWORD_MIN_LENGTH). Floor 8 is the common baseline this project is still willing to
   *  call "strong" (combined with the 3-of-4 character-class rule, which stays enforced regardless). Ceiling is
   *  PASSWORD_MAX_BYTES itself (72) — bcrypt only reads the first 72 bytes of a password, so requiring MORE
   *  characters than that would ask for a minimum the system could never actually verify. */
  passwordMinLength: { min: 8, max: PASSWORD_MAX_BYTES } satisfies SecurityPolicyBound,
  /** Current default: 3 of {uppercase, lowercase, number, symbol} (REQUIRED_CHARACTER_CLASSES). Floor 2 (still
   *  more than one class) keeps a repeated or single-class password out; 4 is the ceiling because there are
   *  only 4 classes. */
  passwordRequiredCharacterClasses: { min: 2, max: 4 } satisfies SecurityPolicyBound,
  /** Current default: 10 (LOGIN_MAX_FAILED_PER_ACCOUNT, failures one CLIENT may collect against one account).
   *  Floor 3 avoids a hair-trigger lock-out from ordinary typos; ceiling 20 is kept well under the (non-editable,
   *  env-only) per-account-ALL-clients threshold (LOGIN_MAX_FAILED_PER_ACCOUNT_ANY_CLIENT, default 50) so this
   *  override can never invert loginLockoutLimits()'s own "per-client limit is tighter than the all-clients one"
   *  invariant — see login-attempts.service.ts. */
  lockoutMaxFailedPerAccount: { min: 3, max: 20 } satisfies SecurityPolicyBound,
  /** Current default: 20 (LOGIN_MAX_FAILED_PER_IP, failures one client IP may collect against ANY account). */
  lockoutMaxFailedPerIp: { min: 5, max: 100 } satisfies SecurityPolicyBound,
  /** Current default: 15 minutes (LOGIN_LOCK_MINUTES). Floor 5 minutes still meaningfully slows a guesser;
   *  ceiling 1440 (24 hours) is a long lock an administrator can always lift early (Unlock sign-in / the
   *  maintenance tool), never a value that disables sign-in outright. */
  lockoutWindowMinutes: { min: 5, max: 1440 } satisfies SecurityPolicyBound,
  /** Current default: 10 requests (THROTTLE_AUTH_LIMIT) on the strict sign-in/credential routes. */
  signInRateLimitMaxAttempts: { min: 3, max: 100 } satisfies SecurityPolicyBound,
  /** Current default: 60 seconds (THROTTLE_AUTH_TTL_SECONDS). */
  signInRateLimitWindowSeconds: { min: 10, max: 3600 } satisfies SecurityPolicyBound,
  /** Current default: 7 days = 604800s (REFRESH_TOKEN_EXPIRES_IN). Floor 1 hour keeps a session from expiring
   *  almost immediately (which would look like a bug, not a policy); ceiling 90 days bounds how long a stolen,
   *  never-revoked refresh token would keep working. The "remember me" lifetime and its own "never shorter than
   *  the normal one" rule (config/runtime-config.ts refreshTokenLifetime) are unaffected — only the NORMAL
   *  session lifetime is editable here. */
  refreshTokenLifetimeSeconds: { min: 3_600, max: 7_776_000 } satisfies SecurityPolicyBound,
} as const satisfies Record<string, SecurityPolicyBound>;

export type SecurityPolicyField = keyof typeof SECURITY_POLICY_BOUNDS;

/** `null` is always acceptable (it clears the override back to the default) — this only ever runs against a
 *  real, non-null candidate value. Returns the one sentence to show the admin, or null when `value` is in range. */
export function securityPolicyFieldViolation(field: SecurityPolicyField, value: number): string | null {
  const { min, max } = SECURITY_POLICY_BOUNDS[field];
  if (!Number.isInteger(value) || value < min || value > max) {
    return `${field} must be a whole number between ${min} and ${max}.`;
  }
  return null;
}
