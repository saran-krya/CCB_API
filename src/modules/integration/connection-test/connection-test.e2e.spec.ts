import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CONNECTION_TEST_CODE, CONNECTION_TEST_LIMITS } from './connection-test.constants';
import { runConnectionTest } from './connection-test.runner';

/**
 * The connection test end to end with REAL sockets: the real runner, the real SSRF guard and the real request code talk to a real HTTP server standing in for a provider.
 *
 * Only two things are scripted. DNS answers with a public address (so the guard validates a public IP, exactly as it would for a real provider), and `http.request` — which the probe calls with
 * that validated IP — is pointed at the local test server. So the guard decides on the address it was shown, the request code runs untouched, and what the "provider" receives is exactly what a real
 * one would. (A connection to this machine is refused by the guard by design, which is why the test cannot simply call localhost.)
 */
jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { lookup } = require('node:dns/promises') as { lookup: jest.Mock };

const mockProvider = { port: 0 };
jest.mock('node:http', () => {
  const actual = jest.requireActual('node:http');
  return {
    ...actual,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    request: (options: any, callback: any) => actual.request({ ...options, host: '127.0.0.1', port: mockProvider.port }, callback),
  };
});

const VALID_KEY = 'valid-key-123';
const GOOD_TOKEN = 'good-token-456';
const SECRET_PROBE = 'sk-live-never-in-a-result-8d41';

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

let server: Server;
const seen: Seen[] = [];
const sockets = new Set<import('node:net').Socket>();

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** A provider with a protected API, a public one, and every way an endpoint can misbehave. */
function provider(req: IncomingMessage, res: ServerResponse, body: string): void {
  const path = (req.url ?? '').split('?')[0];
  const key = req.headers['x-api-key'];
  const authorization = req.headers.authorization;
  switch (path) {
    case '/v1/health':
      return key === VALID_KEY ? json(res, 200, { status: 'ok' }) : json(res, 401, { error: 'invalid api key' });
    case '/v1/bearer':
      return authorization === `Bearer ${GOOD_TOKEN}` ? json(res, 200, { status: 'ok' }) : json(res, 401, { error: 'invalid token' });
    case '/v1/public':
      return json(res, 200, { status: 'ok' });
    // a gateway that only looks for the header: anything at all passes, nothing at all is refused
    case '/v1/presence-only':
      return key !== undefined ? json(res, 200, { status: 'ok' }) : json(res, 401, { error: 'missing api key' });
    // anonymous access is allowed, but a key that is sent is checked
    case '/v1/optional':
      return key === undefined || key === VALID_KEY ? json(res, 200, { status: 'ok' }) : json(res, 401, { error: 'invalid api key' });
    // answers 200 to everything and says in its body whether the key was good
    case '/v1/soft':
      return key === VALID_KEY ? json(res, 200, { success: true }) : json(res, 200, { success: false, error: 'invalid api key' });
    case '/v1/forbidden':
      return json(res, 403, { error: 'forbidden' });
    case '/v1/boom':
      return json(res, 500, { error: `internal error while handling key ${String(key)}` });
    case '/v1/html':
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return void res.end('<!DOCTYPE html><html><head><title>Welcome</title></head><body>Hello</body></html>');
    case '/v1/redirect-internal':
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
      return void res.end();
    case '/v1/redirect-public':
      res.writeHead(301, { location: 'http://api.provider.test/v1/health' });
      return void res.end();
    case '/v1/slow':
      return; // never answers
    case '/v1/big':
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(`{"data":"${'x'.repeat(2 * 1024 * 1024)}"}`);
    case '/v1/echo':
      return req.method === 'POST' && body === '{"probe":true}' && req.headers['content-type'] === 'application/json' ? json(res, 200, { echoed: true }) : json(res, 400, { error: 'bad probe' });
    case '/v1/head-health':
      res.writeHead(key === VALID_KEY ? 200 : 401, { 'content-type': 'application/json' });
      return void res.end();
    default:
      return json(res, 404, { error: 'not found' });
  }
}

const listen = (): Promise<void> =>
  new Promise((resolve) => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { createServer } = jest.requireActual('node:http') as typeof import('node:http');
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
        provider(req, res, body);
      });
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    server.listen(0, '127.0.0.1', () => {
      mockProvider.port = (server.address() as AddressInfo).port;
      resolve();
    });
  });

const BASE = 'http://api.provider.test';
const keyed = (path: string, key = VALID_KEY) => ({ baseUrl: BASE, testEndpoint: path, authType: 'api_key' as const, apiKey: key });
const bearer = (path: string, token = GOOD_TOKEN) => ({ baseUrl: BASE, testEndpoint: path, authType: 'bearer' as const, bearerToken: token });

describe('connection test — real sockets, a stand-in provider', () => {
  beforeAll(listen);
  afterAll(async () => {
    sockets.forEach((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(() => {
    seen.length = 0;
    lookup.mockReset();
    lookup.mockResolvedValue([{ address: '93.184.216.34' }]);
  });

  it('a valid API key is SUCCESS with the credentials verified — the provider saw the key once, then a repeat without it and a repeat with a wrong one', async () => {
    const result = await runConnectionTest(keyed('/v1/health'));

    expect(result).toMatchObject({ reachable: true, code: CONNECTION_TEST_CODE.SUCCESS, statusCode: 200, testedEndpoint: 'GET /v1/health', authentication: 'verified' });
    expect(seen).toHaveLength(3);
    expect(seen[0].headers['x-api-key']).toBe(VALID_KEY);
    // the two repeats run together, so their order on the wire is not fixed: one carries no key at all, the other a clearly labelled wrong one — never the real key
    const repeatedKeys = seen.slice(1).map((request) => request.headers['x-api-key']);
    expect(repeatedKeys).toContain(undefined);
    expect(repeatedKeys.filter((value) => typeof value === 'string')).toEqual([expect.stringMatching(/^ccb-probe-[0-9a-f]{32}$/)]);
    expect(repeatedKeys).not.toContain(VALID_KEY);
    // what a real provider is shown: its own name as the Host, a User-Agent, no Authorization the person did not configure
    expect(seen[0].headers.host).toBe('api.provider.test');
    expect(seen[0].headers['user-agent']).toMatch(/CCB/);
    expect(seen[0].headers.authorization).toBeUndefined();
  });

  it('a random API key is AUTHENTICATION_FAILED — the provider refused it, and that is all that was sent', async () => {
    const result = await runConnectionTest(keyed('/v1/health', 'random-key-that-was-never-issued'));

    expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.AUTHENTICATION_FAILED, statusCode: 401 });
    expect(seen).toHaveLength(1);
  });

  it('a valid bearer token is SUCCESS verified; a random one is AUTHENTICATION_FAILED', async () => {
    await expect(runConnectionTest(bearer('/v1/bearer'))).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS, authentication: 'verified' });
    await expect(runConnectionTest(bearer('/v1/bearer', 'random-token'))).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.AUTHENTICATION_FAILED });
    expect(seen[0].headers.authorization).toBe(`Bearer ${GOOD_TOKEN}`);
  });

  it('a public endpoint that ignores the key is SUCCESS, but the credentials are NOT claimed verified', async () => {
    const result = await runConnectionTest(keyed('/v1/public', 'any-key-at-all'));

    expect(result).toMatchObject({ reachable: true, code: CONNECTION_TEST_CODE.SUCCESS, authentication: 'not_verified' });
    expect(result.message).toMatch(/was not verified/);
    expect(seen).toHaveLength(3);
  });

  it('a gateway that only checks that a key is PRESENT (any value passes) is SUCCESS, but the key is NOT claimed verified', async () => {
    const result = await runConnectionTest(keyed('/v1/presence-only', 'a-random-key-nobody-issued'));

    // the old test (a repeat without the key) would have called this verified: the gateway refuses a request with no key at all
    expect(result).toMatchObject({ reachable: true, code: CONNECTION_TEST_CODE.SUCCESS, authentication: 'not_verified' });
    expect(result.message).toMatch(/does not check the value/);
    expect(result.message).not.toMatch(/accepted the configured/);
    expect(seen).toHaveLength(3);
  });

  it('an endpoint where anonymous access is allowed is not claimed verified either — even though a wrong key would be refused', async () => {
    const result = await runConnectionTest(keyed('/v1/optional'));

    expect(result).toMatchObject({ reachable: true, code: CONNECTION_TEST_CODE.SUCCESS, authentication: 'not_verified' });
    expect(result.message).toMatch(/answers the same without credentials/);
  });

  it('a provider that answers 200 to everything but says so in its body: a good key is verified, a random one is UNEXPECTED_RESPONSE', async () => {
    await expect(runConnectionTest(keyed('/v1/soft'))).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS, authentication: 'verified' });
    const refused = await runConnectionTest(keyed('/v1/soft', 'random-key'));
    expect(refused).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE, statusCode: 200 });
    expect(refused.message).toMatch(/reports an error/);
    expect(JSON.stringify(refused)).not.toContain('invalid api key');
  });

  it('HTTP 403, 404 and 500 are AUTHENTICATION_FAILED, ENDPOINT_NOT_FOUND and UNEXPECTED_RESPONSE', async () => {
    await expect(runConnectionTest(keyed('/v1/forbidden'))).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.AUTHENTICATION_FAILED, statusCode: 403 });
    await expect(runConnectionTest(keyed('/v1/does-not-exist'))).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.ENDPOINT_NOT_FOUND, statusCode: 404 });
    const boom = await runConnectionTest(keyed('/v1/boom'));
    expect(boom).toMatchObject({ code: CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE, statusCode: 500 });
    expect(JSON.stringify(boom)).not.toContain(VALID_KEY);
  });

  it('a web page that answers 200 is not an API', async () => {
    const result = await runConnectionTest({ baseUrl: BASE, testEndpoint: '/v1/html' });

    expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE, statusCode: 200 });
    expect(result.message).toMatch(/web page/);
  });

  it('a redirect to the cloud metadata address is BLOCKED and is NOT followed — the provider is asked once', async () => {
    const result = await runConnectionTest({ baseUrl: BASE, testEndpoint: '/v1/redirect-internal' });

    expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.BLOCKED, statusCode: 302 });
    expect(seen).toHaveLength(1);
  });

  it('a redirect to a public address is reported, with advice, and is NOT followed either', async () => {
    const result = await runConnectionTest({ baseUrl: BASE, testEndpoint: '/v1/redirect-public' });

    expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE, statusCode: 301 });
    expect(seen).toHaveLength(1);
  });

  it.each(['http://localhost:4000', 'http://127.0.0.1:4000', 'http://10.0.0.5', 'http://192.168.1.10', 'http://169.254.169.254', 'http://[::1]'])(
    '%s is BLOCKED and nothing is sent to it',
    async (baseUrl) => {
      const result = await runConnectionTest({ baseUrl, testEndpoint: '/health' });

      expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.BLOCKED });
      expect(seen).toHaveLength(0);
    },
  );

  it('a name that resolves to a private address is BLOCKED (DNS pointing inside cannot be used to get in)', async () => {
    lookup.mockResolvedValue([{ address: '10.0.0.8' }]);

    await expect(runConnectionTest({ baseUrl: 'http://internal.provider.test', testEndpoint: '/v1/health' })).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.BLOCKED });
    expect(seen).toHaveLength(0);
  });

  it('every request is validated against its OWN lookup: a name that resolves inside by the time of the repeat is refused before anything is sent (DNS rebinding)', async () => {
    // First answer: public (validated, and the request goes to exactly that address). The answer after it is private.
    lookup.mockResolvedValueOnce([{ address: '93.184.216.34' }]).mockResolvedValue([{ address: '10.0.0.8' }]);

    const result = await runConnectionTest(keyed('/v1/public', 'k'));

    // the test itself passed on the validated address; both repeats were refused by the guard (each resolves for itself) and never reached the provider
    expect(result).toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS, authentication: 'not_verified' });
    expect(result.message).toMatch(/could not be verified/);
    expect(seen).toHaveLength(1);
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it('a host that does not resolve is HOST_UNREACHABLE', async () => {
    lookup.mockRejectedValue(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }));

    await expect(runConnectionTest({ baseUrl: 'http://no-such-host.provider.test', testEndpoint: '/v1/health' })).resolves.toMatchObject({ code: CONNECTION_TEST_CODE.HOST_UNREACHABLE });
    expect(seen).toHaveLength(0);
  });

  it('a port nothing listens on is CONNECTION_FAILED', async () => {
    const live = mockProvider.port;
    const free = await new Promise<number>((resolve) => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { createServer } = jest.requireActual('node:http') as typeof import('node:http');
      const probe = createServer();
      probe.listen(0, '127.0.0.1', () => {
        const { port } = probe.address() as AddressInfo;
        probe.close(() => resolve(port));
      });
    });
    mockProvider.port = free;
    try {
      await expect(runConnectionTest({ baseUrl: BASE, testEndpoint: '/v1/health' })).resolves.toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.CONNECTION_FAILED });
    } finally {
      mockProvider.port = live;
    }
  });

  it('a provider that never answers is TIMEOUT, at the deadline', async () => {
    const limits = CONNECTION_TEST_LIMITS as { timeoutMs: number };
    const original = limits.timeoutMs;
    limits.timeoutMs = 200;
    try {
      const startedAt = Date.now();
      const result = await runConnectionTest({ baseUrl: BASE, testEndpoint: '/v1/slow' });
      expect(result).toMatchObject({ reachable: false, code: CONNECTION_TEST_CODE.TIMEOUT });
      expect(Date.now() - startedAt).toBeLessThan(2000);
    } finally {
      limits.timeoutMs = original;
    }
  });

  it('a very large answer is cut after its first bytes and is still judged (a JSON API answer is a success)', async () => {
    const result = await runConnectionTest({ baseUrl: BASE, testEndpoint: '/v1/big' });

    expect(result).toMatchObject({ reachable: true, code: CONNECTION_TEST_CODE.SUCCESS, statusCode: 200 });
  });

  it('a POST test sends its body and content type, once, and cannot verify the credentials', async () => {
    const result = await runConnectionTest({ ...keyed('/v1/echo'), method: 'POST', body: '{"probe":true}' });

    expect(result).toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS, authentication: 'not_verified', testedEndpoint: 'POST /v1/echo' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'POST', body: '{"probe":true}' });
    expect(seen[0].headers['content-length']).toBe(String(Buffer.byteLength('{"probe":true}')));
  });

  it('a HEAD test is verified too: the repeats are HEADs, one without the key and one with a wrong one', async () => {
    const result = await runConnectionTest({ ...keyed('/v1/head-health'), method: 'HEAD' });

    expect(result).toMatchObject({ code: CONNECTION_TEST_CODE.SUCCESS, authentication: 'verified' });
    expect(seen.map((request) => request.method)).toEqual(['HEAD', 'HEAD', 'HEAD']);
    expect(seen.slice(1).map((request) => request.headers['x-api-key'])).toContain(undefined);
  });

  it('a wrong credential is different on every test and never derived from the real one', async () => {
    await runConnectionTest(keyed('/v1/health'));
    await runConnectionTest(keyed('/v1/health'));

    const wrongKeys = seen.map((request) => request.headers['x-api-key']).filter((value): value is string => typeof value === 'string' && value.startsWith('ccb-probe-'));
    expect(wrongKeys).toHaveLength(2);
    expect(new Set(wrongKeys).size).toBe(2);
    for (const wrong of wrongKeys) expect(wrong).not.toContain(VALID_KEY);
  });

  it('joins the test endpoint below the Base URL\'s path, and keeps its query string', async () => {
    await runConnectionTest({ baseUrl: `${BASE}/v1`, testEndpoint: '/public?limit=1' });

    expect(seen[0].url).toBe('/v1/public?limit=1');
  });

  it('no secret ever reaches a result, even when the provider echoes it back', async () => {
    const results = [
      await runConnectionTest(keyed('/v1/boom', SECRET_PROBE)),
      await runConnectionTest(keyed('/v1/health', SECRET_PROBE)),
      await runConnectionTest(keyed('/v1/public', SECRET_PROBE)),
    ];

    for (const result of results) expect(JSON.stringify(result)).not.toContain(SECRET_PROBE);
  });
});
