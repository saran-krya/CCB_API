import { MappingConfig, PayloadFormat } from '../../reading-ingestion/mapping/mapping.types';
import { RawBatch } from '../../reading-ingestion/raw-payload.service';
import { AllowlistEntry, ErrorKind } from '../../reading-ingestion/reading-source.constants';

/**
 * The ONE contract every reading source type implements (SFTP, REST pull, webhook push, MQTT stream, and any future HES / MDM adapter). An adapter is
 * TRANSPORT ONLY: it gets bytes from the source (or receives them) and hands them over as `RawBatch`es. Parsing, field mapping, unit conversion, validation,
 * duplicate / conflict handling and approval are done once, for every source, downstream — so adding a source type means adding one class and registering it;
 * the ingestion core is never touched.
 *
 * Three modes share the contract: `pull` (the scheduler asks: `poll`), `push` (the source calls CCB: `receive`) and `stream` (a long-lived subscription run by
 * the separate worker process: `startStream`). Nothing about a vendor lives here: a vendor is a configured source, not code.
 */

export type AdapterMode = 'pull' | 'push' | 'stream';

/** A failure as the runner needs to treat it: `transient` is retried with backoff; `auth` is NEVER retried (it can lock the account) and pauses the source;
 *  `permanent` / `config` are not retried either. */
export class AdapterError extends Error {
  constructor(
    public readonly kind: ErrorKind,
    message: string,
    /** How long the source asked us to wait before asking again (`Retry-After` on a 429 / 503), in milliseconds, bounded. The runner waits at least this long before it retries. */
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'AdapterError';
  }
}

export interface ConfigIssue {
  path: string;
  message: string;
}

/** "Shown only while another field of the same form has this value" — the form hides what does not apply instead of asking for it (the API key of a source that signs in with a bearer token). */
export interface FieldCondition {
  /** The other field: a setting or a credential of the same source. */
  field: string;
  /** Shown while that field equals this value (or any of these). */
  equals?: string | boolean | Array<string | boolean>;
  /** Shown while that field does NOT equal this value — an unset field counts as its default. */
  notEquals?: string | boolean;
  /** Shown while that field has a value. */
  filled?: boolean;
}

export interface FieldDescriptor {
  name: string;
  label: string;
  type: 'text' | 'number' | 'boolean' | 'select' | 'list' | 'textarea' | 'json';
  required?: boolean;
  /** True for a setting of the source's CONNECTION — where it connects and how securely (server address / URL, port, folder, headers, certificates, topics). Only the platform
   *  administrator (READING_SOURCE_CONNECTION_MANAGE) sets or sees these; every other setting is a business setting of the source. Every secret field is a connection setting by definition. */
  connection?: boolean;
  /** Needed only now and then (a limit, a timeout, a certificate): the form folds it into "Advanced settings" instead of showing it by default. Where it is shown — never what it means or whether it is checked. */
  advanced?: boolean;
  /** The form shows this field only while the condition holds; a field that is hidden is not asked for and is dropped from the form. The adapter still checks what it receives. */
  showWhen?: FieldCondition;
  help?: string;
  placeholder?: string;
  default?: unknown;
  options?: Array<{ value: string; label: string }>;
}

/** What the admin console needs to draw a configuration form for the adapter — the form is generated from this, not hard-coded per source type. */
export interface AdapterDescriptor {
  key: string;
  label: string;
  description: string;
  mode: AdapterMode;
  supportedFormats: PayloadFormat[];
  /** Non-secret settings (stored as plain JSON). */
  configFields: FieldDescriptor[];
  /** Secret settings (stored encrypted, write-only: never returned). */
  secretFields: FieldDescriptor[];
  capabilities: { checkpoint: boolean; acknowledge: boolean; expectedDeliveries: boolean; testConnection: boolean };
  /** True when the adapter needs a network address from the administrator (and therefore the private-host allowlist applies). */
  usesNetwork: boolean;
}

/** Everything an adapter may know about the source it is serving. Secrets arrive decrypted for the one call and live nowhere else. */
export interface SourceContext {
  source: { id: number; code: string; name: string; timezone: string; isLegacy: boolean };
  config: Record<string, unknown>;
  auth: Record<string, unknown>;
  allowlist: AllowlistEntry[];
  /** The validated mapping — for adapters that need to read the payload they fetched (e.g. to follow pagination). */
  mapping: MappingConfig | null;
  checkpoint: Record<string, unknown> | null;
  now: () => Date;
}

export interface ConnectionTestResult {
  ok: boolean;
  message: string;
  latencyMs: number;
  details?: Record<string, unknown>;
}

/** What became of a batch the adapter handed over, so the adapter can acknowledge it at the source (SFTP: move it to processed / failed / duplicate). */
export interface BatchOutcome {
  status: 'processed' | 'failed' | 'duplicate';
  message?: string;
}

export type BatchHandler = (batch: RawBatch) => Promise<BatchOutcome>;

export interface PollResult {
  /** Where the next incremental pull resumes. */
  checkpoint?: Record<string, unknown>;
  /** Items the adapter skipped on purpose (e.g. a `_TEST` file), for the run summary. */
  skipped?: string[];
}

export interface PushInput {
  rawBody: Buffer;
  headers: Record<string, string | undefined>;
}

export interface StreamHooks {
  onConnected(): void;
  /** One message arrived (the heartbeat of the source). */
  onMessage(): void;
  onError(error: AdapterError): void;
}

export interface StreamHandle {
  stop(): Promise<void>;
}

export interface ReadingSourceAdapter {
  readonly key: string;
  readonly mode: AdapterMode;
  describe(): AdapterDescriptor;
  /** Static checks of the configuration (no network). */
  validateConfig(config: Record<string, unknown>, auth: Record<string, unknown>, mapping?: MappingConfig | null): ConfigIssue[];
  /** A real, read-only reachability / authentication check. Never ingests anything. */
  testConnection(ctx: SourceContext): Promise<ConnectionTestResult>;
  /** pull: fetch what is new and hand every batch to `handle`, acknowledging it at the source according to the outcome. */
  poll?(ctx: SourceContext, handle: BatchHandler): Promise<PollResult>;
  /** push: verify the sender and turn the request into one batch. Throws AdapterError('auth') when the signature does not verify. */
  receive?(ctx: SourceContext, input: PushInput): RawBatch;
  /** push: the largest request body (bytes) this source accepts. The server reads no more than this BEFORE the sender has been authenticated. */
  maxBodyBytes?(config: Record<string, unknown>): number;
  /** stream: subscribe and call `handle` per batch until `signal` aborts. */
  startStream?(ctx: SourceContext, handle: BatchHandler, hooks: StreamHooks, signal: AbortSignal): Promise<StreamHandle>;
}

export const READING_SOURCE_ADAPTERS = Symbol('READING_SOURCE_ADAPTERS');

/** Shared helper for adapter validation. */
export function requireText(config: Record<string, unknown>, key: string, issues: ConfigIssue[], label = key): string | null {
  const value = config[key];
  if (typeof value !== 'string' || value.trim() === '') {
    issues.push({ path: key, message: `${label} is required.` });
    return null;
  }
  return value.trim();
}

/** The adapter's own network error → AdapterError classification, shared so every adapter treats the same failure the same way. */
export function classifyNetworkError(err: unknown, what: string): AdapterError {
  if (err instanceof AdapterError) return err;
  const code = (err as { code?: string })?.code;
  const message = err instanceof Error ? err.message : String(err);
  if (/not reachable from here/i.test(message)) return new AdapterError('config', `${what}: the address is not reachable from here. A private (LAN) address must be approved for this source in its network allowlist.`);
  if (/could not be resolved/i.test(message) || code === 'ENOTFOUND') return new AdapterError('transient', `${what}: the host name could not be resolved.`);
  if (code && ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE'].includes(code)) return new AdapterError('transient', `${what}: ${code}.`);
  if ((err as { name?: string })?.name === 'AbortError' || /timeout|timed out/i.test(message)) return new AdapterError('transient', `${what}: the request timed out.`);
  return new AdapterError('transient', `${what}: ${message.slice(0, 200)}`);
}
