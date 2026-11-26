import * as express from 'express';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { IngestBodyOptions, INGEST_MAX_BODY_BYTES, plainHeaders, rawBodyOf, readingIngestBodyReader } from './reading-ingest-body';

/** The same order main.ts sets up: the webhook reader on its path FIRST, then the application's own JSON parser (100 KB limit) for everything. */
function buildApp(options?: IngestBodyOptions) {
  const app = express();
  app.use('/api/v1/reading-ingest', readingIngestBodyReader(options));
  app.use(express.json());
  app.post('/api/v1/reading-ingest/:code', (req, res) => {
    const bytes = rawBodyOf(req);
    res.json({ length: bytes.length, isBuffer: Buffer.isBuffer(req.body), text: bytes.toString('utf8').slice(0, 40), signature: plainHeaders(req)['x-signature'] ?? null });
  });
  app.post('/api/v1/other', (req, res) => res.json({ keys: Object.keys(req.body ?? {}) }));
  app.use((err: { status?: number; type?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(err.status ?? 500).json({ error: err.type ?? 'error' }));
  return app;
}

async function withServer<T>(app: express.Express, run: (base: string) => Promise<T>): Promise<T> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    return await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function postTo(base: string, path: string, body: string, headers: Record<string, string>) {
  const res = await fetch(`${base}${path}`, { method: 'POST', headers, body });
  return { status: res.status, retryAfter: res.headers.get('retry-after'), body: (await res.json()) as Record<string, unknown> };
}

const post = (app: express.Express, path: string, body: string, headers: Record<string, string>) => withServer(app, (base) => postTo(base, path, body, headers));

/** A POST with NO Content-Length (chunked), the way a streaming sender delivers. */
function postChunked(base: string, path: string, chunks: string[], headers: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const url = new URL(base);
    const req = http.request({ host: url.hostname, port: url.port, path, method: 'POST', headers }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) as Record<string, unknown> }));
    });
    req.on('error', reject);
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

const SIGNED = { 'X-Signature': 'abc', 'Content-Type': 'text/csv' };

describe('readingIngestBodyReader (raw bytes for the webhook, at the size a batch of readings really is)', () => {
  it('hands over the EXACT bytes whatever the content type — JSON, CSV, XML — because the signature covers the bytes', async () => {
    const app = buildApp();
    for (const [type, body] of [['application/json', '{ "a" : 1 }'], ['text/csv', 'meter_id,reading_date\nM1,2026-11-10\n'], ['application/xml', '<r><x>1</x></r>']] as const) {
      const res = await post(app, '/api/v1/reading-ingest/src-1', body, { 'X-Signature': 'abc', 'Content-Type': type });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ length: Buffer.byteLength(body), isBuffer: true, text: body.slice(0, 40), signature: 'abc' });
    }
  });

  it('accepts a signed JSON body far larger than the application-wide 100 KB limit', async () => {
    const big = JSON.stringify({ padding: 'x'.repeat(400_000) });
    const res = await post(buildApp(), '/api/v1/reading-ingest/src-1', big, { 'X-Signature': 'abc', 'Content-Type': 'application/json' });
    expect(res.status).toBe(200);
    expect(res.body.length).toBe(Buffer.byteLength(big));
  });

  it('every other route keeps the 100 KB limit', async () => {
    const res = await post(buildApp(), '/api/v1/other', JSON.stringify({ padding: 'x'.repeat(400_000) }), { 'Content-Type': 'application/json' });
    expect(res.status).toBe(413);
  });

  it('does not even read the body of a request that presents no signature (nothing to buffer for an anonymous caller)', async () => {
    const res = await post(buildApp(), '/api/v1/reading-ingest/src-1', 'a,b\n1,2\n', { 'Content-Type': 'text/csv' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ length: 0, isBuffer: false }); // the controller sees no bytes, so the signature check cannot pass
  });

  describe('what is buffered BEFORE the sender has proved itself', () => {
    it('never exceeds the hard ceiling: a body declared larger is not read — and is not answered with a telling 413 either', async () => {
      expect(INGEST_MAX_BODY_BYTES).toBe(5 * 1024 * 1024);
      const res = await post(buildApp({ maxBytes: 10_000 }), '/api/v1/reading-ingest/src-1', 'y'.repeat(20_000), SIGNED);
      expect(res.status).toBe(200); // reached the controller (which refuses it as an unsigned request) instead of failing in the reader
      expect(res.body).toMatchObject({ length: 0, isBuffer: true });
    });

    it('reads a body only up to the size the NAMED source accepts, and not at all for an unknown code — all of them reach the controller the same way', async () => {
      const limitFor = jest.fn(async (code: string) => (code === 'known-src' ? 1_000 : null));
      const app = buildApp({ limitFor });
      await withServer(app, async (base) => {
        const fits = await postTo(base, '/api/v1/reading-ingest/known-src', 'z'.repeat(500), SIGNED);
        expect(fits.body).toMatchObject({ length: 500, isBuffer: true });
        const tooBig = await postTo(base, '/api/v1/reading-ingest/known-src', 'z'.repeat(2_000), SIGNED);
        expect(tooBig).toMatchObject({ status: 200, body: { length: 0, isBuffer: true } });
        const unknown = await postTo(base, '/api/v1/reading-ingest/nobody', 'z'.repeat(500), SIGNED);
        expect(unknown).toMatchObject({ status: 200, body: { length: 0, isBuffer: true } });
        expect(limitFor).toHaveBeenCalledWith('known-src');
        expect(limitFor).toHaveBeenCalledWith('nobody');
      });
    });

    it('an unknown code with a big JSON body is not read by the application parser either (no 413 that would tell it from a known code)', async () => {
      const app = buildApp({ limitFor: async () => null });
      const res = await post(app, '/api/v1/reading-ingest/nobody', JSON.stringify({ padding: 'x'.repeat(400_000) }), { 'X-Signature': 'abc', 'Content-Type': 'application/json' });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ length: 0, isBuffer: true });
    });

    it('a body with no declared length (chunked) that grows past the source\'s limit is dropped, not answered 413', async () => {
      const app = buildApp({ limitFor: async () => 1_000 });
      await withServer(app, async (base) => {
        const ok = await postChunked(base, '/api/v1/reading-ingest/known-src', ['a'.repeat(300), 'b'.repeat(300)], SIGNED);
        expect(ok.body).toMatchObject({ length: 600 });
        const huge = await postChunked(base, '/api/v1/reading-ingest/known-src', Array.from({ length: 5 }, () => 'c'.repeat(500)), SIGNED);
        expect(huge).toMatchObject({ status: 200, body: { length: 0, isBuffer: true } });
      });
    });

    it('a lookup that fails (database down) means nothing is read', async () => {
      const res = await post(buildApp({ limitFor: async () => Promise.reject(new Error('db down')) }), '/api/v1/reading-ingest/known-src', 'z'.repeat(100), SIGNED);
      expect(res.body).toMatchObject({ length: 0, isBuffer: true });
    });

    it('a flood of large bodies is held to a memory budget: the excess is answered 503 + Retry-After (the same for every code), and the budget is given back when a request ends', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let calls = 0;
      const limitFor = jest.fn(async () => {
        calls += 1;
        if (calls === 1) await gate; // the first request is held inside the reader, holding its reservation
        return 800;
      });
      const app = buildApp({ maxBytes: 800, budgetBytes: 1_000, limitFor });
      await withServer(app, async (base) => {
        const first = postTo(base, '/api/v1/reading-ingest/known-src', 'a'.repeat(600), SIGNED);
        while (limitFor.mock.calls.length < 1) await new Promise((resolve) => setImmediate(resolve));
        const second = await postTo(base, '/api/v1/reading-ingest/anything', 'b'.repeat(600), SIGNED); // 600 + 600 > 1000
        expect(second).toMatchObject({ status: 503, retryAfter: '5' });
        release();
        expect((await first).body).toMatchObject({ length: 600 });
        const third = await postTo(base, '/api/v1/reading-ingest/known-src', 'c'.repeat(600), SIGNED); // the first one's reservation is back
        expect(third).toMatchObject({ status: 200, body: { length: 600 } });
      });
    });
  });

  it('rawBodyOf prefers the bytes the reader took, then the raw body the application parser kept, else nothing', () => {
    expect(rawBodyOf({ body: Buffer.from('a') } as never).toString()).toBe('a');
    expect(rawBodyOf({ body: {}, rawBody: Buffer.from('b') } as never).toString()).toBe('b');
    expect(rawBodyOf({ body: {} } as never).length).toBe(0);
  });

  it('plainHeaders lower-cases the names and keeps the first value of a repeated header', () => {
    expect(plainHeaders({ headers: { 'X-Signature': 'abc', 'set-cookie': ['one', 'two'], 'X-Other': undefined } } as never)).toEqual({ 'x-signature': 'abc', 'set-cookie': 'one', 'x-other': undefined });
  });
});
