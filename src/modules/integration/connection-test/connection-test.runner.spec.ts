import { Logger } from '@nestjs/common';
import { ProbeRequest, ProbeResponse, SafeTargetError } from '../../../common/utils/connection-test.util';
import { CONNECTION_TEST_CODE, CONNECTION_TEST_LIMITS } from './connection-test.constants';
import { runConnectionTest } from './connection-test.runner';

// The probe is the one network primitive: here it is a test double that behaves like a provider. The SSRF guard itself (real) is covered in connection-test.util.spec.ts and, end to end with real
// sockets, in connection-test.e2e.spec.ts. The guard IS real in this file for the redirect check, whose DNS answers are scripted below.
jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { lookup } = require('node:dns/promises') as { lookup: jest.Mock };

jest.mock('../../../common/utils/connection-test.util', () => ({
  ...jest.requireActual('../../../common/utils/connection-test.util'),
  probeEndpoint: jest.fn(),
}));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { probeEndpoint } = require('../../../common/utils/connection-test.util') as { probeEndpoint: jest.Mock };

const answer = (status: number, extra: { headers?: Record<string, string>; body?: string } = {}): ProbeResponse => ({
  status,
  headers: { 'content-type': 'application/json', ...(extra.headers ?? {}) },
  bodySnippet: extra.body ?? '{"status":"ok"}',
  truncated: false,
});
const html = (status = 200): ProbeResponse => answer(status, { headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<!DOCTYPE html><html><head><title>A site</title></head><body></body></html>' });
const errorWithCode = (code: string, message = code): Error => Object.assign(new Error(message), { code });

/** A provider that enforces an API key: 200 with the right key, 401 without or with another. */
const apiKeyProvider = (header: string, key: string) => async (_url: string, request: ProbeRequest) => (request.headers?.[header] === key ? answer(200) : answer(401));
/** A provider that enforces a bearer token. */
const bearerProvider = (token: string) => async (_url: string, request: ProbeRequest) => (request.headers?.Authorization === `Bearer ${token}` ? answer(200) : answer(401, { body: '{"error":"invalid_token"}' }));
/** A public endpoint: answers 200 whatever it is sent. */
const publicProvider = () => async () => answer(200);

const callsOf = (): Array<{ url: string; request: ProbeRequest }> => probeEndpoint.mock.calls.map(([url, request]) => ({ url, request }));

const BASE = { baseUrl: 'https://api.provider.com', testEndpoint: '/api/v1/health' };
const withKey = (apiKey: string) => ({ ...BASE, authType: 'api_key' as const, apiKey, apiKeyHeader: 'X-API-Key' });
const withBearer = (bearerToken: string) => ({ ...BASE, authType: 'bearer' as const, bearerToken });

describe('runConnectionTest', () => {
  beforeEach(() => {
    probeEndpoint.mockReset();
    lookup.mockReset();
  });

  describe('a provider that enforces authentication', () => {
    it('API key: a valid key → SUCCESS, and the credentials are verified (the same request without them is refused)', async () => {
      probeEndpoint.mockImplementation(apiKeyProvider('X-API-Key', 'valid-key-123'));

      const result = await runConnectionTest(withKey('valid-key-123'));

      expect(result).toMatchObject({ reachable: true, code: CONNECTION_TEST_CODE.SUCCESS, statusCode: 200, testedEndpoint: 'GET /api/v1/health', authentication: 'verified' });
      expect(result.message).toMatch(/accepted the configured API key/);
      expect(result.message).toMatch(/refused without it and with a wrong one/);
      const [authenticated, without, wrong] = callsOf();
      expect(authenticated.url).toBe('https://api.provider.com/api/v1/health');
      expect(authenticated.request.headers).toMatchObject({ 'X-API-Key': 'valid-key-123' });
      // the first repeat proves the endpoint requires a key: it carries no credential at all
      expect(without.request.headers).not.toHaveProperty('X-API-Key');
      expect(JSON.stringify(without.request.headers)).not.toContain('valid-key-123');
      // the second proves it checks the value: a random, labelled key in the same header — never the real one
      expect(wrong.request.headers?.['X-API-Key']).toMatch(/^ccb-probe-[0-9a-f]{32}$/);
      expect(JSON.stringify(wrong.request.headers)).not.toContain('valid-key-123');
    });

    it('API key: a random key → AUTHENTICATION_FAILED, never a success', async () => {
      probeEndpoint.mockImplementation(apiKeyProvider('X-API-Key', 'valid-key-123'));

      const result = await runConnectionTest(withKey('totally-random-key'));

      expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.AUTHENTICATION_FAILED, statusCode: 401, authentication: 'not_verified' });
      expect(result.message).toMatch(/rejected the configured API key/);
      expect(callsOf()).toHaveLength(1);
    });

    it('Bearer token: a valid token → SUCCESS, verified', async () => {
      probeEndpoint.mockImplementation(bearerProvider('good-token'));

      const result = await runConnectionTest(withBearer('good-token'));

      expect(result).toMatchObject({ reachable: true, code: CONNECTION_TEST_CODE.SUCCESS, authentication: 'verified' });
      expect(callsOf()[0].request.headers).toMatchObject({ Authorization: 'Bearer good-token' });
      expect(callsOf()[1].request.headers).not.toHaveProperty('Authorization');
      expect(callsOf()[2].request.headers?.Authorization).toMatch(/^Bearer ccb-probe-[0-9a-f]{32}$/);
    });

    it('Bearer token: a random, invalid or expired token → AUTHENTICATION_FAILED', async () => {
      probeEndpoint.mockImplementation(bearerProvider('good-token'));

      for (const token of ['random-token', 'expired-token', 'eyJhbGciOiJIUzI1NiJ9.e30.invalid']) {
        const result = await runConnectionTest(withBearer(token));
        expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.AUTHENTICATION_FAILED });
        expect(result.message).toMatch(/access token/);
      }
    });

    it('Basic: valid credentials → SUCCESS verified; wrong ones → AUTHENTICATION_FAILED', async () => {
      const expected = `Basic ${Buffer.from('admin:pw').toString('base64')}`;
      probeEndpoint.mockImplementation(async (_url: string, request: ProbeRequest) => (request.headers?.Authorization === expected ? answer(200) : answer(401)));

      await expect(runConnectionTest({ ...BASE, authType: 'basic', basicUsername: 'admin', basicPassword: 'pw' })).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS, authentication: 'verified' });
      await expect(runConnectionTest({ ...BASE, authType: 'basic', basicUsername: 'admin', basicPassword: 'wrong' })).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.AUTHENTICATION_FAILED });
    });

    it('Basic: the deliberately wrong credential uses a random user name too — a wrong password for the REAL user name could count against that account', async () => {
      probeEndpoint.mockResolvedValue(answer(200));

      await runConnectionTest({ ...BASE, authType: 'basic', basicUsername: 'admin', basicPassword: 'pw' });

      const wrong = callsOf()[2].request.headers?.Authorization ?? '';
      const [user, password] = Buffer.from(wrong.replace('Basic ', ''), 'base64').toString('utf8').split(':');
      expect(user).toMatch(/^ccb-probe-/);
      expect(password).toMatch(/^ccb-probe-/);
      expect(user).not.toBe('admin');
    });

    it('Basic: an empty password is allowed (some providers take the key as the user name) and is sent as "user:"', async () => {
      probeEndpoint.mockResolvedValue(answer(200));

      await expect(runConnectionTest({ ...BASE, authType: 'basic', basicUsername: 'key-as-user', basicPassword: '' })).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS });
      expect(callsOf()[0].request.headers).toMatchObject({ Authorization: `Basic ${Buffer.from('key-as-user:').toString('base64')}` });
    });

    it('Custom header name: the key goes in the header that was configured', async () => {
      probeEndpoint.mockImplementation(apiKeyProvider('X-Acme-Token', 'k1'));

      await expect(runConnectionTest({ ...BASE, authType: 'api_key', apiKey: 'k1', apiKeyHeader: 'X-Acme-Token' })).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS, authentication: 'verified' });
    });

    it('HTTP 401 and HTTP 403 are both AUTHENTICATION_FAILED, with the status', async () => {
      for (const status of [401, 403]) {
        probeEndpoint.mockResolvedValue(answer(status));
        await expect(runConnectionTest(withKey('k'))).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.AUTHENTICATION_FAILED, statusCode: status });
      }
    });

    it('an endpoint that wants credentials when none are configured says so (and is not a success)', async () => {
      probeEndpoint.mockResolvedValue(answer(401));

      const result = await runConnectionTest(BASE);

      expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.AUTHENTICATION_FAILED, authentication: 'not_applicable' });
      expect(result.message).toMatch(/none is configured/i);
    });

    it('a 403 with nothing configured says the endpoint refused access — not that it "requires authentication"', async () => {
      probeEndpoint.mockResolvedValue(answer(403));

      const result = await runConnectionTest(BASE);

      expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.AUTHENTICATION_FAILED, statusCode: 403, authentication: 'not_applicable' });
      expect(result.message).toMatch(/refused access/);
      expect(result.message).not.toMatch(/requires authentication/);
    });
  });

  describe('a public endpoint that ignores credentials — authentication is NOT claimed', () => {
    it.each([
      ['API key', withKey('any-key-at-all')],
      ['bearer token', withBearer('any-token-at-all')],
    ])('%s: SUCCESS for the endpoint, but authentication is not_verified and the message does not claim otherwise', async (_label, input) => {
      probeEndpoint.mockImplementation(publicProvider());

      const result = await runConnectionTest(input);

      expect(result).toMatchObject({ reachable: true, code: CONNECTION_TEST_CODE.SUCCESS, authentication: 'not_verified' });
      expect(result.message).toMatch(/answers the same without credentials/);
      expect(result.message).toMatch(/was not verified/);
      expect(result.message).not.toMatch(/accepted/i);
      expect(callsOf()).toHaveLength(3);
    });

    it('is not_verified when a repeat fails, or is answered with anything other than a refusal', async () => {
      probeEndpoint.mockResolvedValueOnce(answer(200)).mockRejectedValueOnce(errorWithCode('ECONNRESET')).mockResolvedValueOnce(answer(401));
      const failed = await runConnectionTest(withKey('k'));
      expect(failed).toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS, authentication: 'not_verified' });
      expect(failed.message).toMatch(/could not be verified/);

      for (const status of [404, 429, 500, 200]) {
        probeEndpoint.mockReset();
        probeEndpoint.mockResolvedValueOnce(answer(200)).mockResolvedValueOnce(answer(status)).mockResolvedValueOnce(answer(401));
        await expect(runConnectionTest(withKey('k'))).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS, authentication: 'not_verified' });
      }
    });

    it('is verified when both repeats are refused — with 403 as well as with 401', async () => {
      probeEndpoint.mockResolvedValueOnce(answer(200)).mockResolvedValueOnce(answer(403)).mockResolvedValueOnce(answer(401));
      await expect(runConnectionTest(withKey('k'))).resolves.toMatchObject({ authentication: 'verified' });
    });

    it('a gateway that only checks that a key is PRESENT is not verified: it refuses no key, but answers a wrong one like the real one', async () => {
      probeEndpoint.mockResolvedValueOnce(answer(200)).mockResolvedValueOnce(answer(401)).mockResolvedValueOnce(answer(200));

      const result = await runConnectionTest(withKey('k'));

      expect(result).toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS, authentication: 'not_verified' });
      expect(result.message).toMatch(/does not check the value/);
      expect(result.message).not.toMatch(/accepted the configured/);
    });

    it('an endpoint that allows anonymous access is not verified, whatever a wrong key gets', async () => {
      probeEndpoint.mockResolvedValueOnce(answer(200)).mockResolvedValueOnce(answer(200)).mockResolvedValueOnce(answer(401));

      const result = await runConnectionTest(withKey('k'));

      expect(result).toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS, authentication: 'not_verified' });
      expect(result.message).toMatch(/answers the same without credentials/);
    });

    it('says which answers it got when they show nothing either way', async () => {
      probeEndpoint.mockResolvedValueOnce(answer(200)).mockResolvedValueOnce(answer(401)).mockResolvedValueOnce(answer(400));

      const result = await runConnectionTest(withKey('k'));

      expect(result).toMatchObject({ authentication: 'not_verified' });
      expect(result.message).toMatch(/HTTP 401/);
      expect(result.message).toMatch(/HTTP 400/);
    });

    it('counts an answer that says in its own body that the key was bad as a refusal', async () => {
      const soft = answer(200, { body: '{"success":false,"error":"invalid api key"}' });
      probeEndpoint.mockResolvedValueOnce(answer(200)).mockResolvedValueOnce(soft).mockResolvedValueOnce(soft);

      const result = await runConnectionTest(withKey('k'));

      expect(result).toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS, authentication: 'verified' });
      expect(JSON.stringify(result)).not.toContain('invalid api key');
    });

    it('never claims verified without having made both repeats: with no time left of the total they are not started', async () => {
      probeEndpoint.mockResolvedValue(answer(200));
      const now = jest.spyOn(Date, 'now');
      now.mockReturnValueOnce(0).mockReturnValue(14_500);
      try {
        const result = await runConnectionTest(withKey('k'));
        expect(result).toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS, authentication: 'not_verified' });
        expect(result.message).toMatch(/could not be verified/);
        expect(callsOf()).toHaveLength(1);
      } finally {
        now.mockRestore();
      }
    });

    it('the repeats get what is left of the total, never more than their own limit', async () => {
      probeEndpoint.mockResolvedValue(answer(200));
      const now = jest.spyOn(Date, 'now');
      now.mockReturnValueOnce(0).mockReturnValue(11_000);
      try {
        await runConnectionTest(withKey('k'));
        expect(callsOf()[1].request.timeoutMs).toBe(4_000);
        expect(callsOf()[2].request.timeoutMs).toBe(4_000);
      } finally {
        now.mockRestore();
      }
    });

    it('no authentication configured: SUCCESS, authentication not_applicable, and no second request', async () => {
      probeEndpoint.mockResolvedValue(answer(200));

      const result = await runConnectionTest(BASE);

      expect(result).toMatchObject({ reachable: true, code: CONNECTION_TEST_CODE.SUCCESS, authentication: 'not_applicable' });
      expect(result.message).toMatch(/No authentication is configured/);
      expect(callsOf()).toHaveLength(1);
    });
  });

  describe('what is not an API: addresses that merely answer', () => {
    it('a video page address with a test endpoint is INVALID_URL — nothing is sent', async () => {
      const result = await runConnectionTest({ baseUrl: 'https://www.youtube.com/watch?v=Dhnhjaw_jqQ', testEndpoint: '/api/v1/health' });

      expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.INVALID_URL, latencyMs: 0 });
      expect(probeEndpoint).not.toHaveBeenCalled();
    });

    it('a video page address with no test endpoint is called as it is — and fails, because what answers is a web page, not an API (no list of sites is involved)', async () => {
      probeEndpoint.mockResolvedValue(html(200));

      const result = await runConnectionTest({ baseUrl: 'https://www.youtube.com/watch?v=Dhnhjaw_jqQ' });

      expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE, statusCode: 200 });
      expect(result.message).toMatch(/web page/);
      expect(callsOf()[0].url).toBe('https://www.youtube.com/watch?v=Dhnhjaw_jqQ');
    });

    it('the same video address with a random API key and no endpoint is still a failure, not a success', async () => {
      probeEndpoint.mockResolvedValue(html(200));

      await expect(runConnectionTest({ baseUrl: 'https://www.youtube.com/watch?v=Dhnhjaw_jqQ', authType: 'api_key', apiKey: 'random-key' })).resolves.toMatchObject({ reachable: false });
    });

    it('an ordinary website with the configured endpoint absent is ENDPOINT_NOT_FOUND', async () => {
      probeEndpoint.mockResolvedValue(html(404));

      await expect(runConnectionTest({ baseUrl: 'https://www.example.com', testEndpoint: '/api/v1/health' })).resolves.toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.ENDPOINT_NOT_FOUND, statusCode: 404 });
    });

    it('a website that answers 200 for every path is still not an API: UNEXPECTED_RESPONSE (a web page)', async () => {
      probeEndpoint.mockResolvedValue(html(200));

      for (const input of [{ baseUrl: 'https://www.example.com', testEndpoint: '/api/v1/health' }, { baseUrl: 'https://www.example.com' }]) {
        const result = await runConnectionTest(input);
        expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE, statusCode: 200 });
        expect(result.message).toMatch(/web page/i);
      }
    });

    it('recognises a page by the way its body begins even when the content type says plain text or JSON', async () => {
      for (const type of ['text/plain', 'application/json']) {
        probeEndpoint.mockResolvedValue(answer(200, { headers: { 'content-type': type }, body: '  \n<html lang="en"><body>Welcome</body></html>' }));
        await expect(runConnectionTest(BASE)).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE });
      }
    });

    it('a body that is not markup is an API answer however the server labels it (a health "OK" is often sent as text/html)', async () => {
      for (const body of ['OK', '{"status":"ok"}', 'healthy', '']) {
        probeEndpoint.mockResolvedValue(answer(200, { headers: { 'content-type': 'text/html; charset=utf-8' }, body }));
        await expect(runConnectionTest(BASE)).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS });
      }
    });

    it('markup declared as a page is a page, but an XML document is not', async () => {
      probeEndpoint.mockResolvedValue(answer(200, { headers: { 'content-type': 'text/html' }, body: '<div>Welcome</div>' }));
      await expect(runConnectionTest(BASE)).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE });
      probeEndpoint.mockResolvedValue(answer(200, { headers: { 'content-type': 'text/html' }, body: '<?xml version="1.0"?><status>ok</status>' }));
      await expect(runConnectionTest(BASE)).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS });
    });

    it.each([
      ['success: false', '{"success":false,"error":"Invalid API key"}'],
      ['ok: false', '{"ok":false}'],
      ['an error status word', '{"status":"error","message":"nope"}'],
      ['a numeric error status', '{"status":401,"message":"Unauthorized"}'],
      ['a filled error object', '{"error":{"code":"E1","message":"bad key"}}'],
      ['a filled errors list', '{"data":null,"errors":[{"message":"bad key"}]}'],
    ])('a 200 whose body reports %s is UNEXPECTED_RESPONSE, and the provider\'s words stay out of the result', async (_label, body) => {
      probeEndpoint.mockResolvedValue(answer(200, { body }));

      const result = await runConnectionTest(BASE);

      expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE, statusCode: 200 });
      expect(result.message).toMatch(/reports an error/);
      expect(result.message).not.toMatch(/Invalid API key|bad key|nope|Unauthorized/);
    });

    it.each([
      ['a healthy answer', '{"status":"ok","error":null}'],
      ['empty error fields', '{"error":"","errors":[],"ok":true}'],
      ['success: true', '{"success":true}'],
      ['a list', '[{"error":"x"}]'],
      ['text', 'error: this is plain text'],
    ])('a 200 with %s is still a success (the error check is conservative)', async (_label, body) => {
      probeEndpoint.mockResolvedValue(answer(200, { body }));
      await expect(runConnectionTest(BASE)).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS });
    });

    it('does not judge an answer it only has the start of', async () => {
      probeEndpoint.mockResolvedValue({ ...answer(200, { body: '{"success":false,"data":"' }), truncated: true });
      await expect(runConnectionTest(BASE)).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS });
    });

    it('accepts the plain or empty 200 a health endpoint typically answers with', async () => {
      probeEndpoint.mockResolvedValue(answer(200, { headers: { 'content-type': 'text/plain' }, body: 'OK' }));
      await expect(runConnectionTest(BASE)).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS });
      probeEndpoint.mockResolvedValue(answer(200, { headers: {}, body: '' }));
      await expect(runConnectionTest(BASE)).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS });
    });

    it('treats a HEAD answer with an HTML content type as a page too', async () => {
      probeEndpoint.mockResolvedValue({ status: 200, headers: { 'content-type': 'text/html' }, bodySnippet: '', truncated: false });

      await expect(runConnectionTest({ ...BASE, method: 'HEAD' })).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE });
    });
  });

  describe('configuration that cannot be tested', () => {
    it.each(['', 'not-a-valid-url', 'ftp://example.com', 'file:///etc/passwd'])('Base URL %j → INVALID_URL, nothing is sent', async (baseUrl) => {
      await expect(runConnectionTest({ baseUrl })).resolves.toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.INVALID_URL });
      expect(probeEndpoint).not.toHaveBeenCalled();
    });

    it('a malformed test endpoint → INVALID_ENDPOINT, nothing is sent', async () => {
      await expect(runConnectionTest({ ...BASE, testEndpoint: 'https://other.example.com/x' })).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.INVALID_ENDPOINT });
      await expect(runConnectionTest({ ...BASE, testEndpoint: '/../admin' })).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.INVALID_ENDPOINT });
      expect(probeEndpoint).not.toHaveBeenCalled();
    });

    it('a missing API key / token / user name → CONFIGURATION_ERROR, nothing is sent (no default or dummy credential is ever used)', async () => {
      for (const input of [
        { ...BASE, authType: 'api_key' as const },
        { ...BASE, authType: 'api_key' as const, apiKey: '  ' },
        { ...BASE, authType: 'bearer' as const },
        { ...BASE, authType: 'basic' as const, basicPassword: 'pw' },
      ]) {
        await expect(runConnectionTest(input)).resolves.toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
      }
      expect(probeEndpoint).not.toHaveBeenCalled();
    });

    it('an expected status that is not a success status (a redirect, a refusal, a failure) can never be waited for → CONFIGURATION_ERROR, nothing is sent', async () => {
      for (const expectedStatusCodes of [[301], [401], [403], [404], [500], [200, 599], [199]]) {
        await expect(runConnectionTest({ ...BASE, expectedStatusCodes })).resolves.toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
      }
      expect(probeEndpoint).not.toHaveBeenCalled();
    });
  });

  describe('what the provider answered', () => {
    it('404 → ENDPOINT_NOT_FOUND', async () => {
      probeEndpoint.mockResolvedValue(answer(404));
      await expect(runConnectionTest(BASE)).resolves.toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.ENDPOINT_NOT_FOUND, statusCode: 404 });
    });

    it('405 → METHOD_NOT_ALLOWED, naming the method', async () => {
      probeEndpoint.mockResolvedValue(answer(405));
      const result = await runConnectionTest({ ...BASE, method: 'POST' });
      expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.METHOD_NOT_ALLOWED, statusCode: 405 });
      expect(result.message).toMatch(/POST/);
    });

    it.each([
      [500, /server error/],
      [503, /server error/],
      [429, /limiting requests/],
      [400, /not one of the expected status codes \(200\)/],
      [204, /not one of the expected status codes \(200\)/],
    ])('HTTP %i → UNEXPECTED_RESPONSE', async (status, message) => {
      probeEndpoint.mockResolvedValue(answer(status));
      const result = await runConnectionTest(BASE);
      expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE, statusCode: status });
      expect(result.message).toMatch(message);
    });

    it('only the statuses the person expects are a success', async () => {
      probeEndpoint.mockResolvedValue(answer(204, { body: '' }));
      await expect(runConnectionTest({ ...BASE, expectedStatusCodes: [200, 204] })).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS, statusCode: 204 });
      await expect(runConnectionTest({ ...BASE, expectedStatusCodes: [200] })).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE });
    });

    it('measures how long the provider took', async () => {
      probeEndpoint.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return answer(200);
      });
      const result = await runConnectionTest(BASE);
      expect(result.latencyMs).toBeGreaterThanOrEqual(20);
    });
  });

  describe('POST and HEAD', () => {
    it('a POST test sends the body, is never repeated, and so cannot verify the credentials', async () => {
      probeEndpoint.mockResolvedValue(answer(200));

      const result = await runConnectionTest({ ...withKey('k'), method: 'POST', body: '{"probe":true}' });

      expect(result).toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS, authentication: 'not_verified', testedEndpoint: 'POST /api/v1/health' });
      expect(result.message).toMatch(/POST test is never repeated/);
      expect(callsOf()).toHaveLength(1);
      expect(callsOf()[0].request).toMatchObject({ method: 'POST', body: '{"probe":true}', headers: expect.objectContaining({ 'Content-Type': 'application/json', 'X-API-Key': 'k' }) });
    });

    it('a HEAD test can be verified (the repeat is a HEAD too)', async () => {
      probeEndpoint.mockImplementation(async (_url: string, request: ProbeRequest) => ({ status: request.headers?.['X-API-Key'] === 'k' ? 200 : 401, headers: {}, bodySnippet: '', truncated: false }));

      await expect(runConnectionTest({ ...withKey('k'), method: 'HEAD' })).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS, authentication: 'verified' });
      expect(callsOf().map((call) => call.request.method)).toEqual(['HEAD', 'HEAD', 'HEAD']);
    });
  });

  describe('network failures', () => {
    it('no answer in time → TIMEOUT', async () => {
      probeEndpoint.mockRejectedValue(Object.assign(new Error('timeout'), { name: 'AbortError' }));
      const result = await runConnectionTest(BASE);
      expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.TIMEOUT });
      expect(result.message).toMatch(/did not respond within 10 seconds/);
    });

    it.each(['ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH'])('%s → HOST_UNREACHABLE', async (code) => {
      probeEndpoint.mockRejectedValue(errorWithCode(code));
      await expect(runConnectionTest(BASE)).resolves.toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.HOST_UNREACHABLE });
    });

    it('a name that does not resolve (the guard\'s own refusal) → HOST_UNREACHABLE', async () => {
      probeEndpoint.mockRejectedValue(new SafeTargetError('UNRESOLVED', 'This address could not be resolved.'));
      await expect(runConnectionTest(BASE)).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.HOST_UNREACHABLE });
    });

    it.each(['ECONNREFUSED', 'ECONNRESET', 'EPIPE'])('%s → CONNECTION_FAILED', async (code) => {
      probeEndpoint.mockRejectedValue(errorWithCode(code));
      await expect(runConnectionTest(BASE)).resolves.toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.CONNECTION_FAILED });
    });

    it.each(['CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_SIGNATURE_FAILURE'])(
      'the certificate failure %s → TLS_ERROR, said as a certificate problem',
      async (code) => {
        probeEndpoint.mockRejectedValue(errorWithCode(code, 'certificate details that must not be echoed: CN=secret.internal'));
        const result = await runConnectionTest(BASE);
        expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.TLS_ERROR });
        expect(result.message).toMatch(/certificate could not be verified/);
        expect(result.message).toMatch(/never switched off/);
        expect(result.message).not.toContain('secret.internal');
      },
    );

    it.each(['ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_SSL_PROTOCOL_ERROR', 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION', 'EPROTO', 'ERR_TLS_HANDSHAKE_TIMEOUT'])(
      'the handshake failure %s → TLS_ERROR, said as a connection problem — not as a certificate problem it is not',
      async (code) => {
        probeEndpoint.mockRejectedValue(errorWithCode(code, 'handshake details that must not be echoed: CN=secret.internal'));
        const result = await runConnectionTest(BASE);
        expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.TLS_ERROR });
        expect(result.message).toMatch(/secure \(TLS\) connection could not be established/);
        expect(result.message).not.toMatch(/certificate/);
        expect(result.message).not.toContain('secret.internal');
      },
    );

    it('a header that cannot be sent → CONFIGURATION_ERROR', async () => {
      probeEndpoint.mockRejectedValue(errorWithCode('ERR_INVALID_CHAR'));
      await expect(runConnectionTest(BASE)).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR });
    });

    it('anything unexpected → CONNECTION_FAILED, and nothing is ever thrown out of the test', async () => {
      for (const failure of [new Error('boom'), 'a string', null, undefined, { code: 42 }]) {
        probeEndpoint.mockRejectedValue(failure);
        await expect(runConnectionTest(BASE)).resolves.toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.CONNECTION_FAILED });
      }
    });
  });

  describe('addresses this server never connects to', () => {
    it.each([
      ['localhost', 'http://localhost:4000'],
      ['a loopback address', 'http://127.0.0.1:8080'],
      ['a private address', 'http://192.168.1.10'],
      ['the cloud metadata address', 'http://169.254.169.254'],
    ])('%s → BLOCKED (the guard refused it before any request)', async (_label, baseUrl) => {
      probeEndpoint.mockRejectedValue(new SafeTargetError('BLOCKED', 'This address is not reachable from here.'));
      const result = await runConnectionTest({ baseUrl, testEndpoint: '/health' });
      expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.BLOCKED });
      expect(result.message).toMatch(/not reachable from here/);
    });
  });

  describe('redirects are never followed — and one that points inside is reported as blocked', () => {
    it('a redirect to the cloud metadata address → BLOCKED, after ONE request', async () => {
      probeEndpoint.mockResolvedValue(answer(302, { headers: { location: 'http://169.254.169.254/latest/meta-data/' }, body: '' }));

      const result = await runConnectionTest(BASE);

      expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.BLOCKED, statusCode: 302 });
      expect(result.message).toMatch(/not followed/);
      expect(callsOf()).toHaveLength(1);
    });

    it('a redirect to a private address, a loopback address or a name that resolves to one → BLOCKED', async () => {
      // only the rebinding name resolves inside; the provider's own host is public
      lookup.mockImplementation(async (host: string) => (host === 'rebinding.example.com' ? [{ address: '10.0.0.8' }] : [{ address: '93.184.216.34' }]));
      for (const location of ['http://10.0.0.8/admin', 'http://127.0.0.1:9200/', '/relative/../../x', 'https://rebinding.example.com/admin']) {
        probeEndpoint.mockReset();
        probeEndpoint.mockResolvedValue(answer(301, { headers: { location }, body: '' }));
        const result = await runConnectionTest({ baseUrl: 'https://api.provider.com', testEndpoint: '/health' });
        // a relative Location stays on the (public) provider: reported, but not as blocked
        expect(result.code).toBe(location.startsWith('/') ? CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE : CONNECTION_TEST_CODE.BLOCKED);
        expect(probeEndpoint).toHaveBeenCalledTimes(1);
      }
    });

    it('a redirect to a public address is UNEXPECTED_RESPONSE with advice, and is not followed', async () => {
      lookup.mockResolvedValue([{ address: '93.184.216.34' }]);
      probeEndpoint.mockResolvedValue(answer(301, { headers: { location: 'https://api.provider.com/v2/health' }, body: '' }));

      const result = await runConnectionTest(BASE);

      expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE, statusCode: 301 });
      expect(result.message).toMatch(/Redirects are not followed/);
      expect(callsOf()).toHaveLength(1);
    });

    it('a redirect whose target cannot be looked up in time is still reported at once — the look only words the result, it never holds the test up', async () => {
      lookup.mockImplementation((host: string) => (host === 'slow.example.com' ? new Promise(() => undefined) : Promise.resolve([{ address: '93.184.216.34' }])));
      probeEndpoint.mockResolvedValue(answer(302, { headers: { location: 'https://slow.example.com/x' }, body: '' }));

      const startedAt = Date.now();
      const result = await runConnectionTest(BASE);

      expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE, statusCode: 302 });
      expect(Date.now() - startedAt).toBeLessThan(CONNECTION_TEST_LIMITS.redirectCheckTimeoutMs + 2_000);
    }, 20_000);

    it('a redirect without a usable Location is UNEXPECTED_RESPONSE', async () => {
      probeEndpoint.mockResolvedValue(answer(302, { body: '' }));
      await expect(runConnectionTest(BASE)).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE });
      probeEndpoint.mockResolvedValue(answer(302, { headers: { location: 'http://[bad' }, body: '' }));
      await expect(runConnectionTest(BASE)).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE });
    });
  });

  describe('credentials never leave the test — not in the result, not in a log', () => {
    const SECRETS = ['sk-live-SECRET-KEY-9f3a', 'bearer-SECRET-TOKEN-71cc', 'basic-SECRET-PASSWORD-55bd'];
    const everyScenario: Array<[string, Parameters<typeof runConnectionTest>[0], () => void]> = [
      ['a success', { ...BASE, authType: 'api_key', apiKey: SECRETS[0] }, () => probeEndpoint.mockResolvedValueOnce(answer(200)).mockResolvedValueOnce(answer(401)).mockResolvedValueOnce(answer(401))],
      ['a public endpoint', { ...BASE, authType: 'bearer', bearerToken: SECRETS[1] }, () => probeEndpoint.mockResolvedValue(answer(200))],
      ['a refusal', { ...BASE, authType: 'basic', basicUsername: 'admin', basicPassword: SECRETS[2] }, () => probeEndpoint.mockResolvedValue(answer(401, { body: `{"error":"bad credentials ${SECRETS[2]}"}` }))],
      ['a server error whose body echoes the key', { ...BASE, authType: 'api_key', apiKey: SECRETS[0] }, () => probeEndpoint.mockResolvedValue(answer(500, { body: `internal error for key ${SECRETS[0]}` }))],
      ['a network error that quotes the request', { ...BASE, authType: 'bearer', bearerToken: SECRETS[1] }, () => probeEndpoint.mockRejectedValue(new Error(`connect ECONNREFUSED 1.2.3.4:443 Authorization: Bearer ${SECRETS[1]}`))],
      ['a TLS error that quotes the request', { ...BASE, authType: 'api_key', apiKey: SECRETS[0] }, () => probeEndpoint.mockRejectedValue(errorWithCode('CERT_HAS_EXPIRED', `X-API-Key: ${SECRETS[0]}`))],
      ['a page whose body echoes the key', { ...BASE, authType: 'api_key', apiKey: SECRETS[0] }, () => probeEndpoint.mockResolvedValue(answer(200, { headers: { 'content-type': 'text/html' }, body: `<html>${SECRETS[0]}</html>` }))],
      ['a configuration error', { ...BASE, authType: 'bearer', bearerToken: `${SECRETS[1]} with a space` }, () => undefined],
      ['an endpoint carrying a secret in its query string', { baseUrl: 'https://api.provider.com', testEndpoint: `/health?apikey=${SECRETS[0]}`, authType: 'api_key', apiKey: SECRETS[0] }, () => probeEndpoint.mockResolvedValue(answer(404))],
    ];

    it.each(everyScenario)('%s: no secret and no provider body appears in the result', async (_label, input, arrange) => {
      arrange();

      const result = await runConnectionTest(input);

      const serialised = JSON.stringify(result);
      for (const secret of SECRETS) expect(serialised).not.toContain(secret);
      expect(serialised).not.toContain('internal error for key');
      expect(serialised).not.toContain('bad credentials');
      expect(serialised).not.toContain('ECONNREFUSED 1.2.3.4');
      expect(serialised).not.toContain('Authorization');
      expect(serialised).not.toContain('apikey=');
    });

    it('nothing is logged, by the console, by the process streams or by Nest\'s logger', async () => {
      const sinks = [
        jest.spyOn(process.stdout, 'write').mockImplementation(() => true),
        jest.spyOn(process.stderr, 'write').mockImplementation(() => true),
        jest.spyOn(Logger, 'log').mockImplementation(),
        jest.spyOn(Logger, 'warn').mockImplementation(),
        jest.spyOn(Logger, 'error').mockImplementation(),
        jest.spyOn(Logger, 'debug').mockImplementation(),
        jest.spyOn(Logger, 'verbose').mockImplementation(),
        jest.spyOn(console, 'log').mockImplementation(),
        jest.spyOn(console, 'info').mockImplementation(),
        jest.spyOn(console, 'warn').mockImplementation(),
        jest.spyOn(console, 'error').mockImplementation(),
        jest.spyOn(console, 'debug').mockImplementation(),
        jest.spyOn(Logger.prototype, 'log').mockImplementation(),
        jest.spyOn(Logger.prototype, 'warn').mockImplementation(),
        jest.spyOn(Logger.prototype, 'error').mockImplementation(),
        jest.spyOn(Logger.prototype, 'debug').mockImplementation(),
        jest.spyOn(Logger.prototype, 'verbose').mockImplementation(),
      ];
      try {
        for (const [, input, arrange] of everyScenario) {
          probeEndpoint.mockReset();
          arrange();
          await runConnectionTest(input);
        }
        for (const sink of sinks) expect(sink).not.toHaveBeenCalled();
      } finally {
        sinks.forEach((sink) => sink.mockRestore());
      }
    });

    it('the credentials ARE sent to the provider (so the checks above are meaningful) — and only to it, under their own header', async () => {
      probeEndpoint.mockResolvedValue(answer(200));
      await runConnectionTest({ ...BASE, authType: 'api_key', apiKey: SECRETS[0] });
      expect(callsOf()[0].request.headers).toMatchObject({ 'X-API-Key': SECRETS[0] });
      expect(callsOf()[0].url).not.toContain(SECRETS[0]);
    });
  });

  describe('the result is always coherent', () => {
    it('`reachable` is true exactly when the code is SUCCESS, and every result names a code and carries a message', async () => {
      const scenarios: Array<() => void> = [
        () => probeEndpoint.mockResolvedValue(answer(200)),
        () => probeEndpoint.mockResolvedValue(answer(401)),
        () => probeEndpoint.mockResolvedValue(answer(404)),
        () => probeEndpoint.mockResolvedValue(html(200)),
        () => probeEndpoint.mockRejectedValue(errorWithCode('ECONNREFUSED')),
        () => probeEndpoint.mockRejectedValue(new SafeTargetError('BLOCKED', 'blocked')),
      ];
      for (const arrange of scenarios) {
        probeEndpoint.mockReset();
        arrange();
        const result = await runConnectionTest(withKey('k'));
        expect(result.reachable).toBe(result.code === CONNECTION_TEST_CODE.SUCCESS);
        expect(Object.values(CONNECTION_TEST_CODE)).toContain(result.code);
        expect(result.message.length).toBeGreaterThan(10);
        expect(['verified', 'not_verified', 'not_applicable']).toContain(result.authentication);
        expect(Number.isFinite(result.latencyMs)).toBe(true);
      }
    });
  });
});
