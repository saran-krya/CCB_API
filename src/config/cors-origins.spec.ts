import { resolveCorsOrigins } from './runtime-config';

describe('resolveCorsOrigins', () => {
  it('allows the web app\'s own address even when CORS_ORIGINS is missing (the DEV sign-in block)', () => {
    expect(resolveCorsOrigins({ NODE_ENV: 'development', CUSTOMER_PORTAL_URL: 'http://192.168.217.110:3000' })).toEqual(
      expect.arrayContaining(['http://192.168.217.110:3000', 'http://localhost:3000']),
    );
    expect(resolveCorsOrigins({ NODE_ENV: 'production', CUSTOMER_PORTAL_URL: 'https://app.customer.example/' })).toEqual(['https://app.customer.example']);
  });

  it('uses the origin only (no path, no trailing slash) and both portal URLs when they differ', () => {
    expect(resolveCorsOrigins({ NODE_ENV: 'production', STAFF_PORTAL_URL: 'https://staff.example/admin/', CUSTOMER_PORTAL_URL: 'https://app.example/activate' })).toEqual([
      'https://staff.example',
      'https://app.example',
    ]);
  });

  it('lists CORS_ORIGINS, ignores a wildcard, and does not repeat an origin', () => {
    const env = { NODE_ENV: 'production', CORS_ORIGINS: 'https://a.example/, *, https://b.example', CUSTOMER_PORTAL_URL: 'https://a.example' };
    expect(resolveCorsOrigins(env)).toEqual(['https://a.example', 'https://b.example']);
  });

  it('allows nothing in a production-like environment with nothing configured, and ignores an unreadable portal URL', () => {
    expect(resolveCorsOrigins({ NODE_ENV: 'production' })).toEqual([]);
    expect(resolveCorsOrigins({ NODE_ENV: 'production', CUSTOMER_PORTAL_URL: 'not a url' })).toEqual([]);
  });

  it('keeps the two local origins as the developer default only when CORS_ORIGINS is empty', () => {
    expect(resolveCorsOrigins({ NODE_ENV: 'development' })).toEqual(['http://localhost:3000', 'http://127.0.0.1:3000']);
    expect(resolveCorsOrigins({ NODE_ENV: 'development', CORS_ORIGINS: 'http://10.0.0.5:3000' })).toEqual(['http://10.0.0.5:3000']);
  });
});
