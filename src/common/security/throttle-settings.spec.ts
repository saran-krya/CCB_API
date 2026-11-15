import { strictRateLimit } from './throttle-settings';
import { NO_SECURITY_POLICY_OVERRIDES, setSecurityPolicyOverrides } from '../../modules/security-policy/security-policy.cache';

describe('strictRateLimit — Security Policy override', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ['THROTTLE_AUTH_LIMIT', 'THROTTLE_AUTH_TTL_SECONDS']) saved[key] = process.env[key];
    delete process.env.THROTTLE_AUTH_LIMIT;
    delete process.env.THROTTLE_AUTH_TTL_SECONDS;
    setSecurityPolicyOverrides(NO_SECURITY_POLICY_OVERRIDES);
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    setSecurityPolicyOverrides(NO_SECURITY_POLICY_OVERRIDES);
  });

  it('falls back to the documented env defaults (10 requests / 60s) with no override', () => {
    const { limit, ttl } = strictRateLimit().default;
    expect(limit()).toBe(10);
    expect(ttl()).toBe(60_000);
  });

  it('the `limit`/`ttl` returned are FUNCTIONS re-evaluated on every call — NestJS ThrottlerGuard.resolveValue calls them per request, so an override is live immediately', () => {
    const { limit, ttl } = strictRateLimit().default;
    expect(limit()).toBe(10);
    setSecurityPolicyOverrides({ ...NO_SECURITY_POLICY_OVERRIDES, signInRateLimitMaxAttempts: 25, signInRateLimitWindowSeconds: 120 });
    // The SAME closures, called again — exactly what ThrottlerGuard does per request — now see the override.
    expect(limit()).toBe(25);
    expect(ttl()).toBe(120_000);
  });

  it('ignoreOverride=true always reports the env-only default, even while an override is active', () => {
    setSecurityPolicyOverrides({ ...NO_SECURITY_POLICY_OVERRIDES, signInRateLimitMaxAttempts: 25 });
    expect(strictRateLimit(true).default.limit()).toBe(10);
    expect(strictRateLimit().default.limit()).toBe(25);
  });
});
