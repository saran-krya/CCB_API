import { EventEmitter } from 'node:events';
import { testHttpConnection } from './connection-test.util';

jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { lookup } = require('node:dns/promises') as { lookup: jest.Mock };

jest.mock('node:http', () => ({ request: jest.fn() }));
jest.mock('node:https', () => ({ request: jest.fn() }));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { request: httpRequestMock } = require('node:http') as { request: jest.Mock };
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { request: httpsRequestMock } = require('node:https') as { request: jest.Mock };

/** A minimal fake of Node's ClientRequest/IncomingMessage pair, driven entirely through EventEmitter, so
 *  connection-test.util's real `sendPinnedRequest` (built on node:http/https's callback+event API, not
 *  fetch) can be exercised without an actual socket. */
function fakeRequest(behavior: 'respond' | 'error' | 'timeout', opts: { status?: number; body?: string; error?: Error } = {}) {
  const req = new EventEmitter() as EventEmitter & { end: jest.Mock; destroy: jest.Mock; options?: unknown };
  req.end = jest.fn();
  // Real Node: calling .destroy(error) on a ClientRequest emits 'error' with that error -- the production
  // code's `req.on('timeout', () => req.destroy(new Error('timeout')))` depends on exactly this, so the
  // fake must reproduce it or that path hangs forever (neither resolve nor reject ever fires).
  req.destroy = jest.fn((error?: Error) => { if (error) req.emit('error', error); });
  return (options: unknown, callback?: (res: EventEmitter & { statusCode: number }) => void) => {
    req.options = options;
    queueMicrotask(() => {
      if (behavior === 'error') { req.emit('error', opts.error ?? new Error('ECONNREFUSED')); return; }
      if (behavior === 'timeout') { req.emit('timeout'); return; }
      const res = new EventEmitter() as EventEmitter & { statusCode: number };
      res.statusCode = opts.status ?? 200;
      callback?.(res);
      queueMicrotask(() => {
        if (opts.body) res.emit('data', Buffer.from(opts.body));
        res.emit('end');
      });
    });
    return req;
  };
}

describe('testHttpConnection (Phase 1 — Add Integration catalog, generic-REST providers)', () => {
  beforeEach(() => {
    lookup.mockReset();
    httpRequestMock.mockReset();
    httpsRequestMock.mockReset();
  });

  describe('SSRF guard — refuses before any request is sent', () => {
    it('refuses a non-http(s) protocol', async () => {
      const result = await testHttpConnection({ baseUrl: 'ftp://example.com/file' });
      expect(result.reachable).toBe(false);
      expect(result.message).toMatch(/http/i);
      expect(httpsRequestMock).not.toHaveBeenCalled();
    });

    it('refuses an unparseable URL', async () => {
      const result = await testHttpConnection({ baseUrl: 'not a url' });
      expect(result.reachable).toBe(false);
      expect(httpsRequestMock).not.toHaveBeenCalled();
    });

    it('refuses "localhost" directly, without a DNS lookup', async () => {
      const result = await testHttpConnection({ baseUrl: 'http://localhost:4000/internal' });
      expect(result.reachable).toBe(false);
      expect(lookup).not.toHaveBeenCalled();
      expect(httpRequestMock).not.toHaveBeenCalled();
    });

    it('refuses a raw private IPv4 literal without needing DNS', async () => {
      const result = await testHttpConnection({ baseUrl: 'http://127.0.0.1:8080/' });
      expect(result.reachable).toBe(false);
      expect(lookup).not.toHaveBeenCalled();
      expect(httpRequestMock).not.toHaveBeenCalled();
    });

    it('refuses the cloud metadata address (169.254.169.254)', async () => {
      const result = await testHttpConnection({ baseUrl: 'http://169.254.169.254/latest/meta-data/' });
      expect(result.reachable).toBe(false);
      expect(httpRequestMock).not.toHaveBeenCalled();
    });

    it('refuses the cloud metadata address given as an IPv6-literal URL in its hex-group form', async () => {
      // new URL('http://[::ffff:169.254.169.254]/').hostname normalizes to '[::ffff:a9fe:a9fe]' -- confirms
      // both (a) the bracket-stripping that lets a literal IPv6 URL be recognized as a literal at all
      // (net.isIP rejects the bracketed form outright) and (b) the classifier itself recognizing the
      // hex-group IPv4-mapped form, not just the dotted-decimal one.
      const result = await testHttpConnection({ baseUrl: 'http://[::ffff:169.254.169.254]/' });
      expect(result.reachable).toBe(false);
      expect(lookup).not.toHaveBeenCalled(); // recognized as a literal IP -- never sent to DNS at all
      expect(httpRequestMock).not.toHaveBeenCalled();
    });

    it('refuses a hostname whose DNS AAAA record resolves to the same hex-group form', async () => {
      // The literal-URL case above short-circuits before dns.lookup is ever called; a real hostname's own
      // DNS answer coming back in this form is the separate path the classifier itself must also cover.
      lookup.mockResolvedValue([{ address: '::ffff:a9fe:a9fe' }]);
      const result = await testHttpConnection({ baseUrl: 'http://rebinding.example.com/' });
      expect(result.reachable).toBe(false);
      expect(httpRequestMock).not.toHaveBeenCalled();
    });

    it('refuses a hostname that DNS resolves to a private address', async () => {
      lookup.mockResolvedValue([{ address: '10.0.0.5' }]);
      const result = await testHttpConnection({ baseUrl: 'http://internal.example.com/' });
      expect(result.reachable).toBe(false);
      expect(httpRequestMock).not.toHaveBeenCalled();
    });

    it('refuses when every resolved address is private, even if one lookup entry is public', async () => {
      lookup.mockResolvedValue([{ address: '93.184.216.34' }, { address: '192.168.1.1' }]);
      const result = await testHttpConnection({ baseUrl: 'http://mixed.example.com/' });
      expect(result.reachable).toBe(false);
      expect(httpRequestMock).not.toHaveBeenCalled();
    });
  });

  describe('a genuine public target', () => {
    beforeEach(() => lookup.mockResolvedValue([{ address: '93.184.216.34' }]));

    it('reports reachable on a 2xx response', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 200 }));
      const result = await testHttpConnection({ baseUrl: 'https://api.example.com/health' });
      expect(result.reachable).toBe(true);
      expect(result.statusCode).toBe(200);
    });

    it('reports NOT reachable on a non-2xx response, with the real status code', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 404 }));
      const result = await testHttpConnection({ baseUrl: 'https://api.example.com/missing' });
      expect(result.reachable).toBe(false);
      expect(result.statusCode).toBe(404);
    });

    it('never follows a redirect, and reports it as not reachable', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 302 }));
      const result = await testHttpConnection({ baseUrl: 'https://api.example.com/' });
      expect(result.reachable).toBe(false);
      expect(result.message).toMatch(/redirect/i);
      // Node's http/https client never auto-follows a redirect on its own (unlike fetch, which needed an
      // explicit redirect:'manual') -- there is nothing to configure; this just confirms a 3xx response
      // comes back as itself rather than being silently chased.
    });

    it('connects to the VALIDATED IP, never the hostname, and carries the real hostname as Host/SNI', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 200 }));
      await testHttpConnection({ baseUrl: 'https://api.example.com/health' });
      const [options] = httpsRequestMock.mock.calls[0];
      expect(options.host).toBe('93.184.216.34'); // the validated IP -- not re-resolved, not the hostname
      expect(options.servername).toBe('api.example.com'); // TLS SNI/cert validation still targets the real host
      expect(options.headers.Host).toBe('api.example.com'); // name-based virtual hosting still works
    });

    it('reports a timeout distinctly', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('timeout'));
      const result = await testHttpConnection({ baseUrl: 'https://api.example.com/slow' });
      expect(result.reachable).toBe(false);
      expect(result.message).toMatch(/no response/i);
    });

    it('never throws out of the function on an unexpected network error', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('error', { error: new Error('ECONNREFUSED') }));
      const result = await testHttpConnection({ baseUrl: 'https://api.example.com/' });
      expect(result.reachable).toBe(false);
      expect(result.message).toBeTruthy();
    });

    it('applies an API key to the configured header name', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 200 }));
      await testHttpConnection({ baseUrl: 'https://api.example.com/', authType: 'api_key', apiKey: 'secret-1', apiKeyHeader: 'X-Custom-Key' });
      const [options] = httpsRequestMock.mock.calls[0];
      expect(options.headers).toMatchObject({ 'X-Custom-Key': 'secret-1' });
    });

    it('applies a bearer token as an Authorization header', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 200 }));
      await testHttpConnection({ baseUrl: 'https://api.example.com/', authType: 'bearer', bearerToken: 'tok-123' });
      const [options] = httpsRequestMock.mock.calls[0];
      expect(options.headers).toMatchObject({ Authorization: 'Bearer tok-123' });
    });

    it('applies basic auth as a base64-encoded Authorization header', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 200 }));
      await testHttpConnection({ baseUrl: 'https://api.example.com/', authType: 'basic', basicUsername: 'admin', basicPassword: 'pw' });
      const [options] = httpsRequestMock.mock.calls[0];
      expect(options.headers).toMatchObject({ Authorization: `Basic ${Buffer.from('admin:pw').toString('base64')}` });
    });

    it('sends no Authorization header when authType is "none" (the default)', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 200 }));
      await testHttpConnection({ baseUrl: 'https://api.example.com/' });
      const [options] = httpsRequestMock.mock.calls[0];
      expect(options.headers).not.toHaveProperty('Authorization');
    });

    it('reads a JSON body through the returned response, capped by a size limit', async () => {
      httpsRequestMock.mockImplementation(fakeRequest('respond', { status: 200, body: JSON.stringify({ records: [], nextCursor: null, hasMore: false }) }));
      // testHttpConnection itself never calls .json() -- this exercises safeFetch's response shape directly,
      // the same shape GenericRestAdapter.fetchPage depends on.
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { safeFetch } = require('./connection-test.util') as typeof import('./connection-test.util');
      const response = await safeFetch('https://api.example.com/data');
      expect(response.ok).toBe(true);
      await expect(response.json()).resolves.toEqual({ records: [], nextCursor: null, hasMore: false });
    });
  });
});
