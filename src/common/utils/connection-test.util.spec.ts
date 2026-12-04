import { EventEmitter } from 'node:events';
import { buildAuthHeaders, classifyAddress, probeEndpoint, resolveSafeTarget, safeFetch, safeFetchBytes, SafeTargetError } from './connection-test.util';

jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { lookup } = require('node:dns/promises') as { lookup: jest.Mock };

jest.mock('node:http', () => ({ request: jest.fn() }));
jest.mock('node:https', () => ({ request: jest.fn() }));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { request: httpRequestMock } = require('node:http') as { request: jest.Mock };
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { request: httpsRequestMock } = require('node:https') as { request: jest.Mock };

type FakeResponse = EventEmitter & { statusCode: number; headers: Record<string, string | string[]>; destroy: jest.Mock };
type FakeRequest = EventEmitter & { end: jest.Mock; write: jest.Mock; destroy: jest.Mock; options?: unknown };

/** A minimal fake of Node's ClientRequest / IncomingMessage pair, driven through EventEmitter, so the real `sendPinnedProbe` / `sendPinnedRequest` (built on node:http/https's callback + event API)
 *  can be exercised without a socket. `hang` never answers (the probe's own deadline must end it). */
function fakeRequest(behavior: 'respond' | 'error' | 'hang', opts: { status?: number; body?: string; headers?: Record<string, string | string[]>; error?: Error } = {}) {
  const req = new EventEmitter() as FakeRequest;
  req.end = jest.fn();
  req.write = jest.fn();
  // Real Node: .destroy(error) on a ClientRequest emits 'error' with that error.
  req.destroy = jest.fn((error?: Error) => {
    if (error) req.emit('error', error);
  });
  return (options: unknown, callback?: (res: FakeResponse) => void) => {
    req.options = options;
    queueMicrotask(() => {
      if (behavior === 'error') {
        req.emit('error', opts.error ?? new Error('ECONNREFUSED'));
        return;
      }
      if (behavior === 'hang') return;
      const res = new EventEmitter() as FakeResponse;
      res.statusCode = opts.status ?? 200;
      res.headers = opts.headers ?? {};
      res.destroy = jest.fn();
      callback?.(res);
      queueMicrotask(() => {
        if (opts.body) res.emit('data', Buffer.from(opts.body));
        res.emit('end');
      });
    });
    return req;
  };
}

describe('connection-test.util — the SSRF-guarded network layer', () => {
  beforeEach(() => {
    lookup.mockReset();
    httpRequestMock.mockReset();
    httpsRequestMock.mockReset();
  });

  describe('resolveSafeTarget — the guard (refuses before any request exists)', () => {
    it('refuses a non-http(s) protocol, with a typed reason', async () => {
      await expect(resolveSafeTarget('ftp://example.com/file')).rejects.toMatchObject({ name: 'SafeTargetError', reason: 'UNSUPPORTED_PROTOCOL', message: expect.stringMatching(/http/i) });
      await expect(resolveSafeTarget('file:///etc/passwd')).rejects.toMatchObject({ reason: 'UNSUPPORTED_PROTOCOL' });
    });

    it('refuses an unparseable URL', async () => {
      await expect(resolveSafeTarget('not a url')).rejects.toMatchObject({ reason: 'INVALID_URL' });
    });

    it('refuses "localhost" directly, without a DNS lookup', async () => {
      await expect(resolveSafeTarget('http://localhost:4000/internal')).rejects.toMatchObject({ reason: 'BLOCKED' });
      expect(lookup).not.toHaveBeenCalled();
    });

    it.each(['http://127.0.0.1:8080/', 'http://10.0.0.5/', 'http://192.168.1.1/', 'http://172.16.0.1/', 'http://100.64.0.1/', 'http://0.0.0.0/', 'http://[::1]/', 'http://[fd00::1]/'])(
      'refuses the private or loopback literal %s without needing DNS',
      async (url) => {
        await expect(resolveSafeTarget(url)).rejects.toMatchObject({ reason: 'BLOCKED' });
        expect(lookup).not.toHaveBeenCalled();
      },
    );

    it('refuses the cloud metadata address (169.254.169.254) and every other link-local address', async () => {
      await expect(resolveSafeTarget('http://169.254.169.254/latest/meta-data/')).rejects.toMatchObject({ reason: 'BLOCKED' });
      await expect(resolveSafeTarget('http://169.254.1.1/')).rejects.toMatchObject({ reason: 'BLOCKED' });
    });

    it('refuses the cloud metadata address given as an IPv6-literal URL in its hex-group form', async () => {
      // new URL('http://[::ffff:169.254.169.254]/').hostname normalizes to '[::ffff:a9fe:a9fe]' -- confirms both the bracket-stripping that lets a literal IPv6 URL be recognized as a literal at all
      // (net.isIP rejects the bracketed form outright) and the classifier recognizing the hex-group IPv4-mapped form, not just the dotted-decimal one.
      await expect(resolveSafeTarget('http://[::ffff:169.254.169.254]/')).rejects.toMatchObject({ reason: 'BLOCKED' });
      expect(lookup).not.toHaveBeenCalled();
    });

    it('refuses a hostname whose DNS AAAA record resolves to the same hex-group form', async () => {
      lookup.mockResolvedValue([{ address: '::ffff:a9fe:a9fe' }]);
      await expect(resolveSafeTarget('http://rebinding.example.com/')).rejects.toMatchObject({ reason: 'BLOCKED' });
    });

    // The IPv6 forms that CARRY an IPv4 address are judged by the address inside them, and the ranges that never lead anywhere safe are refused outright — each of these is a way to reach
    // loopback, the metadata service or the internal network through a literal the IPv4 rules alone would not recognise.
    it.each([
      ['::7f00:1', 'IPv4-compatible 127.0.0.1'],
      ['::a9fe:a9fe', 'IPv4-compatible 169.254.169.254'],
      ['64:ff9b::7f00:1', 'NAT64 127.0.0.1'],
      ['64:ff9b::a9fe:a9fe', 'NAT64 169.254.169.254 (cloud metadata)'],
      ['64:ff9b::10.0.0.1', 'NAT64 10.0.0.1, written dotted'],
      ['2002:7f00:1::', '6to4 127.0.0.1'],
      ['2002:a9fe:a9fe::', '6to4 169.254.169.254'],
      ['::ffff:0:7f00:1', 'SIIT 127.0.0.1'],
      ['::ffff:0:a9fe:a9fe', 'SIIT 169.254.169.254'],
      ['fec0::1', 'site-local'],
      ['2001:0:4136:e378:8000:63bf:3fff:fdd2', 'Teredo'],
      ['2001:db8::1', 'documentation range'],
      ['64:ff9b:1::1', 'NAT64 local-use prefix (the IPv4 address inside cannot be told)'],
      ['100::1', 'discard-only range'],
      ['fe80::1', 'link-local'],
      ['ff02::1', 'multicast'],
      ['::', 'unspecified'],
    ])('refuses the IPv6 literal [%s] (%s) without needing DNS', async (literal) => {
      await expect(resolveSafeTarget(`http://[${literal}]/`)).rejects.toMatchObject({ reason: 'BLOCKED' });
      expect(lookup).not.toHaveBeenCalled();
    });

    it.each(['64:ff9b::a9fe:a9fe', '2002:a9fe:a9fe::1', '::ffff:0:a9fe:a9fe', '::a9fe:a9fe'])('refuses a hostname whose AAAA record is the metadata address in the IPv6 form %s', async (address) => {
      lookup.mockResolvedValue([{ address }]);
      await expect(resolveSafeTarget('http://rebinding.example.com/')).rejects.toMatchObject({ reason: 'BLOCKED' });
    });

    it.each([
      ['64:ff9b::5db8:d822', 'NAT64 of the public 93.184.216.34'],
      ['2002:5db8:d822::1', '6to4 of the public 93.184.216.34'],
      ['::ffff:5db8:d822', 'IPv4-mapped public 93.184.216.34'],
      ['2606:2800:220:1:248:1893:25c8:1946', 'an ordinary global address'],
    ])('lets the public IPv6 literal [%s] (%s) through, pinned to that very address', async (literal) => {
      const target = await resolveSafeTarget(`https://[${literal}]/health`);
      expect(new URL(`http://[${target.validatedIp}]/`).hostname).toBe(target.url.hostname);
      expect(lookup).not.toHaveBeenCalled();
    });

    it('classifies a string that is not an IP address as never to be connected to', () => {
      expect(classifyAddress('::ffff:999.1.1.1')).toBe('never');
      expect(classifyAddress('1:2:3:4:5:6:7:8:9')).toBe('never');
      expect(classifyAddress('not-an-ip')).toBe('never');
    });

    it('refuses a hostname that DNS resolves to a private address', async () => {
      lookup.mockResolvedValue([{ address: '10.0.0.5' }]);
      await expect(resolveSafeTarget('http://internal.example.com/')).rejects.toMatchObject({ reason: 'BLOCKED' });
    });

    it('refuses when ANY resolved address is private, even if another entry is public', async () => {
      lookup.mockResolvedValue([{ address: '93.184.216.34' }, { address: '192.168.1.1' }]);
      await expect(resolveSafeTarget('http://mixed.example.com/')).rejects.toMatchObject({ reason: 'BLOCKED' });
    });

    it('says a name that does not resolve could not be resolved — in the guard\'s own wording, which callers match on', async () => {
      lookup.mockRejectedValue(Object.assign(new Error('getaddrinfo ENOTFOUND nope.example.com'), { code: 'ENOTFOUND' }));
      const refusal = await resolveSafeTarget('http://nope.example.com/').catch((error) => error);
      expect(refusal).toBeInstanceOf(SafeTargetError);
      expect(refusal).toMatchObject({ reason: 'UNRESOLVED', message: 'This address could not be resolved.' });
    });

    it('treats an empty DNS answer as unresolved, keeping the guard\'s wording for it', async () => {
      lookup.mockResolvedValue([]);
      await expect(resolveSafeTarget('http://empty.example.com/')).rejects.toMatchObject({ reason: 'UNRESOLVED', message: 'This address is not reachable from here.' });
    });

    it('returns the ONE validated address the connection must be pinned to', async () => {
      lookup.mockResolvedValue([{ address: '93.184.216.34' }, { address: '93.184.216.35' }]);
      const target = await resolveSafeTarget('https://api.example.com/health');
      expect(target.validatedIp).toBe('93.184.216.34');
      expect(target.url.hostname).toBe('api.example.com');
    });
  });

  describe('probeEndpoint', () => {
    beforeEach(() => lookup.mockResolvedValue([{ address: '93.184.216.34' }]));

    it.each(['http://localhost:4000/x', 'http://127.0.0.1/x', 'http://10.1.2.3/x', 'http://169.254.169.254/latest/meta-data/'])('sends nothing to %s', async (url) => {
      await expect(probeEndpoint(url, { method: 'GET' })).rejects.toBeInstanceOf(SafeTargetError);
      expect(httpRequestMock).not.toHaveBeenCalled();
      expect(httpsRequestMock).not.toHaveBeenCalled();
    });

    it('answers what came back: the status, the headers (lower-cased) and the start of the body', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 200, body: '{"ok":true}', headers: { 'Content-Type': 'application/json', 'X-Multi': ['a', 'b'] } }));
      const response = await probeEndpoint('https://api.example.com/health', { method: 'GET' });
      expect(response).toEqual({ status: 200, headers: { 'content-type': 'application/json', 'x-multi': 'a, b' }, bodySnippet: '{"ok":true}', truncated: false });
    });

    it('reports a non-2xx status as the answer it is (it is not an error)', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 404 }));
      await expect(probeEndpoint('https://api.example.com/missing', { method: 'GET' })).resolves.toMatchObject({ status: 404 });
    });

    it('never follows a redirect: a 302 comes back as itself, after ONE request', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 302, headers: { Location: 'http://169.254.169.254/latest/' } }));
      const response = await probeEndpoint('https://api.example.com/', { method: 'GET' });
      expect(response.status).toBe(302);
      expect(response.headers.location).toBe('http://169.254.169.254/latest/');
      expect(httpsRequestMock).toHaveBeenCalledTimes(1);
      expect(httpRequestMock).not.toHaveBeenCalled();
    });

    it('connects to the VALIDATED IP, never the hostname, and carries the real hostname as Host / SNI', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 200 }));
      await probeEndpoint('https://api.example.com/health?x=1', { method: 'GET', headers: { Accept: 'application/json' } });
      const [options] = httpsRequestMock.mock.calls[0];
      expect(options.host).toBe('93.184.216.34');
      expect(options.servername).toBe('api.example.com');
      expect(options.headers).toMatchObject({ Host: 'api.example.com', Accept: 'application/json' });
      expect(options.path).toBe('/health?x=1');
      expect(options.method).toBe('GET');
      // certificates are always validated, and stated so — NODE_TLS_REJECT_UNAUTHORIZED=0 in the process environment must not switch it off for the one request that sends credentials
      expect(options.rejectUnauthorized).toBe(true);
    });

    it('gives no TLS server name for an IP-literal address (an IP is not a server name)', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 200 }));
      await probeEndpoint('https://93.184.216.34/health', { method: 'GET' });
      expect(httpsRequestMock.mock.calls[0][0]).not.toHaveProperty('servername');
    });

    it('uses plain http for an http address', async () => {
      httpRequestMock.mockImplementation(fakeRequest('respond', { status: 200 }));
      await probeEndpoint('http://api.example.com/health', { method: 'GET' });
      expect(httpRequestMock).toHaveBeenCalledTimes(1);
      expect(httpsRequestMock).not.toHaveBeenCalled();
    });

    it('sends a POST body as UTF-8 with its Content-Length', async () => {
      const fake = fakeRequest('respond', { status: 200 });
      httpsRequestMock.mockImplementation(fake);
      await probeEndpoint('https://api.example.com/query', { method: 'POST', body: '{"q":"é"}' });
      const [options] = httpsRequestMock.mock.calls[0];
      expect(options.method).toBe('POST');
      expect(options.headers['Content-Length']).toBe(String(Buffer.byteLength('{"q":"é"}')));
    });

    it('does not read a body for HEAD', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 200, body: 'ignored', headers: { 'content-type': 'text/plain' } }));
      const response = await probeEndpoint('https://api.example.com/health', { method: 'HEAD' });
      expect(response.bodySnippet).toBe('');
      expect(response.headers['content-type']).toBe('text/plain');
    });

    it('keeps only the start of a large body and says it was cut', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 200, body: 'x'.repeat(5000) }));
      const response = await probeEndpoint('https://api.example.com/big', { method: 'GET', maxBodyBytes: 100 });
      expect(response.bodySnippet).toHaveLength(100);
      expect(response.truncated).toBe(true);
    });

    it('gives up at the deadline when the provider never answers', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('hang'));
      await expect(probeEndpoint('https://api.example.com/slow', { method: 'GET', timeoutMs: 30 })).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('counts the name lookup in the deadline too (a resolver that hangs cannot outlast the test)', async () => {
      lookup.mockImplementation(() => new Promise(() => undefined));
      await expect(probeEndpoint('https://api.example.com/slow', { method: 'GET', timeoutMs: 30 })).rejects.toMatchObject({ name: 'AbortError' });
      expect(httpsRequestMock).not.toHaveBeenCalled();
    });

    it('passes a network or TLS error through as Node raised it, so its code can be classified', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('error', { error: Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }) }));
      await expect(probeEndpoint('https://api.example.com/', { method: 'GET' })).rejects.toMatchObject({ code: 'CERT_HAS_EXPIRED' });
    });
  });

  describe('buildAuthHeaders — the one builder the test and the sync adapter share', () => {
    it('applies an API key to the configured header name', () => {
      expect(buildAuthHeaders({ baseUrl: 'https://api.example.com', authType: 'api_key', apiKey: 'secret-1', apiKeyHeader: 'X-Custom-Key' })).toEqual({ 'X-Custom-Key': 'secret-1' });
    });

    it('defaults the API key header name to X-API-Key', () => {
      expect(buildAuthHeaders({ baseUrl: 'https://api.example.com', authType: 'api_key', apiKey: 'secret-1' })).toEqual({ 'X-API-Key': 'secret-1' });
    });

    it('applies a bearer token as an Authorization header', () => {
      expect(buildAuthHeaders({ baseUrl: 'https://api.example.com', authType: 'bearer', bearerToken: 'tok-123' })).toEqual({ Authorization: 'Bearer tok-123' });
    });

    it('applies basic auth as a base64-encoded Authorization header', () => {
      expect(buildAuthHeaders({ baseUrl: 'https://api.example.com', authType: 'basic', basicUsername: 'admin', basicPassword: 'pw' })).toEqual({
        Authorization: `Basic ${Buffer.from('admin:pw').toString('base64')}`,
      });
    });

    it('sends no credential header when the method is "none" (the default)', () => {
      expect(buildAuthHeaders({ baseUrl: 'https://api.example.com' })).toEqual({});
    });
  });

  describe('safeFetch (the sync adapter\'s paginated fetch)', () => {
    beforeEach(() => lookup.mockResolvedValue([{ address: '93.184.216.34' }]));

    it('reads a JSON body through the returned response, capped by a size limit', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 200, body: JSON.stringify({ records: [], nextCursor: null, hasMore: false }) }));
      const response = await safeFetch('https://api.example.com/data');
      expect(response.ok).toBe(true);
      await expect(response.json()).resolves.toEqual({ records: [], nextCursor: null, hasMore: false });
    });

    it('defaults to a GET with no body, connects to the validated IP, and states that certificates are validated', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 200, body: '{}' }));

      await safeFetch('https://api.example.com/data?x=1', { headers: { 'X-Test': 'yes' } });

      const [options] = httpsRequestMock.mock.calls[0];
      expect(options.method).toBe('GET');
      expect(options.host).toBe('93.184.216.34');
      expect(options.servername).toBe('api.example.com');
      expect(options.path).toBe('/data?x=1');
      expect(options.rejectUnauthorized).toBe(true);
      expect(options.headers).toMatchObject({ Host: 'api.example.com', 'X-Test': 'yes' });
      expect(options.headers).not.toHaveProperty('Content-Length');
      expect(httpsRequestMock.mock.results[0].value.write).not.toHaveBeenCalled();
    });

    it('sends a POST body as UTF-8 with its Content-Length, to the validated IP', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 200, body: '{}' }));
      const body = '{"query":"café"}';

      await safeFetch('https://api.example.com/search', { method: 'POST', body, headers: { 'Content-Type': 'application/json' } });

      const [options] = httpsRequestMock.mock.calls[0];
      expect(options.method).toBe('POST');
      expect(options.host).toBe('93.184.216.34');
      expect(options.headers).toMatchObject({ Host: 'api.example.com', 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) });
      const req = httpsRequestMock.mock.results[0].value;
      expect(req.write).toHaveBeenCalledWith(Buffer.from(body, 'utf8'));
      expect(req.end).toHaveBeenCalledTimes(1);
    });

    it('a POST without a body sends none (and no Content-Length of ours)', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 200, body: '{}' }));

      await safeFetch('https://api.example.com/search', { method: 'POST' });

      expect(httpsRequestMock.mock.calls[0][0].headers).not.toHaveProperty('Content-Length');
      expect(httpsRequestMock.mock.results[0].value.write).not.toHaveBeenCalled();
    });

    it('refuses a GET that carries a body — before anything is resolved or sent', async () => {
      await expect(safeFetch('https://api.example.com/data', { body: '{}' })).rejects.toThrow('A GET request carries no body.');
      expect(lookup).not.toHaveBeenCalled();
      expect(httpsRequestMock).not.toHaveBeenCalled();
    });

    it('uses plain http, with no TLS options, for an http address', async () => {
      httpRequestMock.mockImplementation(fakeRequest('respond', { status: 200, body: '{}' }));

      await safeFetch('http://api.example.com/data', { method: 'POST', body: '{}' });

      expect(httpsRequestMock).not.toHaveBeenCalled();
      expect(httpRequestMock.mock.calls[0][0]).not.toHaveProperty('rejectUnauthorized');
      expect(httpRequestMock.mock.calls[0][0]).not.toHaveProperty('servername');
    });

    it('the guard is the same for a POST: a private or loopback address is refused and nothing is sent', async () => {
      for (const url of ['http://10.0.0.5/x', 'http://localhost:4000/x', 'http://169.254.169.254/latest/meta-data/']) {
        await expect(safeFetch(url, { method: 'POST', body: '{}' })).rejects.toBeInstanceOf(SafeTargetError);
      }
      expect(httpRequestMock).not.toHaveBeenCalled();
      expect(httpsRequestMock).not.toHaveBeenCalled();
    });

    it('never follows a redirect: a 302 comes back as itself, not ok, after ONE request', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 302, headers: { location: 'http://169.254.169.254/' } }));

      const response = await safeFetch('https://api.example.com/data', { method: 'POST', body: '{}' });

      expect(response.status).toBe(302);
      expect(response.ok).toBe(false);
      expect(httpsRequestMock).toHaveBeenCalledTimes(1);
      expect(httpRequestMock).not.toHaveBeenCalled();
    });

    it('passes a network or TLS error through as Node raised it', async () => {
      const error = Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' });
      httpsRequestMock.mockImplementation(fakeRequest('error', { error }));

      await expect(safeFetch('https://api.example.com/data')).rejects.toBe(error);
    });

    it('refuses an answer over the size cap — at once, and by destroying the response (which settles nothing by itself)', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 200, body: 'x'.repeat(5 * 1024 * 1024 + 1) }));

      await expect(safeFetch('https://api.example.com/data')).rejects.toThrow('The response was too large.');
    });

    it('accepts an answer of exactly the cap', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 200, body: 'x'.repeat(5 * 1024 * 1024) }));

      const response = await safeFetch('https://api.example.com/data');
      expect(response.ok).toBe(true);
    });
  });

  describe('safeFetchBytes (the reading sources\' raw fetch)', () => {
    beforeEach(() => lookup.mockResolvedValue([{ address: '93.184.216.34' }]));

    it('states that certificates are validated, like every other pinned request', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 200, body: 'a,b\n1,2\n' }));

      const response = await safeFetchBytes('https://files.example.com/readings.csv');

      expect(response.body.toString('utf8')).toBe('a,b\n1,2\n');
      const [options] = httpsRequestMock.mock.calls[0];
      expect(options.rejectUnauthorized).toBe(true);
      expect(options.host).toBe('93.184.216.34');
      expect(options.servername).toBe('files.example.com');
    });

    it('refuses an answer over its size cap at once, instead of waiting for an end that never comes', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 200, body: 'x'.repeat(100) }));

      await expect(safeFetchBytes('https://files.example.com/readings.csv', { maxBytes: 50 })).rejects.toThrow('The response was too large.');
      await expect(safeFetchBytes('https://files.example.com/readings.csv', { maxBytes: 100 })).resolves.toMatchObject({ ok: true });
    });
  });
});
