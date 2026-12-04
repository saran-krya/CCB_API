import { CONNECTION_TEST_CODE } from './connection-test.constants';
import { buildTestUrl, parseBaseUrl, prepareConnectionTest, validateSavedConnectionTest } from './connection-test.config';

const base = (value: string): URL => {
  const parsed = parseBaseUrl(value);
  if (!('value' in parsed)) throw new Error(`fixture is not a valid Base URL: ${parsed.message}`);
  return parsed.value;
};
const asUrl = (parsed: ReturnType<typeof buildTestUrl>): string => ('value' in parsed ? parsed.value.href : `REFUSED: ${parsed.message}`);

describe('parseBaseUrl — the Base URL must be the address of an API', () => {
  it.each([
    ['https://api.example.com', 'https://api.example.com/'],
    ['https://api.example.com/', 'https://api.example.com/'],
    ['  https://api.example.com/v1  ', 'https://api.example.com/v1'],
    ['http://api.example.com:8080/v1/', 'http://api.example.com:8080/v1/'],
  ])('accepts %j', (input, href) => {
    const parsed = parseBaseUrl(input);
    expect('value' in parsed && parsed.value.href).toBe(href);
  });

  it.each([
    ['an empty value', ''],
    ['only spaces', '   '],
    ['something that is not an address', 'not-a-valid-url'],
    ['a protocol other than http(s): ftp', 'ftp://example.com'],
    ['a protocol other than http(s): file', 'file:///etc/passwd'],
    ['a script address', 'javascript:alert(1)'],
    ['a video page (an address with a query string)', 'https://www.youtube.com/watch?v=Dhnhjaw_jqQ'],
    ['a fragment', 'https://api.example.com/v1#section'],
    ['a bare question mark', 'https://api.example.com/v1?'],
    ['credentials in the address', 'https://user:pass@api.example.com'],
    ['a user name in the address', 'https://user@api.example.com'],
    ['spaces inside', 'https://api.example .com'],
    ['a line break inside', 'https://api.example.com/\r\nHost: evil'],
    ['a host-less address', 'http://'],
  ])('refuses %s', (_label, input) => {
    expect(parseBaseUrl(input)).toHaveProperty('message');
  });

  it('refuses an address longer than 500 characters', () => {
    expect(parseBaseUrl(`https://api.example.com/${'a'.repeat(500)}`)).toHaveProperty('message', expect.stringMatching(/too long/i));
  });

  it('refuses a value that is not text', () => {
    expect(parseBaseUrl(undefined)).toHaveProperty('message');
    expect(parseBaseUrl(42)).toHaveProperty('message');
    expect(parseBaseUrl({ href: 'https://x.com' })).toHaveProperty('message');
  });

  it('says why an address with a query string is refused when a test endpoint is to be joined below it', () => {
    expect(parseBaseUrl('https://www.youtube.com/watch?v=Dhnhjaw_jqQ')).toHaveProperty('message', expect.stringMatching(/query string/i));
  });

  it('allows a query string when the Base URL itself is what is called (the way the sync adapter calls it), but never a fragment or credentials', () => {
    const parsed = parseBaseUrl('https://api.example.com/records?select=id', { allowQuery: true });
    expect('value' in parsed && parsed.value.href).toBe('https://api.example.com/records?select=id');
    expect(parseBaseUrl('https://api.example.com/records?select=id#top', { allowQuery: true })).toHaveProperty('message');
    expect(parseBaseUrl('https://user:pass@api.example.com/records?select=id', { allowQuery: true })).toHaveProperty('message');
  });
});

describe('buildTestUrl — the endpoint is a path joined below the Base URL', () => {
  it('joins the endpoint onto a Base URL with no path', () => {
    expect(asUrl(buildTestUrl(base('https://api.provider.com'), '/api/v1/health'))).toBe('https://api.provider.com/api/v1/health');
  });

  it('joins it BELOW the Base URL\'s own path, with or without the slashes', () => {
    expect(asUrl(buildTestUrl(base('https://api.provider.com/v1'), '/health'))).toBe('https://api.provider.com/v1/health');
    expect(asUrl(buildTestUrl(base('https://api.provider.com/v1/'), 'health'))).toBe('https://api.provider.com/v1/health');
    expect(asUrl(buildTestUrl(base('https://api.provider.com/v1/'), '/health'))).toBe('https://api.provider.com/v1/health');
  });

  it('keeps a query string of the endpoint', () => {
    expect(asUrl(buildTestUrl(base('https://api.provider.com/v1'), '/records?limit=1&type=a'))).toBe('https://api.provider.com/v1/records?limit=1&type=a');
  });

  it('an endpoint that is only a query string belongs to the Base URL\'s own path exactly as written — no trailing slash is added to it', () => {
    expect(asUrl(buildTestUrl(base('https://api.provider.com/v1'), '?ping=1'))).toBe('https://api.provider.com/v1?ping=1');
    expect(asUrl(buildTestUrl(base('https://api.provider.com/v1/'), '?ping=1'))).toBe('https://api.provider.com/v1/?ping=1');
    expect(asUrl(buildTestUrl(base('https://api.provider.com'), '?ping=1'))).toBe('https://api.provider.com/?ping=1');
  });

  it('a lone slash is the Base URL\'s path with a trailing slash', () => {
    expect(asUrl(buildTestUrl(base('https://api.provider.com/v1'), '/'))).toBe('https://api.provider.com/v1/');
  });

  it('tests the Base URL itself when no endpoint is given', () => {
    expect(asUrl(buildTestUrl(base('https://api.provider.com/v1'), undefined))).toBe('https://api.provider.com/v1');
    expect(asUrl(buildTestUrl(base('https://api.provider.com/v1'), ''))).toBe('https://api.provider.com/v1');
    expect(asUrl(buildTestUrl(base('https://api.provider.com/v1'), '   '))).toBe('https://api.provider.com/v1');
  });

  it('keeps a first segment with a colon a path, never a scheme', () => {
    expect(asUrl(buildTestUrl(base('https://api.provider.com'), '/a:b/health'))).toBe('https://api.provider.com/a:b/health');
  });

  it.each([
    ['a full address', 'https://evil.example.com/health'],
    ['a protocol-relative address', '//evil.example.com/health'],
    ['a leading double slash', '///health'],
    ['another scheme', 'javascript:alert(1)'],
    ['a fragment', '/health#x'],
    ['a backslash', '/a\\b'],
    ['a space', '/a b'],
    ['a line break', '/a\r\nHost: evil'],
    ['a parent segment', '/../admin'],
    ['a parent segment inside', '/a/../../admin'],
    ['an encoded parent segment', '/%2e%2e/admin'],
    ['a mixed-case encoded parent segment', '/.%2E/admin'],
  ])('refuses %s', (_label, endpoint) => {
    expect(buildTestUrl(base('https://api.provider.com/v1'), endpoint)).toHaveProperty('message');
  });

  it('refuses a value that is not text, and an endpoint that is too long', () => {
    expect(buildTestUrl(base('https://api.provider.com'), 42)).toHaveProperty('message');
    expect(buildTestUrl(base('https://api.provider.com'), `/${'a'.repeat(501)}`)).toHaveProperty('message', expect.stringMatching(/too long/i));
  });

  it('can never leave the Base URL\'s host', () => {
    for (const endpoint of ['/health', 'health', '/a/b?c=d', '/@evil.example.com/x', '/..%2f..%2fadmin']) {
      const parsed = buildTestUrl(base('https://api.provider.com/v1'), endpoint);
      if ('value' in parsed) {
        expect(parsed.value.origin).toBe('https://api.provider.com');
        expect(parsed.value.pathname.startsWith('/v1/')).toBe(true);
      }
    }
  });
});

describe('prepareConnectionTest', () => {
  const valid = { baseUrl: 'https://api.provider.com', testEndpoint: '/api/v1/health' };
  const prepared = (input: Parameters<typeof prepareConnectionTest>[0]) => {
    const result = prepareConnectionTest(input);
    if (!result.ok) throw new Error(`expected a prepared test, got ${result.code}: ${result.message}`);
    return result.test;
  };
  const refused = (input: Parameters<typeof prepareConnectionTest>[0]) => {
    const result = prepareConnectionTest(input);
    if (result.ok) throw new Error('expected a refusal');
    return result;
  };

  describe('what is refused, and under which code', () => {
    it('INVALID_URL for a Base URL that is empty, malformed, not http(s), or carries a fragment or credentials', () => {
      for (const baseUrl of ['', 'not-a-valid-url', 'ftp://example.com', 'https://api.example.com/v1#x', 'https://user:pass@api.example.com']) {
        expect(refused({ baseUrl })).toMatchObject({ code: CONNECTION_TEST_CODE.INVALID_URL });
      }
    });

    it('INVALID_URL for a page address (a query string) once a test endpoint is to be joined below it — but the Base URL is called as it is when there is none', () => {
      const page = 'https://www.youtube.com/watch?v=Dhnhjaw_jqQ';
      expect(refused({ baseUrl: page, testEndpoint: '/api/v1/health' })).toMatchObject({ code: CONNECTION_TEST_CODE.INVALID_URL, message: expect.stringMatching(/query string/i) });
      expect(prepared({ baseUrl: page }).url.href).toBe(page);
      expect(prepared({ baseUrl: page, testEndpoint: '' }).url.href).toBe(page);
    });

    it('INVALID_ENDPOINT for an endpoint that is not a path below the Base URL', () => {
      for (const testEndpoint of ['https://evil.example.com/x', '/../x', '/a b']) {
        expect(refused({ ...valid, testEndpoint })).toMatchObject({ code: CONNECTION_TEST_CODE.INVALID_ENDPOINT });
      }
    });

    it('reports the Base URL first when both it and something else are wrong', () => {
      expect(refused({ baseUrl: 'nope', testEndpoint: '/../x', authType: 'api_key' })).toMatchObject({ code: CONNECTION_TEST_CODE.INVALID_URL });
      expect(refused({ baseUrl: 'https://api.provider.com', testEndpoint: '/../x', authType: 'api_key' })).toMatchObject({ code: CONNECTION_TEST_CODE.INVALID_ENDPOINT });
    });

    describe('CONFIGURATION_ERROR — credentials are never invented and never dropped', () => {
      it('an API key method without a key', () => {
        for (const apiKey of [undefined, '', '   ']) {
          expect(refused({ ...valid, authType: 'api_key', apiKey })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR, message: expect.stringMatching(/API key/) });
        }
      });

      it('a bearer method without a token, or with a token that cannot be a header value', () => {
        expect(refused({ ...valid, authType: 'bearer' })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
        expect(refused({ ...valid, authType: 'bearer', bearerToken: 'two words' })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
        expect(refused({ ...valid, authType: 'bearer', bearerToken: 'abc\r\nX-Evil: 1' })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
      });

      it('a basic method without a user name, or with a colon in the user name — an empty PASSWORD is allowed (some providers take the key as the user name)', () => {
        expect(refused({ ...valid, authType: 'basic', basicPassword: 'pw' })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
        expect(prepared({ ...valid, authType: 'basic', basicUsername: 'admin' }).headers.Authorization).toBe(`Basic ${Buffer.from('admin:').toString('base64')}`);
        expect(prepared({ ...valid, authType: 'basic', basicUsername: 'admin', basicPassword: '' }).hasCredentials).toBe(true);
        expect(refused({ ...valid, authType: 'basic', basicUsername: 'admin', basicPassword: 'a\r\nb' })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
        expect(refused({ ...valid, authType: 'basic', basicUsername: 'a:b', basicPassword: 'pw' })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
      });

      it('an API key that cannot be sent in a header, and a header name that is not valid', () => {
        expect(refused({ ...valid, authType: 'api_key', apiKey: 'k\r\nX-Evil: 1' })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
        expect(refused({ ...valid, authType: 'api_key', apiKey: 'k', apiKeyHeader: 'Bad Header' })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
        expect(refused({ ...valid, authType: 'api_key', apiKey: 'k', apiKeyHeader: 'Host' })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
      });

      it('an unknown authentication method', () => {
        expect(refused({ ...valid, authType: 'oauth2' })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
      });

      it('a method that is not GET, HEAD or POST, and a body without POST', () => {
        expect(refused({ ...valid, method: 'DELETE' })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
        expect(refused({ ...valid, method: 'GET', body: '{"a":1}' })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR, message: expect.stringMatching(/POST/) });
        expect(refused({ ...valid, method: 'HEAD', body: 'x' })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
      });

      it('expected status codes that are not whole SUCCESS statuses (200 to 299) — a redirect, a refusal or a failure can never be what a passing test waits for — or too many', () => {
        for (const expectedStatusCodes of [[99], [199], [300], [301], [401], [403], [404], [500], [599], [600], [200, 404], [200.5], ['200'], 200, [200, 'x']]) {
          expect(refused({ ...valid, expectedStatusCodes })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
        }
        expect(refused({ ...valid, expectedStatusCodes: [301] })).toHaveProperty('message', expect.stringMatching(/200 to 299/));
        expect(prepared({ ...valid, expectedStatusCodes: [200, 201, 204, 299] }).expectedStatusCodes).toEqual([200, 201, 204, 299]);
        expect(refused({ ...valid, expectedStatusCodes: Array.from({ length: 11 }, (_, i) => 200 + i) })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
      });

      it('headers that are not valid, are set by CCB, repeat, or clash with the credential header', () => {
        expect(refused({ ...valid, headers: { 'Bad Name': 'x' } })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
        expect(refused({ ...valid, headers: { Host: 'evil.example.com' } })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
        expect(refused({ ...valid, headers: { 'Content-Length': '0' } })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
        expect(refused({ ...valid, headers: { 'X-A': 'one\r\nX-B: two' } })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
        expect(refused({ ...valid, headers: { 'X-A': 'one', 'x-a': 'two' } })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
        expect(refused({ ...valid, headers: [['X-A', 'one']] })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
        expect(refused({ ...valid, authType: 'bearer', bearerToken: 't', headers: { authorization: 'Bearer other' } })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
        expect(refused({ ...valid, authType: 'api_key', apiKey: 'k', apiKeyHeader: 'X-Token', headers: { 'x-token': 'other' } })).toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
      });
    });
  });

  describe('what is prepared', () => {
    it('defaults to a GET expecting 200 with no credentials, and joins the endpoint to the Base URL', () => {
      const test = prepared(valid);
      expect(test).toMatchObject({ method: 'GET', expectedStatusCodes: [200], authType: 'none', hasCredentials: false, label: 'GET /api/v1/health' });
      expect(test.url.href).toBe('https://api.provider.com/api/v1/health');
      expect(test.body).toBeUndefined();
    });

    it('sends a User-Agent and an Accept header unless the person set their own', () => {
      expect(prepared(valid).headers).toMatchObject({ 'User-Agent': expect.stringContaining('CCB'), Accept: expect.stringContaining('application/json') });
      const own = prepared({ ...valid, headers: { accept: 'application/vnd.api+json', 'user-agent': 'Acme/1' } }).headers;
      expect(own).toEqual({ accept: 'application/vnd.api+json', 'user-agent': 'Acme/1' });
    });

    it('attaches an API key to the configured header, and to X-API-Key when none is named', () => {
      expect(prepared({ ...valid, authType: 'api_key', apiKey: 'secret-1', apiKeyHeader: 'X-Custom-Key' }).headers).toMatchObject({ 'X-Custom-Key': 'secret-1' });
      expect(prepared({ ...valid, authType: 'api_key', apiKey: 'secret-1' }).headers).toMatchObject({ 'X-API-Key': 'secret-1' });
    });

    it('attaches a bearer token as Authorization: Bearer, and basic credentials as Authorization: Basic', () => {
      expect(prepared({ ...valid, authType: 'bearer', bearerToken: 'tok-123' }).headers.Authorization).toBe('Bearer tok-123');
      expect(prepared({ ...valid, authType: 'basic', basicUsername: 'admin', basicPassword: 'pw' }).headers.Authorization).toBe(`Basic ${Buffer.from('admin:pw').toString('base64')}`);
    });

    it('trims the pasted whitespace around a credential, and nothing else about it', () => {
      expect(prepared({ ...valid, authType: 'api_key', apiKey: '  secret-1 \n' }).headers['X-API-Key']).toBe('secret-1');
    });

    it('says credentials are configured only for a method other than none, and keeps a credential typed under another method out of the request', () => {
      expect(prepared({ ...valid, authType: 'none', apiKey: 'left-over', bearerToken: 'left-over' }).headers).not.toHaveProperty('X-API-Key');
      expect(prepared({ ...valid, authType: 'none', apiKey: 'left-over', bearerToken: 'left-over' }).headers).not.toHaveProperty('Authorization');
      expect(prepared({ ...valid, authType: 'bearer', bearerToken: 't', apiKey: 'left-over' }).headers).not.toHaveProperty('X-API-Key');
      expect(prepared({ ...valid, authType: 'bearer', bearerToken: 't' }).hasCredentials).toBe(true);
    });

    it('builds the request without credentials from the same request, keeping the person\'s own headers', () => {
      const test = prepared({ ...valid, authType: 'api_key', apiKey: 'secret-1', apiKeyHeader: 'X-Custom-Key', headers: { 'X-Tenant': 'acme' } });
      expect(test.headers).toMatchObject({ 'X-Custom-Key': 'secret-1', 'X-Tenant': 'acme' });
      expect(test.headersWithoutCredentials).toMatchObject({ 'X-Tenant': 'acme' });
      expect(JSON.stringify(test.headersWithoutCredentials)).not.toContain('secret-1');
      expect(test.headersWithoutCredentials).not.toHaveProperty('X-Custom-Key');
      const bearer = prepared({ ...valid, authType: 'bearer', bearerToken: 'tok-123' });
      expect(bearer.headersWithoutCredentials).not.toHaveProperty('Authorization');
    });

    it('builds the wrong-credential request for each method: same request, a random labelled value in the real credential\'s place, never derived from it', () => {
      const deterministic = { randomToken: () => 'abc123' };
      const prep = (input: Parameters<typeof prepareConnectionTest>[0]) => {
        const result = prepareConnectionTest(input, deterministic);
        if (!result.ok) throw new Error(result.message);
        return result.test;
      };
      expect(prep({ ...valid, authType: 'api_key', apiKey: 'secret-1', apiKeyHeader: 'X-Custom-Key', headers: { 'X-Tenant': 'acme' } }).headersWithWrongCredential).toEqual({
        ...prep({ ...valid, headers: { 'X-Tenant': 'acme' } }).headers,
        'X-Custom-Key': 'ccb-probe-abc123',
      });
      expect(prep({ ...valid, authType: 'bearer', bearerToken: 'tok-123' }).headersWithWrongCredential).toMatchObject({ Authorization: 'Bearer ccb-probe-abc123' });
      // Basic: a random user name too — a wrong password for the real user name could count against that account
      expect(prep({ ...valid, authType: 'basic', basicUsername: 'admin', basicPassword: 'pw' }).headersWithWrongCredential).toMatchObject({
        Authorization: `Basic ${Buffer.from('ccb-probe-abc123:ccb-probe-abc123').toString('base64')}`,
      });
      expect(prep(valid).headersWithWrongCredential).toBeUndefined();
      for (const input of [{ authType: 'api_key', apiKey: 'secret-1' }, { authType: 'bearer', bearerToken: 'tok-123' }, { authType: 'basic', basicUsername: 'admin', basicPassword: 'pw' }] as const) {
        const serialised = JSON.stringify(prep({ ...valid, ...input }).headersWithWrongCredential);
        expect(serialised).not.toContain('secret-1');
        expect(serialised).not.toContain('tok-123');
        expect(serialised).not.toContain('admin:pw');
      }
    });

    it('draws the wrong credential at random: two preparations never share one', () => {
      const wrong = () => {
        const result = prepareConnectionTest({ ...valid, authType: 'api_key', apiKey: 'k' });
        if (!result.ok) throw new Error(result.message);
        return result.test.headersWithWrongCredential?.['X-API-Key'];
      };
      const [first, second] = [wrong(), wrong()];
      expect(first).toMatch(/^ccb-probe-[0-9a-f]{32}$/);
      expect(second).toMatch(/^ccb-probe-[0-9a-f]{32}$/);
      expect(first).not.toBe(second);
    });

    it('takes a method, the expected statuses (de-duplicated) and a POST body', () => {
      const test = prepared({ ...valid, method: 'post', body: '{"probe":true}', expectedStatusCodes: [200, 204, 200] });
      expect(test).toMatchObject({ method: 'POST', body: '{"probe":true}', expectedStatusCodes: [200, 204], label: 'POST /api/v1/health' });
      expect(test.headers['Content-Type']).toBe('application/json');
      expect(prepared({ ...valid, method: 'POST', body: 'a=b', headers: { 'content-type': 'text/plain' } }).headers).toHaveProperty('content-type', 'text/plain');
      expect(prepared({ ...valid, method: 'HEAD' }).method).toBe('HEAD');
    });

    it('describes the request by method and PATH only — never the host and never a query string (which may carry a secret)', () => {
      const label = prepared({ baseUrl: 'https://secret-host.example.com', testEndpoint: '/records?apikey=SECRET' }).label;
      expect(label).toBe('GET /records');
      expect(label).not.toContain('SECRET');
      expect(label).not.toContain('secret-host');
    });

    it('tests the Base URL itself when no endpoint is given', () => {
      const test = prepared({ baseUrl: 'https://api.provider.com/v1/records' });
      expect(test.url.href).toBe('https://api.provider.com/v1/records');
      expect(test.label).toBe('GET /v1/records');
    });
  });
});

describe('validateSavedConnectionTest — the definition saved with a connection', () => {
  const settings = { testEndpoint: '/health', method: 'GET', expectedStatusCodes: [200] };

  it('has nothing to object to when no settings are saved', () => {
    expect(validateSavedConnectionTest(undefined)).toBeUndefined();
    expect(validateSavedConnectionTest({ baseUrl: 'https://api.provider.com', authType: 'api_key', apiKey: 'k' })).toBeUndefined();
  });

  it('accepts a definition the test could run — without the secrets being part of the check', () => {
    expect(validateSavedConnectionTest({ baseUrl: 'https://api.provider.com/v1', connectionTest: settings })).toBeUndefined();
    // an edit that carries only the settings and the method, no key: the placeholder stands in for it
    expect(validateSavedConnectionTest({ baseUrl: 'https://api.provider.com', authType: 'api_key', apiKeyHeader: 'X-Token', connectionTest: settings })).toBeUndefined();
    expect(validateSavedConnectionTest({ baseUrl: 'https://api.provider.com', authType: 'basic', connectionTest: settings })).toBeUndefined();
    // no Base URL saved yet: the shape of the settings is all that is checked
    expect(validateSavedConnectionTest({ connectionTest: settings })).toBeUndefined();
  });

  it('refuses settings that are not an object, or name something that does not exist', () => {
    expect(validateSavedConnectionTest({ connectionTest: 'GET /health' })).toBe('The connection test settings must be an object.');
    expect(validateSavedConnectionTest({ connectionTest: [] })).toBe('The connection test settings must be an object.');
    expect(validateSavedConnectionTest({ connectionTest: null })).toBe('The connection test settings must be an object.');
    expect(validateSavedConnectionTest({ connectionTest: { ...settings, timeoutMs: 600_000 } })).toBe('Unknown connection test setting "timeoutMs".');
  });

  it.each([
    ['a test endpoint that is a full address', { testEndpoint: 'https://evil.example.com/x' }],
    ['a method that is not allowed', { method: 'DELETE' }],
    ['an expected status that is not a success status', { expectedStatusCodes: [404] }],
    ['a body without POST', { body: '{"a":1}' }],
    ['a header CCB sets itself', { headers: { Host: 'evil.example.com' } }],
  ])('refuses %s, in the test\'s own words', (_label, change) => {
    expect(validateSavedConnectionTest({ baseUrl: 'https://api.provider.com', connectionTest: { ...settings, ...change } })).toMatch(/^The connection test settings are not valid: /);
  });

  it('refuses a custom header that would clash with the saved authentication method\'s own header — the clash the test would refuse too', () => {
    const clash = { ...settings, headers: { 'x-token': 'other' } };
    expect(validateSavedConnectionTest({ baseUrl: 'https://api.provider.com', authType: 'api_key', apiKeyHeader: 'X-Token', connectionTest: clash })).toMatch(/already set by the authentication method/);
    expect(validateSavedConnectionTest({ baseUrl: 'https://api.provider.com', authType: 'bearer', connectionTest: { ...settings, headers: { Authorization: 'Bearer x' } } })).toMatch(/already set by the authentication method/);
    // with no authentication saved, the same header is simply the person's own
    expect(validateSavedConnectionTest({ baseUrl: 'https://api.provider.com', authType: 'none', connectionTest: clash })).toBeUndefined();
  });

  it('refuses a saved Base URL with a query string once a test endpoint is to be joined below it', () => {
    expect(validateSavedConnectionTest({ baseUrl: 'https://api.provider.com/list?page=1', connectionTest: settings })).toMatch(/query string/);
  });
});
