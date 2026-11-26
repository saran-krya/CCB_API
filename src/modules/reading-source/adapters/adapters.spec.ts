import { createHmac } from 'crypto';
import { MappingConfig } from '../../reading-ingestion/mapping/mapping.types';
import { standardFileMapping } from '../../reading-ingestion/mapping/mapping-validator';
import { RawBatch } from '../../reading-ingestion/raw-payload.service';
import { MqttConnection, MqttConnectOptions, MqttReadingAdapter, classifyMqttError } from './mqtt.adapter';
import { AdapterError, BatchOutcome, ReadingSourceAdapter, SourceContext } from './reading-source-adapter.interface';
import { RestPullAdapter } from './rest-pull.adapter';
import { SftpEntry, SftpReadingAdapter, SftpTransport, classifySftpError, formatHostKeyFingerprint, normalizeHostKeyFingerprint } from './sftp-reading.adapter';
import { WebhookReadingAdapter } from './webhook.adapter';

const NOW = new Date('2026-11-19T10:00:00.000Z');
const ctx = (over: Partial<SourceContext> = {}): SourceContext => ({
  source: { id: 1, code: 'src-1', name: 'Source 1', timezone: 'Asia/Dubai', isLegacy: false },
  config: {},
  auth: {},
  allowlist: [],
  mapping: standardFileMapping({ strict: true }),
  checkpoint: null,
  now: () => NOW,
  ...over,
});
const json = (over: Partial<MappingConfig> = {}): MappingConfig => ({ ...standardFileMapping({ strict: true }), format: 'json', ...over });

// ── SFTP ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
class FakeSftp implements SftpTransport {
  connected: Array<Record<string, unknown>> = [];
  files = new Map<string, Buffer>();
  entries: SftpEntry[] = [];
  moves: Array<[string, string]> = [];
  made: string[] = [];
  ended = 0;
  connectError: unknown = null;
  renameError: unknown = null;
  /** The host key the "server" presents (lower-case hex SHA-256). */
  observed: string | null = null;
  gets: string[] = [];
  observedHostKey() {
    return this.observed;
  }
  async connect(options: never) {
    this.connected.push(options);
    if (this.connectError) throw this.connectError;
  }
  async list() {
    return this.entries;
  }
  async get(path: string) {
    this.gets.push(path);
    const f = this.files.get(path);
    if (!f) throw new Error('No such file');
    return f;
  }
  async mkdir(path: string) {
    this.made.push(path);
  }
  async rename(from: string, to: string) {
    if (this.renameError) throw this.renameError;
    this.moves.push([from, to]);
  }
  async end() {
    this.ended += 1;
  }
}

describe('SftpReadingAdapter', () => {
  let transport: FakeSftp;
  let adapter: SftpReadingAdapter;
  const config = { host: '203.0.113.9', port: 2222, remotePath: '/in', hostKeyFingerprint: '' };
  const auth = { username: 'u', password: 'p' };
  const file = (name: string, size = 10): SftpEntry => ({ name, type: '-', size });

  beforeEach(() => {
    transport = new FakeSftp();
    adapter = new SftpReadingAdapter(() => transport);
  });

  it('hands over every matching file as bytes, then files each one by its outcome (processed / failed / duplicate), and never fails over a move', async () => {
    transport.entries = [file('b.csv'), file('a.csv'), file('c.csv'), file('notes.txt'), { name: 'sub', type: 'd', size: 0 }, file('x_TEST.csv')];
    for (const n of ['a', 'b', 'c']) transport.files.set(`/in/${n}.csv`, Buffer.from(`data-${n}`));
    const seen: RawBatch[] = [];
    const outcomes: Record<string, BatchOutcome['status']> = { 'a.csv': 'processed', 'b.csv': 'failed', 'c.csv': 'duplicate' };
    const result = await adapter.poll(ctx({ config, auth }), async (batch) => {
      seen.push(batch);
      return { status: outcomes[batch.batchKey] };
    });
    expect(seen.map((b) => b.batchKey)).toEqual(['a.csv', 'b.csv', 'c.csv']); // sorted, files only, extension of the format, no _TEST
    expect(seen[0]).toMatchObject({ contentType: 'text/csv', fileName: 'a.csv', sourceRefs: { transport: 'sftp', remotePath: '/in' } });
    expect(seen[0].content.toString()).toBe('data-a');
    expect(result.skipped).toEqual(['x_TEST.csv: a _TEST file is never ingested']);
    expect(transport.moves).toEqual([
      ['/in/a.csv', '/processed/2026/11/19/a.csv'],
      ['/in/b.csv', '/failed/2026/11/19/b.csv'],
      ['/in/c.csv', '/duplicate/2026/11/19/c.csv'],
    ]);
    expect(transport.ended).toBe(1);
    transport.renameError = new Error('move refused');
    await expect(adapter.poll(ctx({ config, auth }), async () => ({ status: 'processed' }))).resolves.toBeDefined();
  });

  it('does not archive when archiving is switched off, and honours the file name pattern and the per-run limit', async () => {
    transport.entries = [file('keep-1.csv'), file('keep-2.csv'), file('skip.csv')];
    for (const n of ['keep-1', 'keep-2', 'skip']) transport.files.set(`/in/${n}.csv`, Buffer.from(n));
    const seen: string[] = [];
    await adapter.poll(ctx({ config: { ...config, archive: false, filePattern: '^keep-', maxFilesPerRun: 1 }, auth }), async (b) => {
      seen.push(b.batchKey);
      return { status: 'processed' };
    });
    expect(seen).toEqual(['keep-1.csv']);
    expect(transport.moves).toEqual([]);
  });

  it('refuses a private host that is not in the source\'s allowlist BEFORE opening any connection, and pins the allowlisted one', async () => {
    const lan = { ...config, host: '192.168.217.110' };
    await expect(adapter.poll(ctx({ config: lan, auth }), async () => ({ status: 'processed' }))).rejects.toMatchObject({ kind: 'config', message: expect.stringContaining('allowlist') });
    expect(transport.connected).toHaveLength(0);
    transport.entries = [];
    await adapter.poll(ctx({ config: lan, auth, allowlist: [{ host: '192.168.217.110', port: 2222 }] }), async () => ({ status: 'processed' }));
    expect(transport.connected[0]).toMatchObject({ host: '192.168.217.110', port: 2222, username: 'u', password: 'p' });
  });

  it('pins the host key when a fingerprint is configured (SHA256:base64 or hex)', async () => {
    const hex = 'ab'.repeat(32);
    expect(normalizeHostKeyFingerprint(hex)).toBe(hex);
    expect(normalizeHostKeyFingerprint(`SHA256:${Buffer.from(hex, 'hex').toString('base64')}`)).toBe(hex);
    expect(normalizeHostKeyFingerprint('nonsense')).toBeNull();
    await adapter.testConnection(ctx({ config: { ...config, hostKeyFingerprint: hex }, auth }));
    expect(transport.connected[0]).toMatchObject({ hostKeySha256: hex });
  });

  it('does not download a file over the size limit — it stays in the folder and is named as skipped — and does not process one that turns out larger than it was listed', async () => {
    const MB = 1024 * 1024;
    transport.entries = [file('a-small.csv', 100), file('b-big.csv', 2 * MB), file('c-liar.csv', 10)];
    transport.files.set('/in/a-small.csv', Buffer.from('small'));
    transport.files.set('/in/b-big.csv', Buffer.alloc(2 * MB));
    transport.files.set('/in/c-liar.csv', Buffer.alloc(2 * MB)); // listed as 10 bytes, delivers 2 MB
    const seen: string[] = [];
    const result = await adapter.poll(ctx({ config: { ...config, maxFileMB: 1 }, auth }), async (b) => {
      seen.push(b.batchKey);
      return { status: 'processed' };
    });
    expect(seen).toEqual(['a-small.csv']);
    expect(transport.gets).toEqual(['/in/a-small.csv', '/in/c-liar.csv']); // the declared 2 MB file was never requested
    expect(result.skipped).toEqual(['b-big.csv: 2.0 MB is over the 1.0 MB limit — not downloaded', 'c-liar.csv: 2.0 MB is over the 1.0 MB limit — not processed']);
    expect(transport.moves).toEqual([['/in/a-small.csv', '/processed/2026/11/19/a-small.csv']]); // the others are left alone, in place

    transport.gets = [];
    transport.entries = [file('huge.csv', 60 * MB)];
    const dflt = await adapter.poll(ctx({ config, auth }), async () => ({ status: 'processed' }));
    expect(dflt.skipped).toEqual(['huge.csv: 60.0 MB is over the 50.0 MB limit — not downloaded']); // 50 MB unless the source says otherwise
    expect(transport.gets).toEqual([]);
  });

  it('a test connection reports the host key the server presents: pinned → "matches", not pinned → the fingerprint to pin and a plain warning', async () => {
    const hex = 'cd'.repeat(32);
    transport.observed = hex;
    transport.entries = [file('a.csv')];
    const unpinned = await adapter.testConnection(ctx({ config, auth }));
    expect(unpinned.message).toContain(`SHA256:${Buffer.from(hex, 'hex').toString('base64').replace(/=+$/, '')}`);
    expect(unpinned.message).toMatch(/NOT pinned/);
    expect(unpinned.details).toMatchObject({ files: 1, hostKeyPinned: false, hostKeySha256: expect.stringMatching(/^SHA256:/) });
    const pinned = await adapter.testConnection(ctx({ config: { ...config, hostKeyFingerprint: hex }, auth }));
    expect(pinned.message).toContain('matches the pinned fingerprint');
    expect(pinned.message).not.toMatch(/NOT pinned/);
    expect(pinned.details).toMatchObject({ hostKeyPinned: true });
    transport.observed = null; // a transport that cannot tell says nothing rather than something wrong
    expect((await adapter.testConnection(ctx({ config, auth }))).message).toBe('Connected. 1 file in /in.');
    expect(formatHostKeyFingerprint('00'.repeat(32))).toBe('SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
  });

  it('classifies failures: credentials → auth (never retried), unreachable → transient, wrong path → config', async () => {
    transport.connectError = Object.assign(new Error('All configured authentication methods failed'), { level: 'client-authentication' });
    await expect(adapter.testConnection(ctx({ config, auth }))).rejects.toMatchObject({ kind: 'auth' });
    transport.connectError = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    await expect(adapter.poll(ctx({ config, auth }), async () => ({ status: 'processed' }))).rejects.toMatchObject({ kind: 'transient' });
    expect(classifySftpError(new Error('No such file'), 'x').kind).toBe('config');
    expect(classifySftpError(new Error('Permission denied'), 'x').kind).toBe('permanent');
    expect(transport.ended).toBeGreaterThanOrEqual(2); // every failed open still closes its transport
  });

  it('validates its configuration', () => {
    expect(adapter.validateConfig({}, {}).map((i) => i.path)).toEqual(expect.arrayContaining(['host', 'remotePath', 'auth.username', 'auth.password']));
    expect(adapter.validateConfig(config, auth)).toEqual([]);
    expect(adapter.validateConfig({ ...config, port: 70000 }, auth)[0].path).toBe('port');
    for (const bad of [0, 201, 1.5, '50']) expect(adapter.validateConfig({ ...config, maxFileMB: bad }, auth)[0].path).toBe('maxFileMB');
    expect(adapter.validateConfig({ ...config, maxFileMB: 200 }, auth)).toEqual([]);
    expect(adapter.validateConfig({ ...config, filePattern: '(' }, auth)[0].path).toBe('filePattern');
    // a pattern that can backtrack exponentially against a remote-controlled file name is refused when the source is saved...
    expect(adapter.validateConfig({ ...config, filePattern: '^(\\w+\\.?)+\\.csv$' }, auth)[0]).toMatchObject({ path: 'filePattern', message: expect.stringContaining('repeats a group') });
    expect(adapter.validateConfig({ ...config, filePattern: '^DTU_(\\d+)_\\d{8}\\.csv$' }, auth)).toEqual([]);
    expect(adapter.validateConfig({ ...config, hostKeyFingerprint: 'zz' }, auth)[0].path).toBe('hostKeyFingerprint');
    expect(adapter.validateConfig({ useEnvironment: true }, {})).toEqual([]); // the legacy source: configured by the SFTP_* variables
  });

  it('the legacy source is run by the nightly job: polling it here is refused and testing it uses the job\'s own SftpService', async () => {
    const legacy = { listFiles: jest.fn().mockResolvedValue([{}, {}]) };
    const withLegacy = new SftpReadingAdapter(() => transport, legacy as never);
    await expect(withLegacy.poll(ctx({ config: { useEnvironment: true } }), async () => ({ status: 'processed' }))).rejects.toMatchObject({ kind: 'config' });
    await expect(withLegacy.testConnection(ctx({ config: { useEnvironment: true } }))).resolves.toMatchObject({ ok: true, message: expect.stringContaining('2 entries') });
  });
});

// ── Webhook ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('WebhookReadingAdapter', () => {
  const adapter = new WebhookReadingAdapter();
  const secret = 'shh-its-a-secret';
  const body = Buffer.from('{"readings":[]}');
  const sign = (b: Buffer, s = secret) => createHmac('sha256', s).update(b).digest('hex');
  const headers = (over: Record<string, string | undefined> = {}) => ({ 'x-signature': sign(body), 'x-event-id': 'evt-1', 'content-type': 'application/json; charset=utf-8', ...over });
  const c = (config: Record<string, unknown> = {}) => ctx({ config, auth: { webhookSecret: secret } });

  it('turns a correctly signed request into one batch keyed by its event id', () => {
    const batch = adapter.receive(c(), { rawBody: body, headers: headers() });
    expect(batch).toMatchObject({ batchKey: 'evt-1', externalEventId: 'evt-1', contentType: 'application/json', sourceRefs: { transport: 'webhook', eventId: 'evt-1' } });
    expect(batch.content).toEqual(body);
    expect(adapter.receive(c(), { rawBody: body, headers: headers({ 'x-signature': `sha256=${sign(body).toUpperCase()}` }) }).externalEventId).toBe('evt-1');
  });

  it('refuses every authentication failure with the SAME error, so the caller learns nothing about which part failed', () => {
    const attempts: Array<() => unknown> = [
      () => adapter.receive(c(), { rawBody: body, headers: headers({ 'x-signature': undefined }) }),
      () => adapter.receive(c(), { rawBody: body, headers: headers({ 'x-signature': 'zz' }) }),
      () => adapter.receive(c(), { rawBody: body, headers: headers({ 'x-signature': sign(body, 'wrong-secret') }) }),
      () => adapter.receive(c(), { rawBody: Buffer.from('tampered'), headers: headers() }),
      () => adapter.receive(ctx({ auth: {} }), { rawBody: body, headers: headers() }), // no secret generated yet
      () => adapter.receive(c({ requireTimestamp: true }), { rawBody: body, headers: headers({ 'x-timestamp': undefined }) }),
    ];
    const messages = attempts.map((fn) => {
      try {
        fn();
        return 'accepted';
      } catch (err) {
        expect(err).toBeInstanceOf(AdapterError);
        expect((err as AdapterError).kind).toBe('auth');
        return (err as Error).message;
      }
    });
    expect(new Set(messages)).toEqual(new Set(['Unable to process this request.']));
  });

  it('bounds replays by timestamp, size, and requires an event id so a re-delivery is idempotent', () => {
    const fresh = String(Math.floor(NOW.getTime() / 1000));
    const stale = String(Math.floor(NOW.getTime() / 1000) - 3600);
    expect(adapter.receive(c({ requireTimestamp: true }), { rawBody: body, headers: headers({ 'x-timestamp': fresh }) })).toBeDefined();
    expect(() => adapter.receive(c({ requireTimestamp: true }), { rawBody: body, headers: headers({ 'x-timestamp': stale }) })).toThrow('Unable to process');
    expect(() => adapter.receive(c(), { rawBody: body, headers: headers({ 'x-event-id': undefined }) })).toThrow(/X-Event-Id/);
    expect(adapter.receive(c({ requireEventId: false }), { rawBody: body, headers: headers({ 'x-event-id': undefined }) }).externalEventId).toBeNull();
    const big = Buffer.alloc(2048, 65);
    expect(() => adapter.receive(c({ maxBodyKB: 1 }), { rawBody: big, headers: headers({ 'x-signature': sign(big) }) })).toThrow(/too large/);
    expect(() => adapter.receive(c(), { rawBody: Buffer.alloc(0), headers: headers({ 'x-signature': sign(Buffer.alloc(0)) }) })).toThrow(/empty/);
  });

  it('states the body size it accepts (what the server may read before the sender is authenticated): its own limit, the default, never above the ceiling', () => {
    expect(adapter.maxBodyBytes({})).toBe(1024 * 1024);
    expect(adapter.maxBodyBytes({ maxBodyKB: 64 })).toBe(64 * 1024);
    expect(adapter.maxBodyBytes({ maxBodyKB: 1_000_000 })).toBe(5120 * 1024);
    expect(adapter.maxBodyBytes({ maxBodyKB: 'big' })).toBe(1024 * 1024);
  });

  it('validates its configuration and says whether it is ready', async () => {
    expect(adapter.validateConfig({ maxBodyKB: 0 })[0].path).toBe('maxBodyKB');
    expect(adapter.validateConfig({ toleranceSeconds: 5 })[0].path).toBe('toleranceSeconds');
    expect(adapter.validateConfig({ requireEventId: 'yes' })[0].path).toBe('requireEventId');
    expect(adapter.validateConfig({})).toEqual([]);
    expect(await adapter.testConnection(ctx({ auth: {} }))).toMatchObject({ ok: false });
    expect(await adapter.testConnection(c())).toMatchObject({ ok: true, message: expect.stringContaining('/api/v1/reading-ingest/src-1') });
  });
});

// ── MQTT ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
class FakeMqtt implements MqttConnection {
  url = '';
  options: MqttConnectOptions | null = null;
  subscribed: Array<{ topic: string; qos: number }> = [];
  ended = 0;
  private cbs: { connect: Array<() => void>; message: Array<(t: string, p: Buffer) => void>; error: Array<(e: never) => void> } = { connect: [], message: [], error: [] };
  onConnect(cb: () => void) { this.cbs.connect.push(cb); }
  onMessage(cb: (t: string, p: Buffer) => void) { this.cbs.message.push(cb); }
  onError(cb: (e: never) => void) { this.cbs.error.push(cb); }
  async subscribe(topics: Array<{ topic: string; qos: 0 | 1 | 2 }>) { this.subscribed.push(...topics); }
  async end() { this.ended += 1; }
  connect() { this.cbs.connect.forEach((cb) => cb()); }
  message(topic: string, payload: string) { this.cbs.message.forEach((cb) => cb(topic, Buffer.from(payload))); }
  fail(err: Error & { code?: number }) { this.cbs.error.forEach((cb) => cb(err as never)); }
}

describe('MqttReadingAdapter', () => {
  const config = { brokerUrl: 'mqtts://203.0.113.20:8883', topics: ['site/+/readings'], qos: '1', batchMaxMessages: 3, batchMaxWaitSeconds: 5 };
  let conn: FakeMqtt;
  let adapter: MqttReadingAdapter;
  let batches: RawBatch[];
  let hooks: { onConnected: jest.Mock; onMessage: jest.Mock; onError: jest.Mock };
  const handle = async (b: RawBatch): Promise<BatchOutcome> => {
    batches.push(b);
    return { status: 'processed' };
  };
  const flushPromises = () => new Promise((resolve) => setImmediate(resolve));

  beforeEach(() => {
    conn = new FakeMqtt();
    adapter = new MqttReadingAdapter((url, options) => {
      conn.url = url;
      conn.options = options;
      return conn;
    });
    batches = [];
    hooks = { onConnected: jest.fn(), onMessage: jest.fn(), onError: jest.fn() };
  });

  it('subscribes to the configured topics on the pinned broker address with a stable client id and verified TLS', async () => {
    const stream = await adapter.startStream(ctx({ config, mapping: json() }), handle, hooks, new AbortController().signal);
    conn.connect();
    await flushPromises();
    expect(conn.url).toBe('mqtts://203.0.113.20:8883');
    expect(conn.options).toMatchObject({ clientId: 'ccb-reading-src-1', clean: false, rejectUnauthorized: true, servername: '203.0.113.20' });
    expect(conn.subscribed).toEqual([{ topic: 'site/+/readings', qos: 1 }]);
    expect(hooks.onConnected).toHaveBeenCalled();
    await stream.stop();
    expect(conn.ended).toBe(1);
  });

  it('groups JSON messages into one batch by count, tagging each record with its topic, and drops non-JSON messages without losing the rest', async () => {
    await adapter.startStream(ctx({ config, mapping: json() }), handle, hooks, new AbortController().signal);
    conn.message('site/a/readings', '{"meter":"A","value":1}');
    conn.message('site/b/readings', 'not json');
    expect(batches).toHaveLength(0);
    conn.message('site/c/readings', '[{"meter":"C","value":3},{"meter":"D","value":4}]');
    await flushPromises();
    expect(batches).toHaveLength(1);
    const records = JSON.parse(batches[0].content.toString());
    expect(records.map((r: { meter: string }) => r.meter)).toEqual(['A', 'C', 'D']);
    expect(records[0]).toMatchObject({ _topic: 'site/a/readings' });
    expect(batches[0]).toMatchObject({ contentType: 'application/json', sourceRefs: { transport: 'mqtt', messages: '3' } });
    expect(hooks.onMessage).toHaveBeenCalledTimes(3);
  });

  it('flushes a partly filled batch when the wait time runs out, and an XML / CSV message is a batch of its own', async () => {
    jest.useFakeTimers();
    try {
      await adapter.startStream(ctx({ config, mapping: json() }), handle, hooks, new AbortController().signal);
      conn.message('site/a/readings', '{"meter":"A","value":1}');
      expect(batches).toHaveLength(0);
      await jest.advanceTimersByTimeAsync(5000);
      expect(batches).toHaveLength(1);
      batches = [];
      const csv = new FakeMqtt();
      const csvAdapter = new MqttReadingAdapter(() => csv);
      await csvAdapter.startStream(ctx({ config, mapping: standardFileMapping({ strict: true }) }), handle, hooks, new AbortController().signal);
      csv.message('t', 'meter_id,reading_date,reading_value,unit\nA,2026-11-19,1,kWh');
      await jest.advanceTimersByTimeAsync(0);
      expect(batches).toHaveLength(1);
      expect(batches[0].contentType).toBe('text/csv');
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps messages that could not be processed and retries them with backoff instead of dropping them', async () => {
    jest.useFakeTimers();
    try {
      let calls = 0;
      const flaky = async (b: RawBatch): Promise<BatchOutcome> => {
        calls += 1;
        if (calls < 3) throw new Error('database unavailable');
        batches.push(b);
        return { status: 'processed' };
      };
      await adapter.startStream(ctx({ config: { ...config, batchMaxMessages: 1 }, mapping: json() }), flaky, hooks, new AbortController().signal);
      conn.message('site/a/readings', '{"meter":"A","value":1}');
      await jest.advanceTimersByTimeAsync(0);
      expect(batches).toHaveLength(0);
      await jest.advanceTimersByTimeAsync(2000);
      await jest.advanceTimersByTimeAsync(4000);
      expect(calls).toBe(3);
      expect(batches).toHaveLength(1);
      expect(JSON.parse(batches[0].content.toString())[0].meter).toBe('A');
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not hammer a failing pipeline: a message that arrives during the backoff waits for the retry, which takes it along', async () => {
    jest.useFakeTimers();
    try {
      let calls = 0;
      const flaky = async (b: RawBatch): Promise<BatchOutcome> => {
        calls += 1;
        if (calls === 1) throw new Error('database unavailable');
        batches.push(b);
        return { status: 'processed' };
      };
      await adapter.startStream(ctx({ config: { ...config, batchMaxMessages: 1 }, mapping: json() }), flaky, hooks, new AbortController().signal);
      conn.message('site/a/readings', '{"meter":"A","value":1}');
      await jest.advanceTimersByTimeAsync(0);
      expect(calls).toBe(1);
      conn.message('site/b/readings', '{"meter":"B","value":2}'); // during the 2 s backoff
      await jest.advanceTimersByTimeAsync(500);
      expect(calls).toBe(1); // no attempt of its own
      await jest.advanceTimersByTimeAsync(1500);
      expect(calls).toBe(2);
      expect(batches.map((b) => (JSON.parse(b.content.toString()) as Array<{ meter: string }>).map((r) => r.meter))).toEqual([['A', 'B']]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('flushes what is buffered when the worker stops', async () => {
    const stream = await adapter.startStream(ctx({ config, mapping: json() }), handle, hooks, new AbortController().signal);
    conn.message('site/a/readings', '{"meter":"A","value":1}');
    await stream.stop();
    expect(batches).toHaveLength(1);
  });

  describe('messages that arrive while a batch is being processed', () => {
    /** A handler whose FIRST call waits until `release()` — the pipeline being slow while the broker keeps delivering. */
    const slowFirstCall = () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let first = true;
      const handler = async (b: RawBatch): Promise<BatchOutcome> => {
        if (first) {
          first = false;
          await gate;
        }
        batches.push(b);
        return { status: 'processed' };
      };
      return { handler, release };
    };
    const meters = () => batches.map((b) => (JSON.parse(b.content.toString()) as Array<{ meter: string }>).map((r) => r.meter));

    it('hands over every XML / CSV message of a burst — none is left behind in memory until a later message happens to arrive', async () => {
      const { handler, release } = slowFirstCall();
      await adapter.startStream(ctx({ config, mapping: standardFileMapping({ strict: true }) }), handler, hooks, new AbortController().signal);
      for (let i = 0; i < 20; i += 1) conn.message('t', `meter_id,reading_date,reading_value,unit\nM${i},2026-11-19,${i},kWh`);
      await flushPromises();
      expect(batches).toHaveLength(0); // the first one is held, the other 19 wait behind it
      release();
      for (let i = 0; i < 5; i += 1) await flushPromises();
      expect(batches.map((b) => b.content.toString().split('\n')[1].split(',')[0])).toEqual(Array.from({ length: 20 }, (_, i) => `M${i}`));
    });

    it('flushes at once the messages that filled the next batch while one was in progress — it does not wait for the batch timer', async () => {
      const { handler, release } = slowFirstCall();
      const stream = await adapter.startStream(ctx({ config: { ...config, batchMaxMessages: 2 }, mapping: json() }), handler, hooks, new AbortController().signal);
      conn.message('s/a', '{"meter":"A","value":1}');
      conn.message('s/b', '{"meter":"B","value":2}'); // batch 1, held
      conn.message('s/c', '{"meter":"C","value":3}');
      conn.message('s/d', '{"meter":"D","value":4}'); // batch 2 is full while batch 1 is still being processed
      await flushPromises();
      expect(batches).toHaveLength(0);
      release();
      for (let i = 0; i < 5; i += 1) await flushPromises();
      expect(meters()).toEqual([['A', 'B'], ['C', 'D']]); // the batch wait is 5 s: this ran without it
      await stream.stop();
    });

    it('a stop waits for the batch in progress, then flushes what arrived meanwhile, and only then closes the connection (once)', async () => {
      const { handler, release } = slowFirstCall();
      const stream = await adapter.startStream(ctx({ config: { ...config, batchMaxMessages: 1 }, mapping: json() }), handler, hooks, new AbortController().signal);
      conn.message('s/a', '{"meter":"A","value":1}'); // flush starts, held
      conn.message('s/b', '{"meter":"B","value":2}'); // arrives meanwhile
      const stopping = stream.stop();
      const again = stream.stop(); // a second stop shares the first one's work
      await flushPromises();
      expect(conn.ended).toBe(0); // not closed while a batch is still in flight
      release();
      await Promise.all([stopping, again]);
      expect(meters()).toEqual([['A'], ['B']]);
      expect(conn.ended).toBe(1);
    });

    it('a stop with a pipeline that keeps failing gives up after a few rounds and leaves no timer behind', async () => {
      jest.useFakeTimers();
      try {
        let attempts = 0;
        const failing = async (): Promise<BatchOutcome> => {
          attempts += 1;
          throw new Error('database unavailable');
        };
        const stream = await adapter.startStream(ctx({ config: { ...config, batchMaxMessages: 1 }, mapping: json() }), failing, hooks, new AbortController().signal);
        conn.message('s/a', '{"meter":"A","value":1}');
        await jest.advanceTimersByTimeAsync(0);
        const before = attempts;
        expect(before).toBe(1);
        expect(jest.getTimerCount()).toBeGreaterThan(0); // the retry timer is armed
        await stream.stop();
        expect(attempts).toBeGreaterThan(before); // it tried again on the way out…
        expect(attempts).toBeLessThanOrEqual(before + 5); // …a bounded number of times
        expect(conn.ended).toBe(1);
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  it('classifies a broker refusing the credentials as an authentication failure, and refuses a private broker that is not allowlisted before connecting', async () => {
    expect(classifyMqttError(Object.assign(new Error('Connection refused: Bad username or password'), { code: 4 }), 'b').kind).toBe('auth');
    expect(classifyMqttError(Object.assign(new Error('Connection refused: Not authorized'), { code: 5 }), 'b').kind).toBe('auth');
    expect(classifyMqttError(new Error('self-signed certificate'), 'b').kind).toBe('config');
    expect(classifyMqttError(new Error('getaddrinfo ENOTFOUND'), 'b').kind).toBe('transient');
    await adapter.startStream(ctx({ config, mapping: json() }), handle, hooks, new AbortController().signal);
    conn.fail(Object.assign(new Error('Connection refused: Bad username or password'), { code: 4 }));
    expect(hooks.onError).toHaveBeenCalledWith(expect.objectContaining({ kind: 'auth' }));
    let connected = 0;
    const guarded = new MqttReadingAdapter(() => {
      connected += 1;
      return conn;
    });
    await expect(guarded.startStream(ctx({ config: { ...config, brokerUrl: 'mqtt://10.0.0.5:1883' }, mapping: json() }), handle, hooks, new AbortController().signal)).rejects.toMatchObject({ kind: 'config' });
    expect(connected).toBe(0);
  });

  it('validates its configuration', () => {
    expect(adapter.validateConfig({}, {}).map((i) => i.path)).toEqual(expect.arrayContaining(['brokerUrl', 'topics']));
    expect(adapter.validateConfig(config, {})).toEqual([]);
    expect(adapter.validateConfig({ ...config, brokerUrl: 'ws://x:1' }, {})[0].path).toBe('brokerUrl');
    expect(adapter.validateConfig({ ...config, brokerUrl: 'mqtt://u:p@x:1' }, {})[0].message).toMatch(/authentication/);
    expect(adapter.validateConfig({ ...config, topics: ['has space'] }, {})[0].path).toBe('topics');
    expect(adapter.validateConfig(config, { password: 'x' })[0].path).toBe('auth.username');
    expect(adapter.validateConfig(config, { clientCertPem: 'x' })[0].path).toBe('auth.clientCertPem');
    expect(adapter.validateConfig(config, {}, { format: 'xlsx' })[0].path).toBe('mapping.format');
  });
});

// ── the contract itself ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('reading source adapter contract', () => {
  const adapters: ReadingSourceAdapter[] = [new SftpReadingAdapter(() => new FakeSftp()), new RestPullAdapter(), new WebhookReadingAdapter(), new MqttReadingAdapter(() => new FakeMqtt())];

  it.each(adapters.map((a) => [a.key, a] as const))('%s: has a unique key and a descriptor whose mode matches the methods it implements', (_key, adapter) => {
    const d = adapter.describe();
    expect(d.key).toBe(adapter.key);
    expect(d.mode).toBe(adapter.mode);
    expect(d.supportedFormats.length).toBeGreaterThan(0);
    const names = [...d.configFields, ...d.secretFields].map((f) => f.name);
    expect(new Set(names).size).toBe(names.length);
    expect(typeof adapter.testConnection).toBe('function');
    expect(typeof adapter.validateConfig).toBe('function');
    if (adapter.mode === 'pull') expect(typeof adapter.poll).toBe('function');
    if (adapter.mode === 'push') expect(typeof adapter.receive).toBe('function');
    if (adapter.mode === 'stream') expect(typeof adapter.startStream).toBe('function');
  });

  it('the four keys are distinct and an empty configuration is never valid for an adapter that needs one', () => {
    expect(new Set(adapters.map((a) => a.key)).size).toBe(adapters.length);
    for (const adapter of adapters.filter((a) => a.describe().usesNetwork)) expect(adapter.validateConfig({}, {}).length).toBeGreaterThan(0);
  });
});
