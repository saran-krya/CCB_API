import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ADAPTER_KEYS } from '../../reading-ingestion/reading-source.constants';
import { RawBatch } from '../../reading-ingestion/raw-payload.service';
import { resolveAllowedHost } from './network-guard';
import {
  AdapterDescriptor,
  AdapterError,
  BatchHandler,
  ConfigIssue,
  ConnectionTestResult,
  ReadingSourceAdapter,
  requireText,
  SourceContext,
  StreamHandle,
  StreamHooks,
} from './reading-source-adapter.interface';

export interface MqttConnectOptions {
  clientId: string;
  username?: string;
  password?: string;
  clean: boolean;
  keepalive: number;
  reconnectPeriod: number;
  connectTimeout: number;
  rejectUnauthorized: boolean;
  servername?: string;
  ca?: string;
  cert?: string;
  key?: string;
}

/** The slice of an MQTT client the adapter needs — a seam so the adapter is exercised without a broker, and so the `mqtt` library is only ever loaded by the
 *  separate worker process (never by the HTTP API, which never opens a subscription). */
export interface MqttConnection {
  onConnect(cb: () => void): void;
  onMessage(cb: (topic: string, payload: Buffer) => void): void;
  onError(cb: (err: Error & { code?: number | string }) => void): void;
  subscribe(topics: Array<{ topic: string; qos: 0 | 1 | 2 }>): Promise<void>;
  end(): Promise<void>;
}

export type MqttConnector = (url: string, options: MqttConnectOptions) => MqttConnection;
export const MQTT_CONNECTOR = Symbol('MQTT_CONNECTOR');

/** The real connector: loads the `mqtt` library on first use. */
export const defaultMqttConnector: MqttConnector = (url, options) => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { connect } = require('mqtt') as typeof import('mqtt');
  const client = connect(url, options as never);
  return {
    onConnect: (cb) => void client.on('connect', () => cb()),
    onMessage: (cb) => void client.on('message', (topic, payload) => cb(topic, payload)),
    onError: (cb) => void client.on('error', (err) => cb(err as never)),
    subscribe: (topics) =>
      new Promise<void>((resolve, reject) => {
        const map: Record<string, { qos: 0 | 1 | 2 }> = {};
        for (const t of topics) map[t.topic] = { qos: t.qos };
        client.subscribe(map, (err) => (err ? reject(err) : resolve()));
      }),
    end: () => new Promise<void>((resolve) => void client.end(false, {}, () => resolve())),
  };
};

const BATCH_DEFAULT_MESSAGES = 100;
const BATCH_DEFAULT_WAIT_SECONDS = 30;
const MAX_BUFFERED_MESSAGES = 10_000;
const MAX_FLUSH_RETRIES = 6;

/** A broker's refusal of our credentials: MQTT 3.1.1 CONNACK 4 / 5 (bad credentials / not authorised) or the matching MQTT 5 reasons. */
export function classifyMqttError(err: Error & { code?: number | string }, what: string): AdapterError {
  const code = typeof err.code === 'number' ? err.code : Number(err.code);
  if (code === 4 || code === 5 || code === 134 || code === 135 || /not authori[sz]ed|bad user ?name or password|identifier rejected/i.test(err.message)) {
    return new AdapterError('auth', `${what}: the broker refused the credentials. The source is paused until an administrator tests the connection again.`);
  }
  if (/certificate|self[- ]signed|tls|ssl/i.test(err.message)) return new AdapterError('config', `${what}: the TLS handshake failed (${err.message.slice(0, 120)}).`);
  return new AdapterError('transient', `${what}: ${err.message.slice(0, 200) || String(err.code ?? 'connection error')}`);
}

interface Buffered {
  topic: string;
  payload: Buffer;
  receivedAt: Date;
}

/**
 * Subscribes to an MQTT broker and turns what arrives into raw batches. It runs ONLY inside the separate worker process (decision D7) — the HTTP API never
 * opens a subscription — through the same adapter contract as every other source (`startStream`). A broker on a private / LAN address must be in the source's
 * allowlist; TLS (`mqtts://`) is verified by default; the client id is stable and the session persistent, so QoS 1 messages published while the worker is down
 * are delivered when it returns. JSON messages are grouped into batches (by count or by time); XML / CSV messages are one batch each. A batch that cannot
 * be handled is kept and retried with backoff, never dropped silently.
 */
@Injectable()
export class MqttReadingAdapter implements ReadingSourceAdapter {
  readonly key = ADAPTER_KEYS.MQTT;
  readonly mode = 'stream' as const;
  private readonly logger = new Logger(MqttReadingAdapter.name);
  private readonly connector: MqttConnector;

  constructor(@Optional() @Inject(MQTT_CONNECTOR) connector?: MqttConnector) {
    this.connector = connector ?? defaultMqttConnector;
  }

  describe(): AdapterDescriptor {
    return {
      key: this.key,
      label: 'MQTT (stream)',
      description: 'Subscribes to topics on an MQTT broker and maps the messages to readings. Runs in the separate MQTT worker process, never in the web API.',
      mode: this.mode,
      supportedFormats: ['json', 'xml', 'csv'],
      configFields: [
        { name: 'brokerUrl', connection: true, label: 'Broker URL', type: 'text', required: true, placeholder: 'mqtts://broker.example.com:8883', help: 'mqtt:// or mqtts:// (TLS).' },
        { name: 'topics', connection: true, label: 'Topics', type: 'list', required: true, help: 'One or more topic filters, e.g. site/+/readings.' },
        { name: 'qos', advanced: true, label: 'QoS', type: 'select', default: '1', options: [{ value: '0', label: '0 — at most once' }, { value: '1', label: '1 — at least once' }, { value: '2', label: '2 — exactly once' }] },
        { name: 'clientId', advanced: true, connection: true, label: 'Client id', type: 'text', help: 'Default: a stable id derived from the source code.' },
        { name: 'clean', advanced: true, label: 'Clean session (off keeps queued QoS 1 messages while the worker is down)', type: 'boolean', default: false },
        { name: 'keepaliveSeconds', advanced: true, label: 'Keep-alive (seconds)', type: 'number', default: 60 },
        { name: 'batchMaxMessages', advanced: true, label: 'Batch size (messages)', type: 'number', default: BATCH_DEFAULT_MESSAGES },
        { name: 'batchMaxWaitSeconds', advanced: true, label: 'Batch wait (seconds)', type: 'number', default: BATCH_DEFAULT_WAIT_SECONDS },
        { name: 'rejectUnauthorized', advanced: true, connection: true, label: 'Verify the broker certificate', type: 'boolean', default: true },
        { name: 'caPem', advanced: true, connection: true, label: 'Broker CA certificate (PEM)', type: 'textarea', help: 'Only for a broker whose certificate is not signed by a public authority.' },
      ],
      secretFields: [
        { name: 'username', label: 'Username', type: 'text' },
        { name: 'password', label: 'Password', type: 'text' },
        { name: 'clientCertPem', advanced: true, label: 'Client certificate (PEM)', type: 'textarea' },
        { name: 'clientKeyPem', advanced: true, label: 'Client private key (PEM)', type: 'textarea' },
      ],
      capabilities: { checkpoint: false, acknowledge: false, expectedDeliveries: true, testConnection: true },
      usesNetwork: true,
    };
  }

  validateConfig(config: Record<string, unknown>, auth: Record<string, unknown>, mapping?: { format?: string } | null): ConfigIssue[] {
    const issues: ConfigIssue[] = [];
    const url = requireText(config, 'brokerUrl', issues, 'The broker URL');
    if (url) {
      try {
        const u = new URL(url);
        if (u.protocol !== 'mqtt:' && u.protocol !== 'mqtts:') issues.push({ path: 'brokerUrl', message: 'Use mqtt:// or mqtts:// (WebSockets are not supported).' });
        if (!u.hostname) issues.push({ path: 'brokerUrl', message: 'The broker URL has no host.' });
        if (u.username || u.password) issues.push({ path: 'brokerUrl', message: 'Put credentials in the authentication, not in the URL.' });
      } catch {
        issues.push({ path: 'brokerUrl', message: 'The broker URL is not valid.' });
      }
    }
    const topics = config.topics;
    if (!Array.isArray(topics) || topics.length === 0 || topics.length > 20 || topics.some((t) => typeof t !== 'string' || !t.trim() || t.length > 200 || /[\0\s]/.test(t))) {
      issues.push({ path: 'topics', message: 'List 1-20 topic filters (no spaces).' });
    }
    if (config.qos !== undefined && !['0', '1', '2', 0, 1, 2].includes(config.qos as never)) issues.push({ path: 'qos', message: 'QoS must be 0, 1 or 2.' });
    for (const [key, max] of [['keepaliveSeconds', 3600], ['batchMaxMessages', 5000], ['batchMaxWaitSeconds', 600]] as const) {
      const v = config[key];
      if (v !== undefined && (!Number.isInteger(v) || (v as number) < 1 || (v as number) > max)) issues.push({ path: key, message: `${key} must be 1-${max}.` });
    }
    if (config.clientId !== undefined && (typeof config.clientId !== 'string' || !/^[A-Za-z0-9._:-]{1,64}$/.test(config.clientId))) issues.push({ path: 'clientId', message: 'The client id must be 1-64 letters, digits or . _ : -' });
    if (config.caPem !== undefined && typeof config.caPem === 'string' && config.caPem.trim() && !/BEGIN CERTIFICATE/.test(config.caPem)) issues.push({ path: 'caPem', message: 'The CA certificate must be PEM.' });
    if (auth.password && !auth.username) issues.push({ path: 'auth.username', message: 'A password needs a username.' });
    if ((auth.clientCertPem && !auth.clientKeyPem) || (!auth.clientCertPem && auth.clientKeyPem)) issues.push({ path: 'auth.clientCertPem', message: 'A client certificate needs its private key (and vice versa).' });
    if (mapping?.format === 'xlsx') issues.push({ path: 'mapping.format', message: 'An MQTT message cannot be an Excel workbook: use json, xml or csv.' });
    return issues;
  }

  private async options(ctx: SourceContext, suffix = ''): Promise<{ url: string; options: MqttConnectOptions }> {
    const u = new URL(String(ctx.config.brokerUrl));
    const port = u.port ? Number(u.port) : u.protocol === 'mqtts:' ? 8883 : 1883;
    const pinned = await resolveAllowedHost(u.hostname, port, ctx.allowlist); // the guard's verdict; connect to exactly that address
    const tls = u.protocol === 'mqtts:';
    const pinnedHost = pinned.includes(':') ? `[${pinned}]` : pinned;
    return {
      url: `${u.protocol}//${pinnedHost}:${port}`,
      options: {
        clientId: `${String(ctx.config.clientId || `ccb-reading-${ctx.source.code}`).slice(0, 56)}${suffix}`,
        username: ctx.auth.username ? String(ctx.auth.username) : undefined,
        password: ctx.auth.password ? String(ctx.auth.password) : undefined,
        clean: suffix ? true : ctx.config.clean === true,
        keepalive: Number(ctx.config.keepaliveSeconds ?? 60),
        reconnectPeriod: 5000,
        connectTimeout: 30_000,
        rejectUnauthorized: ctx.config.rejectUnauthorized !== false,
        ...(tls ? { servername: u.hostname } : {}),
        ...(typeof ctx.config.caPem === 'string' && ctx.config.caPem.trim() ? { ca: ctx.config.caPem } : {}),
        ...(ctx.auth.clientCertPem ? { cert: String(ctx.auth.clientCertPem), key: String(ctx.auth.clientKeyPem) } : {}),
      },
    };
  }

  async testConnection(ctx: SourceContext): Promise<ConnectionTestResult> {
    const started = Date.now();
    const { url, options } = await this.options(ctx, `-test-${Math.random().toString(36).slice(2, 8)}`);
    const connection = this.connector(url, { ...options, reconnectPeriod: 0 });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new AdapterError('transient', 'The broker did not answer within 15 seconds.')), 15_000);
        connection.onConnect(() => {
          clearTimeout(timer);
          resolve();
        });
        connection.onError((err) => {
          clearTimeout(timer);
          reject(classifyMqttError(err, 'MQTT broker'));
        });
      });
      return { ok: true, message: 'Connected to the broker. Nothing was subscribed or ingested.', latencyMs: Date.now() - started };
    } finally {
      await connection.end().catch(() => undefined);
    }
  }

  async startStream(ctx: SourceContext, handle: BatchHandler, hooks: StreamHooks, signal: AbortSignal): Promise<StreamHandle> {
    const { url, options } = await this.options(ctx);
    const topics = (ctx.config.topics as string[]).map((topic) => ({ topic, qos: Number(ctx.config.qos ?? 1) as 0 | 1 | 2 }));
    const maxMessages = Number(ctx.config.batchMaxMessages ?? BATCH_DEFAULT_MESSAGES);
    const maxWaitMs = Number(ctx.config.batchMaxWaitSeconds ?? BATCH_DEFAULT_WAIT_SECONDS) * 1000;
    const format = ctx.mapping?.format ?? 'json';

    const buffer: Buffered[] = [];
    let timer: NodeJS.Timeout | null = null;
    let retryTimer: NodeJS.Timeout | null = null;
    let retries = 0;
    /** The flush in progress, if any: a stop waits for it, and messages that arrive meanwhile are flushed when it ends. */
    let inFlight: Promise<void> | null = null;
    let stopped = false;

    const toBatches = (items: Buffered[]): RawBatch[] => {
      if (format !== 'json') {
        const type = format === 'xml' ? 'application/xml' : 'text/csv';
        return items.map((m) => ({ batchKey: `mqtt ${m.topic} ${m.receivedAt.toISOString()}`, content: m.payload, contentType: type, fileName: null, receivedAt: m.receivedAt, sourceRefs: { transport: 'mqtt', topic: m.topic } }));
      }
      const records: unknown[] = [];
      let invalid = 0;
      for (const m of items) {
        try {
          const parsed = JSON.parse(m.payload.toString('utf8'));
          for (const element of Array.isArray(parsed) ? parsed : [parsed]) {
            records.push(element !== null && typeof element === 'object' && !Array.isArray(element) ? { ...element, _topic: m.topic, _receivedAt: m.receivedAt.toISOString() } : element);
          }
        } catch {
          invalid += 1;
        }
      }
      if (invalid > 0) this.logger.warn(`${ctx.source.code}: ${invalid} MQTT message(s) were not valid JSON and were skipped`);
      if (records.length === 0) return [];
      return [{ batchKey: `mqtt ${items[0].receivedAt.toISOString()} ×${items.length}`, content: Buffer.from(JSON.stringify(records)), contentType: 'application/json', fileName: null, receivedAt: items[0].receivedAt, sourceRefs: { transport: 'mqtt', topics: [...new Set(items.map((m) => m.topic))].join(',').slice(0, 400), messages: String(items.length) } }];
    };

    const flushOnce = async (): Promise<void> => {
      if (timer) clearTimeout(timer);
      timer = null;
      const items = buffer.splice(0, buffer.length);
      try {
        for (const batch of toBatches(items)) await handle(batch);
        retries = 0;
      } catch (err) {
        // keep the messages and try again later — never drop them silently
        buffer.unshift(...items);
        if (buffer.length > MAX_BUFFERED_MESSAGES) {
          buffer.splice(0, buffer.length - MAX_BUFFERED_MESSAGES);
          hooks.onError(new AdapterError('permanent', `More than ${MAX_BUFFERED_MESSAGES} MQTT messages are waiting to be processed: the oldest were dropped.`));
        }
        retries += 1;
        if (retries > MAX_FLUSH_RETRIES) {
          hooks.onError(new AdapterError('permanent', `MQTT messages could not be processed after ${MAX_FLUSH_RETRIES} attempts: ${err instanceof Error ? err.message : String(err)}`));
          retries = 0;
        }
        if (retryTimer) clearTimeout(retryTimer); // never two retries armed at once (a stop retries on its own, outside the backoff)
        retryTimer = setTimeout(() => {
          retryTimer = null;
          void flush();
        }, Math.min(60_000, 2000 * 2 ** (retries - 1)));
      }
    };

    /** One flush at a time. A caller that arrives during a flush gets that flush's promise; whatever was buffered meanwhile (it has no timer of its own) is flushed
     *  as soon as the running flush ends — otherwise messages already acknowledged to the broker would sit in memory until some later message arrived. */
    const flush = (): Promise<void> => {
      if (inFlight) return inFlight;
      if (buffer.length === 0 || stopped) return Promise.resolve();
      inFlight = flushOnce().finally(() => {
        inFlight = null;
        if (buffer.length > 0 && !stopped && !retryTimer) {
          if (format !== 'json' || buffer.length >= maxMessages) void flush();
          else schedule();
        }
      });
      return inFlight;
    };

    function schedule(): void {
      if (!timer && !retryTimer) timer = setTimeout(() => void flush(), maxWaitMs);
    }

    const connection = this.connector(url, options);
    connection.onConnect(() => {
      hooks.onConnected();
      connection.subscribe(topics).catch((err: Error) => hooks.onError(classifyMqttError(err, 'MQTT subscribe')));
    });
    connection.onError((err) => hooks.onError(classifyMqttError(err, 'MQTT broker')));
    connection.onMessage((topic, payload) => {
      hooks.onMessage();
      buffer.push({ topic, payload, receivedAt: ctx.now() });
      if (retryTimer) return; // a failed batch is waiting for its backoff: that retry takes everything buffered, the failing pipeline is not hammered per message
      if (format !== 'json' || buffer.length >= maxMessages) void flush();
      else schedule();
    });

    const clearTimers = (): void => {
      if (timer) clearTimeout(timer);
      if (retryTimer) clearTimeout(retryTimer);
      timer = retryTimer = null;
    };
    const stopOnce = async (): Promise<void> => {
      clearTimers();
      // a stop must not strand what is buffered: wait for the flush in progress (the one that ends may start another for what arrived meanwhile), then flush
      // what is left. A few rounds only — if the pipeline keeps failing the remainder is lost with the process (mqtt.js acknowledges a QoS 1 message when it
      // RECEIVES it), which is logged rather than hidden.
      for (let round = 0; round < 5; round += 1) {
        if (inFlight) {
          await inFlight.catch(() => undefined);
          continue;
        }
        if (buffer.length === 0) break;
        await flush().catch(() => undefined);
      }
      stopped = true;
      clearTimers(); // a failed round arms the retry timer again; nothing may keep the process alive after a stop
      if (buffer.length > 0) this.logger.warn(`${ctx.source.code}: stopping with ${buffer.length} MQTT message(s) that could not be processed`);
      await connection.end().catch(() => undefined);
    };
    /** Idempotent: a second stop (the abort signal plus an explicit call) shares the first one's work instead of ending the connection twice. */
    let stopping: Promise<void> | null = null;
    const handleStop = (): Promise<void> => (stopping ??= stopOnce());
    signal.addEventListener('abort', () => void handleStop(), { once: true });
    return { stop: handleStop };
  }
}
