/**
 * What went wrong when CCB asked an external system for a page of records, classified so the engine can decide what to do about it and an administrator can read what happened.
 *
 *  - TRANSIENT (`retryable`): a timeout, a dropped connection, HTTP 408 / 425 / 429 / 5xx. The same request may well succeed a moment later, so the engine waits (honouring `Retry-After`) and asks again.
 *  - PERMANENT: HTTP 400 / 401 / 403 / 404 / 410 …, a certificate problem, an address CCB refuses to call, an answer that is not what the connection is configured to produce. Asking again gives the same
 *    answer, so the engine stops at once (and says why) instead of waiting through three delays for nothing.
 *
 * The message is written for a person and is SAFE TO STORE AND SHOW: it never contains a URL, a query string, a header or a credential (see `sanitizeExternalMessage`).
 */
export type ExternalFetchErrorKind = 'unauthorized' | 'forbidden' | 'not_found' | 'rate_limited' | 'server' | 'client' | 'timeout' | 'network' | 'invalid_response' | 'config';

export class ExternalFetchError extends Error {
  constructor(
    message: string,
    readonly kind: ExternalFetchErrorKind,
    readonly retryable: boolean,
    readonly status?: number,
    /** How long the provider asked to wait (`Retry-After`), in milliseconds. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'ExternalFetchError';
  }
}

const MAX_RETRY_AFTER_MS = 60_000;

/** `Retry-After` is either a number of seconds or an HTTP date. Bounded: a provider cannot park a worker for an hour. */
export function parseRetryAfter(value: string | undefined | null, now: number = Date.now()): number | undefined {
  if (!value) return undefined;
  const text = value.trim();
  let ms: number;
  if (/^\d+$/.test(text)) ms = Number(text) * 1000;
  else {
    const at = Date.parse(text);
    if (Number.isNaN(at)) return undefined;
    ms = at - now;
  }
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return Math.min(ms, MAX_RETRY_AFTER_MS);
}

/** The class of an HTTP status the provider answered with (a non-success one). */
export function classifyStatus(status: number): { kind: ExternalFetchErrorKind; retryable: boolean } {
  if (status === 401) return { kind: 'unauthorized', retryable: false };
  if (status === 403) return { kind: 'forbidden', retryable: false };
  if (status === 404 || status === 410) return { kind: 'not_found', retryable: false };
  if (status === 429) return { kind: 'rate_limited', retryable: true };
  if (status === 408 || status === 425) return { kind: 'timeout', retryable: true };
  if (status >= 500) return { kind: 'server', retryable: true };
  return { kind: 'client', retryable: false };
}

/**
 * Text that is safe to keep: with every URL reduced to its path, every credential-looking token and every secret the caller knows removed, and a bounded length. Applied to anything that came from the
 * network or from an exception before it is stored in a sync result, a log line or an API answer.
 */
export function sanitizeExternalMessage(text: string, secrets: ReadonlyArray<string | undefined | null> = [], max = 300): string {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (secret && secret.length >= 6) out = out.split(secret).join('[hidden]');
  }
  // https://host/path?query → [address]/path  (the host and every query string can carry a secret)
  out = out.replace(/\bhttps?:\/\/[^\s/?#"')]+([^\s?#"')]*)(\?[^\s"')]*)?/gi, (_match, path: string) => `[address]${path}`);
  // Bearer / Basic credentials and the usual key shapes (JWTs, sb_secret_ / sb_publishable_ keys, long hex or base64 runs)
  out = out
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [hidden]')
    .replace(/\bsb_(?:secret|publishable)_[A-Za-z0-9_-]+/g, '[hidden]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[hidden]')
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, '[hidden]')
    .replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, '[hidden]');
  out = out.replace(/\s+/g, ' ').trim();
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

/** The common shape of a structured error body: a machine code, a message and, sometimes, a hint and details. */
interface StructuredErrorBody {
  code?: string;
  message?: string;
  hint?: string | null;
  details?: string | null;
}

/** What a provider's structured error body says (`{ code, message, hint, details }`), as one safe sentence — undefined when the body is not one. Written from the provider's own fields, scrubbed of anything secret-like. */
export function describeErrorBody(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  const error = body as StructuredErrorBody;
  if (typeof error.message !== 'string' || error.message.trim() === '') return undefined;
  const parts = [error.code ? `${error.code}: ${error.message}` : error.message];
  if (typeof error.hint === 'string' && error.hint.trim() !== '') parts.push(`Hint: ${error.hint}`);
  return sanitizeExternalMessage(parts.join(' '), [], 260);
}

const TRANSIENT_NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND', 'UND_ERR_SOCKET']);

/** Any error thrown while a request was being made (the SSRF guard, a socket, a timeout) as a classified one. An error that is already classified is returned unchanged. */
export function classifyNetworkError(error: unknown, secrets: ReadonlyArray<string | undefined | null> = []): ExternalFetchError {
  if (error instanceof ExternalFetchError) return error;
  const err = error as { name?: string; code?: string; message?: string };
  // The SSRF guard is recognised by its name, not `instanceof`: the guard lives in another module, which a spec may replace wholesale.
  if (err?.name === 'SafeTargetError') {
    // The guard's own sentence ("This address is not reachable from here.") — callers and screens recognise its wording, and it names no host.
    return new ExternalFetchError(String(err.message ?? 'This address is not reachable from here.'), 'config', false);
  }
  const message = String(err?.message ?? '');
  if (err?.name === 'AbortError' || message === 'timeout' || err?.code === 'ETIMEDOUT') {
    return new ExternalFetchError('The external system did not answer in time.', 'timeout', true);
  }
  if (/too large/i.test(message)) {
    return new ExternalFetchError('The external system sent an answer that is too large to read (more than 5 MiB for one page). Use a smaller page size.', 'invalid_response', false);
  }
  if (/certificate|CERT_|self.signed|unable to verify|altnames|ERR_TLS/i.test(`${err?.code ?? ''} ${message}`)) {
    return new ExternalFetchError("The external system's security certificate was not accepted.", 'config', false);
  }
  if (err?.code && TRANSIENT_NETWORK_CODES.has(err.code)) {
    const reason = err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN' ? 'its address could not be found' : 'the connection was refused or dropped';
    return new ExternalFetchError(`The external system could not be reached: ${reason}.`, 'network', true);
  }
  return new ExternalFetchError(sanitizeExternalMessage(message || 'The request to the external system failed.', secrets), 'network', true);
}

/** Whether a failed page request is worth repeating. An error the engine does not know (the test adapter's, for one) is repeated, as it always was. */
export function isRetryableFetchError(error: unknown): boolean {
  if (error instanceof ExternalFetchError) return error.retryable;
  // The SSRF guard refusing an address is the same on every try.
  if ((error as { name?: string })?.name === 'SafeTargetError') return false;
  return true;
}
