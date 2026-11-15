import { ConfigService } from '@nestjs/config';
import { RedisService } from './redis.service';

// Captures exactly the options object the constructor passed to `new Redis(...)`, without opening a real
// connection — this file tests configuration wiring only (Phase 6: "Redis security and configuration"),
// never actual Redis behavior.
const lastOptions: { value: Record<string, unknown> | undefined } = { value: undefined };
jest.mock('ioredis', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation((options: Record<string, unknown>) => {
    lastOptions.value = options;
    return { on: jest.fn(), quit: jest.fn().mockResolvedValue(undefined) };
  }),
}));

describe('RedisService — TLS configuration', () => {
  const config = (values: Record<string, string> = {}) =>
    ({ get: (key: string, fallback?: unknown) => (key in values ? values[key] : fallback) }) as unknown as ConfigService;

  beforeEach(() => {
    lastOptions.value = undefined;
  });

  it('defaults to plaintext (no tls option) when REDIS_TLS is unset', () => {
    new RedisService(config());
    expect(lastOptions.value?.tls).toBeUndefined();
  });

  it.each(['1', 'true', 'yes', 'on', 'TRUE'])('enables TLS when REDIS_TLS=%s', (value) => {
    new RedisService(config({ REDIS_TLS: value }));
    expect(lastOptions.value?.tls).toEqual({});
  });

  it.each(['0', 'false', 'no', ''])('stays plaintext when REDIS_TLS=%s', (value) => {
    new RedisService(config({ REDIS_TLS: value }));
    expect(lastOptions.value?.tls).toBeUndefined();
  });
});
