/**
 * The ONE in-memory holder of the DB-backed security-policy overrides (table `security_policy_settings`, at most
 * one row), read SYNCHRONOUSLY by every enforcement point that needs it — the password validator
 * (common/validators/strong-password.validator.ts), the sign-in lock-out (auth/login-attempts.service.ts), the
 * strict sign-in rate limit (common/security/throttle-settings.ts) and the refresh-token lifetime
 * (auth/auth.service.ts) — exactly the way those same call sites already read environment variables
 * synchronously today (no DB round trip inside a request, no async class-validator).
 *
 * Deliberately a plain module-level variable, not a NestJS provider: every reader above is a pure, DI-free
 * function (loginLockoutLimits(), strictRateLimit(), …) called from many unrelated places, several of them from
 * inside a class-validator decorator that NestJS never puts through its DI container. Keeping this a plain
 * import keeps every one of those call sites unchanged in shape.
 *
 * Populated by SecurityPolicyService (security-policy.service.ts) once at application boot, refreshed on a short
 * timer, and updated instantly in this process on every successful write. It starts out `null` — "no override
 * loaded yet" — in which state every reader MUST behave exactly as it did before this feature existed (its own
 * env var or hardcoded constant). That is true for three reasons at once, so an installation that doesn't use
 * this feature is never affected by it: (1) a fresh row has every column `null` (an explicit "no override" per
 * field, not merely "unset"); (2) the table may not exist at all yet (migration not applied) — the service
 * catches that and leaves this cache at `null`; (3) SecurityPolicyModule itself might not even be registered
 * (see this feature's own report to the app.module.ts owner) — then this file is simply never written to and
 * every reader keeps using its existing default forever.
 */
export interface SecurityPolicyOverrides {
  /** Minimum password length in characters. null = the code default (strong-password.validator.ts PASSWORD_MIN_LENGTH). */
  passwordMinLength: number | null;
  /** How many of the 4 character classes (upper/lower/number/symbol) a password must contain. null = the code default (REQUIRED_CHARACTER_CLASSES). */
  passwordRequiredCharacterClasses: number | null;
  /** Failed sign-ins one client may collect against one account before that client is refused for it. null = LOGIN_MAX_FAILED_PER_ACCOUNT (env). */
  lockoutMaxFailedPerAccount: number | null;
  /** Failed sign-ins one client IP may collect against any accounts before it is locked. null = LOGIN_MAX_FAILED_PER_IP (env). */
  lockoutMaxFailedPerIp: number | null;
  /** Length of the lock-out counting window/lock, in minutes. null = LOGIN_LOCK_MINUTES (env). */
  lockoutWindowMinutes: number | null;
  /** The strict per-IP request limit applied to sign-in/token/credential routes. null = THROTTLE_AUTH_LIMIT (env). */
  signInRateLimitMaxAttempts: number | null;
  /** The window that limit applies over, in seconds. null = THROTTLE_AUTH_TTL_SECONDS (env). */
  signInRateLimitWindowSeconds: number | null;
  /** How long a normal (non "remember me") refresh token stays valid, in seconds. null = REFRESH_TOKEN_EXPIRES_IN (env). */
  refreshTokenLifetimeSeconds: number | null;
}

/** Every field unset — the state every reader must treat identically to "the feature does not exist". */
export const NO_SECURITY_POLICY_OVERRIDES: SecurityPolicyOverrides = {
  passwordMinLength: null,
  passwordRequiredCharacterClasses: null,
  lockoutMaxFailedPerAccount: null,
  lockoutMaxFailedPerIp: null,
  lockoutWindowMinutes: null,
  signInRateLimitMaxAttempts: null,
  signInRateLimitWindowSeconds: null,
  refreshTokenLifetimeSeconds: null,
};

let current: SecurityPolicyOverrides = NO_SECURITY_POLICY_OVERRIDES;

/** The overrides currently in effect, read fresh by every enforcement point on every call — never `null`; a field
 *  with no override is itself `null`, which every reader already treats as "use my existing default". */
export function getSecurityPolicyOverrides(): SecurityPolicyOverrides {
  return current;
}

/** Called by SecurityPolicyService only (on boot, on its refresh timer, and right after a successful write). */
export function setSecurityPolicyOverrides(overrides: SecurityPolicyOverrides): void {
  current = overrides;
}
