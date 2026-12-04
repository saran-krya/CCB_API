import { connectionTestRateLimit, strictRateLimit } from './throttle-settings';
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

describe('connectionTestRateLimit — the integration "Test connection" (every call is a real outbound request)', () => {
  const names = ['THROTTLE_CONNECTION_TEST_LIMIT', 'THROTTLE_CONNECTION_TEST_TTL_SECONDS'];
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const name of names) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
  });

  afterEach(() => {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it('defaults to 20 tests per 60 s per client — well below the global limit', () => {
    const { limit, ttl } = connectionTestRateLimit().default;
    expect(limit()).toBe(20);
    expect(ttl()).toBe(60_000);
  });

  it('is tunable from the environment, resolved on every call (like the sign-in limit)', () => {
    const { limit, ttl } = connectionTestRateLimit().default;
    process.env.THROTTLE_CONNECTION_TEST_LIMIT = '5';
    process.env.THROTTLE_CONNECTION_TEST_TTL_SECONDS = '30';
    expect(limit()).toBe(5);
    expect(ttl()).toBe(30_000);
  });

  it('falls back to the defaults for a value that is not a positive number', () => {
    process.env.THROTTLE_CONNECTION_TEST_LIMIT = 'many';
    process.env.THROTTLE_CONNECTION_TEST_TTL_SECONDS = '-1';
    const { limit, ttl } = connectionTestRateLimit().default;
    expect(limit()).toBe(20);
    expect(ttl()).toBe(60_000);
  });
});
