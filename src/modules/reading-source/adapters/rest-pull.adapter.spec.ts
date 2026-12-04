import { createServer, IncomingMessage, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { MappingConfig } from '../../reading-ingestion/mapping/mapping.types';
import { standardFileMapping } from '../../reading-ingestion/mapping/mapping-validator';
import { RawBatch } from '../../reading-ingestion/raw-payload.service';
import { SourceContext } from './reading-source-adapter.interface';
import { RestPullAdapter } from './rest-pull.adapter';

/** A real HTTP server on 127.0.0.1 stands in for "the API CCB is configured against" — a TEST-ONLY stand-in, never a vendor. Reaching it takes the exact
 *  allowlist entry, which is itself part of what is verified (decision D9). */
describe('RestPullAdapter', () => {
  const NOW = new Date('2026-11-19T10:00:00.000Z');
  let server: Server;
  let base: string;
  let port: number;
  let requests: Array<{ method: string; url: string; headers: IncomingMessage['headers']; body: string }>;
  let respond: (req: IncomingMessage, body: string) => { status?: number; body?: unknown; headers?: Record<string, string> };
  const adapter = new RestPullAdapter();

  const json = (over: Partial<MappingConfig> = {}): MappingConfig => ({ ...standardFileMapping({ strict: true }), format: 'json', recordsPath: '$.data[*]', ...over });
  const ctx = (config: Record<string, unknown>, auth: Record<string, unknown> = {}, over: Partial<SourceContext> = {}): SourceContext => ({
    source: { id: 1, code: 'api-1', name: 'API 1', timezone: 'Asia/Dubai', isLegacy: false },
    config: { baseUrl: `${base}/readings`, ...config },
    auth,
    allowlist: [{ host: '127.0.0.1', port }],
    mapping: json(),
    checkpoint: null,
    now: () => NOW,
    ...over,
  });
  const collect = async (c: SourceContext) => {
    const batches: RawBatch[] = [];
    const result = await adapter.poll(c, async (b) => {
      batches.push(b);
      return { status: 'processed' };
    });
    return { batches, result };
  };

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString();
        requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
        const r = respond(req, body);
        res.statusCode = r.status ?? 200;
        for (const [k, v] of Object.entries(r.headers ?? {})) res.setHeader(k, v);
        if (!res.hasHeader('content-type')) res.setHeader('content-type', 'application/json');
        res.end(typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {}));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    base = `http://127.0.0.1:${port}`;
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));
  beforeEach(() => {
    requests = [];
    respond = () => ({ body: { data: [{ id: 'A', v: 1 }] } });
  });

  it('fetches one response and hands over its exact bytes and content type, sending the API key and the rendered templates', async () => {
    const { batches, result } = await collect(ctx({ queryParams: { date: '{{yesterday}}', fixed: 'x' } }, { authType: 'api_key', apiKey: 'k-123', apiKeyHeader: 'X-Key' }));
    expect(batches).toHaveLength(1);
    expect(JSON.parse(batches[0].content.toString())).toEqual({ data: [{ id: 'A', v: 1 }] });
    expect(batches[0]).toMatchObject({ contentType: 'application/json', fileName: null, sourceRefs: { transport: 'rest', host: `127.0.0.1:${port}` } });
    expect(requests[0].headers['x-key']).toBe('k-123');
    expect(requests[0].url).toBe('/readings?date=2026-11-18&fixed=x'); // {{yesterday}} in the source zone
    expect(result.checkpoint).toEqual({ since: NOW.toISOString() });
    expect(JSON.stringify(batches[0].sourceRefs)).not.toContain('k-123'); // a secret never reaches the traceability data
  });

  it('supports bearer, basic, an API key in the query string, and POST with a rendered body', async () => {
    await collect(ctx({}, { authType: 'bearer', bearerToken: 'tok' }));
    expect(requests[0].headers.authorization).toBe('Bearer tok');
    await collect(ctx({}, { authType: 'basic', basicUsername: 'u', basicPassword: 'p' }));
    expect(requests[1].headers.authorization).toBe(`Basic ${Buffer.from('u:p').toString('base64')}`);
    await collect(ctx({}, { authType: 'api_key', apiKey: 'qk', apiKeyQueryParam: 'key' }));
    expect(requests[2].url).toContain('key=qk');
    expect(requests[2].headers['x-api-key']).toBeUndefined();
    await collect(ctx({ method: 'POST', requestBody: '{"day":"{{today}}"}' }));
    expect(requests[3]).toMatchObject({ method: 'POST', body: '{"day":"2026-11-19"}' });
  });

  it('gets an OAuth2 client-credentials token first and sends it as a bearer token; a refusal there is an authentication failure', async () => {
    respond = (req) => (req.url === '/token' ? { body: { access_token: 'oauth-tok' } } : { body: { data: [] } });
    await collect(ctx({}, { authType: 'oauth2_client_credentials', oauthTokenUrl: `${base}/token`, clientId: 'cid', clientSecret: 'sec', scope: 'read' }));
    expect(requests[0]).toMatchObject({ method: 'POST', url: '/token' });
    expect(requests[0].body).toContain('grant_type=client_credentials');
    expect(requests[1].headers.authorization).toBe('Bearer oauth-tok');
    respond = () => ({ status: 401, body: { error: 'invalid_client' } });
    await expect(collect(ctx({}, { authType: 'oauth2_client_credentials', oauthTokenUrl: `${base}/token`, clientId: 'cid', clientSecret: 'bad' }))).rejects.toMatchObject({ kind: 'auth' });
  });

  it('follows cursor pagination across pages, one raw batch per page', async () => {
    respond = (req) => {
      const cursor = new URL(req.url ?? '', base).searchParams.get('cursor');
      if (!cursor) return { body: { data: [{ id: 1 }], next: 'c2' } };
      if (cursor === 'c2') return { body: { data: [{ id: 2 }], next: 'c3' } };
      return { body: { data: [{ id: 3 }], next: null } };
    };
    const { batches, result } = await collect(ctx({ pagination: { type: 'cursor', cursorParam: 'cursor', nextCursorPath: '$.next', pageSize: 1, pageSizeParam: 'limit' } }));
    expect(batches).toHaveLength(3);
    expect(requests.map((r) => new URL(r.url, base).searchParams.get('cursor'))).toEqual([null, 'c2', 'c3']);
    expect(new URL(requests[0].url, base).searchParams.get('limit')).toBe('1');
    expect(result.checkpoint).toBeDefined();
  });

  it('follows page and offset pagination until a short page or the "has more" flag ends it', async () => {
    respond = (req) => {
      const page = Number(new URL(req.url ?? '', base).searchParams.get('page'));
      return { body: { data: page < 3 ? [{ id: page }, { id: page + 10 }] : [{ id: page }] } };
    };
    const paged = await collect(ctx({ pagination: { type: 'page', pageParam: 'page', pageSize: 2, startPage: 1 } }));
    expect(paged.batches).toHaveLength(3);
    requests = [];
    respond = (req) => {
      const offset = Number(new URL(req.url ?? '', base).searchParams.get('offset'));
      return { body: { data: [{ id: offset }, { id: offset + 1 }], more: offset < 2 } };
    };
    const off = await collect(ctx({ pagination: { type: 'offset', offsetParam: 'offset', hasMorePath: '$.more' } }));
    expect(off.batches).toHaveLength(2);
    expect(requests.map((r) => new URL(r.url, base).searchParams.get('offset'))).toEqual(['0', '2']);
  });

  it('stops at the page limit, says so, and does NOT advance the checkpoint (the rest must still be fetched next time)', async () => {
    respond = () => ({ body: { data: [{ id: 1 }], next: 'again' } });
    const { batches, result } = await collect(ctx({ pagination: { type: 'cursor', cursorParam: 'c', nextCursorPath: '$.next', maxPages: 2 } }));
    expect(batches).toHaveLength(2);
    expect(result.skipped?.[0]).toMatch(/stopped after 2 pages/);
    expect(result.checkpoint).toBeUndefined();
  });

  it('asks only for what changed since the previous successful run, minus the overlap', async () => {
    const cfg = { sinceParam: 'updated_since', overlapMinutes: 30 };
    await collect(ctx(cfg));
    expect(requests[0].url).not.toContain('updated_since'); // the first run is a full pull
    await collect(ctx(cfg, {}, { checkpoint: { since: '2026-11-19T06:00:00.000Z' } }));
    expect(new URL(requests[1].url, base).searchParams.get('updated_since')).toBe('2026-11-19T05:30:00.000Z');
    await collect(ctx({ ...cfg, sinceFormat: 'epoch_s' }, {}, { checkpoint: { since: '2026-11-19T06:00:00.000Z' } }));
    expect(new URL(requests[2].url, base).searchParams.get('updated_since')).toBe(String(Date.parse('2026-11-19T05:30:00.000Z') / 1000));
  });

  it('classifies HTTP failures: 401/403 are authentication (never retried), 429 and 5xx are transient, other 4xx and redirects are permanent', async () => {
    const kindFor = async (status: number) => {
      respond = () => ({ status, body: {} });
      try {
        await collect(ctx({}));
        return 'ok';
      } catch (err) {
        return (err as { kind: string }).kind;
      }
    };
    expect(await kindFor(401)).toBe('auth');
    expect(await kindFor(403)).toBe('auth');
    expect(await kindFor(429)).toBe('transient');
    expect(await kindFor(503)).toBe('transient');
    expect(await kindFor(404)).toBe('permanent');
    expect(await kindFor(302)).toBe('permanent');
  });

  it('carries the Retry-After of the API on a 429 / 503 (seconds or a date, bounded) so the runner can wait at least that long', async () => {
    const retryAfterFor = async (headers: Record<string, string>, status = 429) => {
      respond = () => ({ status, body: {}, headers });
      try {
        await collect(ctx({}));
        return 'no error';
      } catch (err) {
        return (err as { retryAfterMs?: number }).retryAfterMs;
      }
    };
    expect(await retryAfterFor({ 'retry-after': '7' })).toBe(7000);
    expect(await retryAfterFor({ 'retry-after': '7' }, 503)).toBe(7000);
    expect(await retryAfterFor({ 'retry-after': '3600' })).toBe(60_000); // a provider cannot park a worker for an hour
    expect(await retryAfterFor({})).toBeUndefined();
    expect(await retryAfterFor({ 'retry-after': 'soon' })).toBeUndefined();
  });

  it('refuses a private host that is not in the allowlist, before sending anything, and an unreachable host is transient', async () => {
    await expect(collect(ctx({}, {}, { allowlist: [] }))).rejects.toMatchObject({ kind: 'config', message: expect.stringContaining('allowlist') });
    expect(requests).toHaveLength(0);
    await expect(collect(ctx({ baseUrl: 'http://127.0.0.1:1/x' }, {}, { allowlist: [{ host: '127.0.0.1' }] }))).rejects.toMatchObject({ kind: 'transient' });
  });

  it('tests the connection without ingesting anything', async () => {
    const result = await adapter.testConnection(ctx({}));
    expect(result).toMatchObject({ ok: true, details: { status: 200 } });
    expect(result.message).toMatch(/Nothing was ingested/);
  });

  it('validates its configuration', () => {
    expect(adapter.validateConfig({}, {}).map((i) => i.path)).toContain('baseUrl');
    expect(adapter.validateConfig({ baseUrl: 'https://api.example.com/x' }, {})).toEqual([]);
    expect(adapter.validateConfig({ baseUrl: 'ftp://x' }, {})[0].path).toBe('baseUrl');
    expect(adapter.validateConfig({ baseUrl: 'https://u:p@x.com' }, {})[0].message).toMatch(/authentication/);
    expect(adapter.validateConfig({ baseUrl: 'https://x.com', queryParams: { a: '{{nope}}' } }, {})[0].message).toMatch(/not a known template/);
    // credentials never go in the plain configuration (headers / query parameters are stored and shown as text)
    for (const name of ['Authorization', 'X-API-Key', 'api_key', 'access_token', 'client-secret', 'Cookie']) {
      expect(adapter.validateConfig({ baseUrl: 'https://x.com', headers: { [name]: 'v' } }, {})[0]).toMatchObject({ path: 'headers', message: expect.stringContaining('looks like a credential') });
      expect(adapter.validateConfig({ baseUrl: 'https://x.com', queryParams: { [name]: 'v' } }, {})[0]).toMatchObject({ path: 'queryParams' });
    }
    expect(adapter.validateConfig({ baseUrl: 'https://x.com', headers: { Accept: 'application/json', 'X-Site': 'azure' }, queryParams: { from: '{{since}}', limit: '100' } }, {})).toEqual([]);
    expect(adapter.validateConfig({ baseUrl: 'https://x.com', pagination: { type: 'cursor' } }, {})[0].message).toMatch(/cursorParam/);
    expect(adapter.validateConfig({ baseUrl: 'https://x.com', pagination: { type: 'page', pageParam: 'p' } }, {})[0].message).toMatch(/hasMorePath|pageSize/);
    expect(adapter.validateConfig({ baseUrl: 'https://x.com', pagination: { type: 'cursor', cursorParam: 'c', nextCursorPath: '$.n' } }, {}, standardFileMapping({ strict: true }))[0].message).toMatch(/JSON/);
    expect(adapter.validateConfig({ baseUrl: 'https://x.com' }, { authType: 'bearer' })[0].path).toBe('auth.bearerToken');
    expect(adapter.validateConfig({ baseUrl: 'https://x.com' }, { authType: 'oauth2_client_credentials' })[0].path).toBe('auth');
    expect(adapter.validateConfig({ baseUrl: 'https://x.com', timeoutSeconds: 0 }, {})[0].path).toBe('timeoutSeconds');
  });
});
