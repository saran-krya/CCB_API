import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

/**
 * The ONE SSRF-guarded outbound HTTP layer of the integration modules: `resolveSafeTarget` (the guard), `safeFetch` (GenericRestAdapter's paginated fetch), `safeFetchBytes` (reading sources'
 * raw payloads) and `probeEndpoint` (the Integration Sources "Test connection" — see modules/integration/connection-test, which decides what a probe's answer MEANS; this layer only performs a
 * genuine network call and reports what came back). Nothing here fabricates a response.
 *
 * Because the admin supplies the target URL, this is a textbook SSRF surface even though only a SUPER_ADMIN
 * (already a highly trusted role) can reach it: `resolveSafeTarget` rejects anything other than http(s), and
 * rejects a hostname that resolves to a loopback/private/link-local/multicast/reserved address (including the
 * 169.254.169.254 cloud metadata endpoint) before any request is made. Redirects are never followed — a
 * redirect to an internal address would otherwise bypass the same check.
 *
 * **DNS-rebinding note (fixed):** an earlier version resolved+validated a hostname via `dns.lookup()` and then
 * called the global `fetch()` with the ORIGINAL HOSTNAME still in the URL — `fetch` (undici) independently
 * re-resolves that hostname at connect time, so a second, attacker-influenced DNS answer (a short-TTL record
 * that changes between the two lookups) could point the actual connection at a private/internal address the
 * check had already "passed". `safeFetch` below closes this by connecting directly to the SAME IP address
 * `resolveSafeTarget` validated (via Node's `http`/`https` client with an explicit `host`), never re-resolving
 * the hostname a second time — the `Host` header and TLS `servername` still carry the real hostname, so
 * virtual-hosted servers and certificate validation work exactly as they would with a normal request.
 */

export type TestConnectionAuthType = 'none' | 'api_key' | 'bearer' | 'basic';

export interface TestConnectionInput {
  baseUrl: string;
  authType?: TestConnectionAuthType;
  apiKey?: string;
  apiKeyHeader?: string;
  bearerToken?: string;
  basicUsername?: string;
  basicPassword?: string;
  headers?: Record<string, string>;
}


/** What `safeFetch` resolves with — intentionally `fetch`-`Response`-shaped (`.ok`/`.status`/`.json()`) so
 *  every existing caller (this file's own `testHttpConnection`, and `GenericRestAdapter.fetchPage`) keeps
 *  working unchanged; the whole body is already read into memory (capped by `MAX_RESPONSE_BYTES`) by the time
 *  this is returned, so `.json()` here is synchronous-under-the-hood and never performs further I/O. */
export interface SafeResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  /** The response headers, names in lower case (absent on a response a test double built without any). Read for `Retry-After` and for a provider's own count header. */
  headers?: Record<string, string>;
}

const REQUEST_TIMEOUT_MS = 5000;
const DEFAULT_API_KEY_HEADER = 'X-API-Key';
/** A misbehaving or malicious endpoint must never be able to exhaust process memory just because a
 *  SUPER_ADMIN pointed a source at it — same reasoning as `MAX_PAGE_SIZE` bounding how many records one
 *  adapter page may return. 5 MiB comfortably covers any reasonable paginated-records response. */
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true; // malformed -> refuse, don't guess
  const [a, b] = parts;
  if (a === 127) return true; // loopback
  if (a === 10) return true; // private
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true; // private
  if (a === 169 && b === 254) return true; // link-local, incl. cloud metadata (169.254.169.254)
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
  if (a === 0) return true; // "this network"
  if (a >= 224) return true; // multicast + reserved (224.0.0.0/4) and 240.0.0.0/4 + broadcast
  return false;
}

/** The eight 16-bit groups of an IPv6 address in ANY textual form (`::` compression, an embedded dotted IPv4, mixed case), or null when it is not one. Node's own URL parser rewrites a
 *  dotted-decimal IPv4-mapped literal into hex groups (`new URL('http://[::ffff:169.254.169.254]/').hostname === '[::ffff:a9fe:a9fe]'`), so the guard works on the groups, never on the text. */
function ipv6Hextets(ip: string): number[] | null {
  let text = ip.toLowerCase();
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone);
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const octets = dotted[2].split('.').map(Number);
    if (octets.some((n) => !(n >= 0 && n <= 255))) return null;
    text = `${dotted[1]}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const compressed = 8 - head.length - tail.length;
  if (halves.length === 1 ? compressed !== 0 : compressed < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? compressed : 0).fill('0'), ...tail];
  if (groups.length !== 8) return null;
  const hextets = groups.map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : Number.NaN));
  return hextets.some(Number.isNaN) ? null : hextets;
}

/**
 * Which class an IPv6 address is in. The forms that CARRY an IPv4 address — IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96), SIIT (::ffff:0:0:0/96), NAT64 (64:ff9b::/96) and 6to4 (2002::/16)
 * — are judged by the IPv4 address inside them (so `64:ff9b::a9fe:a9fe` is the cloud metadata address, and a NAT64 address of a public IPv4 host still works on an IPv6-only network). Site-local,
 * Teredo, the local-use NAT64 prefix, documentation and discard-only space, multicast and link-local are never connected to; unique-local is private; an address that cannot be read is refused.
 */
function classifyIpv6(ip: string): AddressClass {
  const h = ipv6Hextets(ip);
  if (!h) return 'never';
  const zero = (from: number, to: number): boolean => h.slice(from, to).every((group) => group === 0);
  const embedded = (high: number, low: number): AddressClass => classifyIpv4(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
  if (zero(0, 8)) return 'never'; // :: (unspecified)
  if (zero(0, 7) && h[7] === 1) return 'private'; // ::1 (loopback)
  if (zero(0, 5) && h[5] === 0xffff) return embedded(h[6], h[7]); // IPv4-mapped
  if (zero(0, 6)) return embedded(h[6], h[7]); // IPv4-compatible
  if (zero(0, 4) && h[4] === 0xffff && h[5] === 0) return embedded(h[6], h[7]); // SIIT
  if (h[0] === 0x64 && h[1] === 0xff9b) {
    if (zero(2, 6)) return embedded(h[6], h[7]); // NAT64 (well-known prefix)
    if (h[2] === 1) return 'never'; // NAT64 (local-use prefix): the IPv4 address cannot be told
  }
  if (h[0] === 0x2002) return embedded(h[1], h[2]); // 6to4
  if (h[0] === 0x2001 && (h[1] === 0 || h[1] === 0xdb8)) return 'never'; // Teredo, documentation
  if (h[0] === 0x100 && zero(1, 4)) return 'never'; // discard-only
  if ((h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xffc0) === 0xfec0) return 'never'; // link-local, site-local
  if ((h[0] & 0xff00) === 0xff00) return 'never'; // multicast
  if ((h[0] & 0xfe00) === 0xfc00) return 'private'; // unique local
  return 'public';
}

function isPrivateOrReservedIpv6(ip: string): boolean {
  return classifyIpv6(ip) !== 'public';
}

function isPrivateOrReservedIp(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return isPrivateOrReservedIpv4(ip);
  if (version === 6) return isPrivateOrReservedIpv6(ip);
  return true; // not a parseable IP -> refuse rather than guess
}

/** `public`: any caller may reach it. `private`: loopback / RFC 1918 / unique-local / carrier-grade NAT — reachable ONLY through an exact allowlist entry approved for
 *  the one source that uses it. `never`: link-local (incl. the cloud metadata address), multicast, reserved, unspecified, unparseable — no allowlist can open these. */
export type AddressClass = 'public' | 'private' | 'never';

function classifyIpv4(ip: string): AddressClass {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return 'never';
  const [a, b] = parts;
  if (a === 169 && b === 254) return 'never';
  if (a === 0 || a >= 224) return 'never';
  if (a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return 'private';
  return 'public';
}

export function classifyAddress(ip: string): AddressClass {
  const version = isIP(ip);
  if (version === 4) return classifyIpv4(ip);
  if (version === 6) return classifyIpv6(ip);
  return 'never';
}

/** One private host a super administrator approved for a source — an EXACT host name or IP (never a pattern), optionally one port. */
export interface HostAllowlistEntry {
  host: string;
  port?: number;
}

const stripBrackets = (host: string): string => (host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host);

function allowlisted(host: string, port: number, allowlist: ReadonlyArray<HostAllowlistEntry> | undefined): boolean {
  if (!allowlist || allowlist.length === 0) return false;
  const wanted = stripBrackets(host).toLowerCase();
  return allowlist.some((entry) => stripBrackets(entry.host.trim()).toLowerCase() === wanted && (entry.port === undefined || entry.port === port));
}

/** A validated target: the parsed URL (hostname intact, for Host/SNI) plus the ONE specific IP address that
 *  was actually checked and must be connected to — never re-resolved. */
export interface SafeTarget {
  url: URL;
  validatedIp: string;
}

/** Why `resolveSafeTarget` refused an address (or could not resolve it), so a caller can classify the refusal without parsing its message. */
export type SafeTargetFailure = 'INVALID_URL' | 'UNSUPPORTED_PROTOCOL' | 'BLOCKED' | 'UNRESOLVED';

/** A refusal of the SSRF guard. The messages are the guard's own and unchanged (callers word their own errors from them); `reason` is the machine-readable form. */
export class SafeTargetError extends Error {
  constructor(
    readonly reason: SafeTargetFailure,
    message: string,
  ) {
    super(message);
    this.name = 'SafeTargetError';
  }
}

/** Resolves `rawUrl`'s hostname and refuses anything that isn't a public http(s) address. Returns the
 *  validated URL AND the specific address that was validated on success, or throws a safe, user-facing
 *  message on refusal. Exported so every outbound caller (the "Test connection" button above, and Phase 2's
 *  `GenericRestAdapter`) shares exactly one SSRF guard — never two copies that could quietly drift apart. */
export async function resolveSafeTarget(rawUrl: string, options: { allowlist?: ReadonlyArray<HostAllowlistEntry> } = {}): Promise<SafeTarget> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SafeTargetError('INVALID_URL', 'Enter a valid URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SafeTargetError('UNSUPPORTED_PROTOCOL', 'Only http:// and https:// addresses can be tested.');
  }

  const hostname = url.hostname;
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  const approved = allowlisted(hostname, port, options.allowlist);
  if (hostname === 'localhost' && !approved) throw new SafeTargetError('BLOCKED', 'This address is not reachable from here.');
  // url.hostname brackets an IPv6 literal ("[::1]") -- net.isIP does not recognize the bracketed form (it
  // returns 0 for it), so without stripping brackets first, EVERY IPv6-literal URL would silently fall into
  // the dns.lookup() branch below instead of being checked directly as the literal address it already is.
  const unbracketed = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;

  let addresses: { address: string }[];
  try {
    addresses = isIP(unbracketed) ? [{ address: unbracketed }] : await lookup(hostname, { all: true });
  } catch {
    throw new SafeTargetError('UNRESOLVED', 'This address could not be resolved.');
  }
  // Without an allowlist entry for exactly this host (and port) nothing but a public address passes — exactly as before. With one, a private address
  // passes too, but a link-local / multicast / reserved / unparseable one never does, entry or not.
  const blocked = (address: string): boolean => {
    if (!approved) return isPrivateOrReservedIp(address);
    return classifyAddress(address) === 'never';
  };
  // An empty answer is an address that does not resolve; the message stays the guard's one wording for it (callers match on the wording).
  if (!addresses || addresses.length === 0) throw new SafeTargetError('UNRESOLVED', 'This address is not reachable from here.');
  if (addresses.some((a) => blocked(a.address))) throw new SafeTargetError('BLOCKED', 'This address is not reachable from here.');
  // Every returned address already passed the check above; pin to the first one. There is no second,
  // later DNS lookup anywhere in this module — safeFetch connects to exactly this IP.
  return { url, validatedIp: addresses[0].address };
}

/** Builds the Authorization/API-key header for one of the four genuinely-implemented auth methods (see
 *  AUTH_METHOD's own doc comment on the CCB_WEB side — OAuth 2.0 is deliberately never one of them). Exported
 *  for the same reason as `resolveSafeTarget`: `GenericRestAdapter` needs the identical header-building logic
 *  the "Test connection" button already uses, not a second implementation of it. */
export function buildAuthHeaders(input: TestConnectionInput): Record<string, string> {
  const headers: Record<string, string> = { ...(input.headers ?? {}) };
  switch (input.authType) {
    case 'api_key':
      if (input.apiKey) headers[input.apiKeyHeader?.trim() || DEFAULT_API_KEY_HEADER] = input.apiKey;
      // A provider that wants BOTH its key and a bearer token on separate headers (its own key header plus `Authorization: Bearer <access token>`) — the token is optional and, absent, nothing changes.
      if (input.apiKey && input.bearerToken) headers.Authorization = `Bearer ${input.bearerToken}`;
      break;
    case 'bearer':
      if (input.bearerToken) headers.Authorization = `Bearer ${input.bearerToken}`;
      break;
    case 'basic':
      if (input.basicUsername) {
        headers.Authorization = `Basic ${Buffer.from(`${input.basicUsername}:${input.basicPassword ?? ''}`).toString('base64')}`;
      }
      break;
    case 'none':
    default:
      break;
  }
  return headers;
}

/** The one place a socket is actually opened — connects to `target.validatedIp` directly (never the
 *  hostname), so nothing can re-resolve DNS between validation and connection. The `Host` header and TLS
 *  `servername` carry the real hostname, so name-based virtual hosting and certificate validation behave
 *  exactly as a normal request would. Never follows a redirect (3xx comes back as an ordinary response for
 *  the caller to inspect, the same as the previous `fetch(..., {redirect:'manual'})` behavior). */
function sendPinnedRequest(target: SafeTarget, options: { headers: Record<string, string>; timeoutMs: number; method: 'GET' | 'POST'; body?: Buffer }): Promise<SafeResponse> {
  return new Promise((resolve, reject) => {
    const isHttps = target.url.protocol === 'https:';
    const port = target.url.port ? Number(target.url.port) : (isHttps ? 443 : 80);
    const requestFn = isHttps ? httpsRequest : httpRequest;
    // Host explicitly overrides what Node would otherwise derive from `host` below (the raw IP) --
    // without this, a name-based virtual host on the target server would never see the real hostname.
    const headers: Record<string, string> = { ...options.headers, Host: target.url.host };
    if (options.body) headers['Content-Length'] = String(options.body.length);

    const req = requestFn({
      host: target.validatedIp,
      port,
      path: `${target.url.pathname}${target.url.search}`,
      method: options.method,
      headers,
      timeout: options.timeoutMs,
      // Certificates are validated, and stated so: NODE_TLS_REJECT_UNAUTHORIZED=0 in the process environment overrides Node's default for a request that does not say, and this request carries credentials.
      ...(isHttps ? { servername: target.url.hostname, rejectUnauthorized: true } : {}),
    }, (res) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let truncated = false;
      res.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          truncated = true;
          // Settled FIRST: destroying a response emits no 'end' and may emit no 'error', so nothing else would ever settle this promise — a provider with an oversized answer would hold the caller for ever.
          reject(new Error('The response was too large.'));
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (truncated) {
          reject(new Error('The response was too large.'));
          return;
        }
        const status = res.statusCode ?? 0;
        const bodyText = Buffer.concat(chunks).toString('utf8');
        const responseHeaders: Record<string, string> = {};
        for (const [key, value] of Object.entries(res.headers)) if (value !== undefined) responseHeaders[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
        resolve({
          ok: status >= 200 && status < 300,
          status,
          json: async () => JSON.parse(bodyText),
          headers: responseHeaders,
        });
      });
      res.on('error', reject);
    });

    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (error) => reject(error.message === 'timeout' ? Object.assign(new Error('timeout'), { name: 'AbortError' }) : error));
    if (options.body) req.write(options.body);
    req.end();
  });
}

/** SSRF-guarded fetch: resolves `rawUrl` through `resolveSafeTarget` first, connects ONLY to the address that
 *  was validated (see `sendPinnedRequest`), never follows a redirect, and times out after `timeoutMs`. Throws
 *  (never returns a fabricated response) on refusal, timeout, or any network error — the caller decides how
 *  to report that. The one real network primitive `GenericRestAdapter`'s paginated fetch is built on.
 *  `method` defaults to GET; a POST may carry a UTF-8 `body` (sent with its Content-Length), a GET never does. */
export async function safeFetch(
  rawUrl: string,
  options: { headers?: Record<string, string>; timeoutMs?: number; method?: 'GET' | 'POST'; body?: string } = {},
): Promise<SafeResponse> {
  const method = options.method ?? 'GET';
  if (method === 'GET' && options.body !== undefined) throw new Error('A GET request carries no body.');
  const target = await resolveSafeTarget(rawUrl);
  return sendPinnedRequest(target, {
    headers: options.headers ?? {},
    timeoutMs: options.timeoutMs ?? REQUEST_TIMEOUT_MS,
    method,
    body: options.body !== undefined ? Buffer.from(options.body, 'utf8') : undefined,
  });
}

/** What `safeFetchBytes` resolves with: the status, the response headers and the WHOLE body as bytes (what a raw-payload store keeps). */
export interface SafeBytesResponse {
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

function sendPinnedBytes(target: SafeTarget, options: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: Buffer; timeoutMs: number; maxBytes: number }): Promise<SafeBytesResponse> {
  return new Promise((resolve, reject) => {
    const isHttps = target.url.protocol === 'https:';
    const port = target.url.port ? Number(target.url.port) : isHttps ? 443 : 80;
    const requestFn = isHttps ? httpsRequest : httpRequest;
    const headers: Record<string, string> = { ...options.headers, Host: target.url.host };
    if (options.body) headers['Content-Length'] = String(options.body.length);
    const req = requestFn(
      {
        host: target.validatedIp,
        port,
        path: `${target.url.pathname}${target.url.search}`,
        method: options.method,
        headers,
        timeout: options.timeoutMs,
        // Stated, not left to Node's default: see sendPinnedRequest.
        ...(isHttps ? { servername: target.url.hostname, rejectUnauthorized: true } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let truncated = false;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > options.maxBytes) {
            truncated = true;
            // Settled FIRST, as in sendPinnedRequest: a destroyed response settles nothing by itself.
            reject(new Error('The response was too large.'));
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (truncated) {
            reject(new Error('The response was too large.'));
            return;
          }
          const status = res.statusCode ?? 0;
          const responseHeaders: Record<string, string> = {};
          for (const [key, value] of Object.entries(res.headers)) if (value !== undefined) responseHeaders[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
          resolve({ ok: status >= 200 && status < 300, status, headers: responseHeaders, body: Buffer.concat(chunks) });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (error) => reject(error.message === 'timeout' ? Object.assign(new Error('timeout'), { name: 'AbortError' }) : error));
    if (options.body) req.write(options.body);
    req.end();
  });
}

/** SSRF-guarded fetch that returns the response BYTES (a reading source's raw payload). Same guard as `safeFetch` — pinned to the validated IP, no redirects — with
 *  an optional per-source allowlist for private hosts, a configurable size cap and timeout. Throws on refusal, timeout or network error. */
export async function safeFetchBytes(
  rawUrl: string,
  options: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: Buffer; timeoutMs?: number; maxBytes?: number; allowlist?: ReadonlyArray<HostAllowlistEntry> } = {},
): Promise<SafeBytesResponse> {
  const target = await resolveSafeTarget(rawUrl, { allowlist: options.allowlist });
  return sendPinnedBytes(target, {
    method: options.method ?? 'GET',
    headers: options.headers ?? {},
    body: options.body,
    timeoutMs: options.timeoutMs ?? 15_000,
    maxBytes: options.maxBytes ?? 50 * 1024 * 1024,
  });
}

export type ProbeMethod = 'GET' | 'HEAD' | 'POST';

export interface ProbeRequest {
  method: ProbeMethod;
  headers?: Record<string, string>;
  /** Sent as UTF-8 (POST only). */
  body?: string;
  /** The WHOLE probe — name resolution, connection, TLS and the response — must finish within this. */
  timeoutMs?: number;
  /** Only the first bytes of the response are kept (enough to tell an API answer from a web page); the rest is dropped. */
  maxBodyBytes?: number;
}

export interface ProbeResponse {
  status: number;
  /** Lower-cased names; a repeated header is joined with ", ". */
  headers: Record<string, string>;
  /** The start of the body (at most `maxBodyBytes`), decoded as UTF-8; empty for HEAD. */
  bodySnippet: string;
  truncated: boolean;
}

const PROBE_TIMEOUT_MS = 10_000;
const PROBE_MAX_BODY_BYTES = 64 * 1024;

const probeTimeoutError = (): Error => Object.assign(new Error('timeout'), { name: 'AbortError' });

function probeResponseHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) if (value !== undefined) out[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
  return out;
}

/** The one place a probe's socket is opened: connects to the address `resolveSafeTarget` validated (never the host name, so nothing re-resolves DNS in between), carries the real host as Host / TLS
 *  servername, never follows a redirect, validates the TLS certificate (never disabled), reads at most `maxBodyBytes` of the answer and gives up at the deadline. */
function sendPinnedProbe(target: SafeTarget, request: ProbeRequest & { timeoutMs: number }): Promise<ProbeResponse> {
  return new Promise((resolve, reject) => {
    const isHttps = target.url.protocol === 'https:';
    const port = target.url.port ? Number(target.url.port) : isHttps ? 443 : 80;
    const requestFn = isHttps ? httpsRequest : httpRequest;
    const hostname = target.url.hostname;
    const bareHost = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
    const body = request.body !== undefined ? Buffer.from(request.body, 'utf8') : undefined;
    const headers: Record<string, string> = { ...(request.headers ?? {}), Host: target.url.host };
    if (body) headers['Content-Length'] = String(body.length);
    const maxBytes = request.maxBodyBytes ?? PROBE_MAX_BODY_BYTES;

    let settled = false;
    let deadline: NodeJS.Timeout | undefined;
    const settle = (action: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      action();
    };

    const req = requestFn(
      {
        host: target.validatedIp,
        port,
        path: `${target.url.pathname}${target.url.search}`,
        method: request.method,
        headers,
        // An IP literal is not a valid TLS server name.
        ...(isHttps && isIP(bareHost) === 0 ? { servername: hostname } : {}),
        // Stated, not left to Node's default: NODE_TLS_REJECT_UNAUTHORIZED=0 in the process environment overrides the default for a request that does not say, and a test that would then send the
        // credentials to whatever certificate answers is worth nothing.
        ...(isHttps ? { rejectUnauthorized: true } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let truncated = false;
        const respond = (): void =>
          settle(() => resolve({ status: res.statusCode ?? 0, headers: probeResponseHeaders(res.headers), bodySnippet: Buffer.concat(chunks).toString('utf8'), truncated }));
        res.on('data', (chunk: Buffer) => {
          if (request.method === 'HEAD' || settled) return;
          const room = maxBytes - total;
          if (chunk.length > room) {
            if (room > 0) chunks.push(chunk.subarray(0, room));
            total = maxBytes;
            truncated = true;
            respond();
            res.destroy();
            return;
          }
          chunks.push(chunk);
          total += chunk.length;
        });
        res.on('end', respond);
        res.on('error', (error) => settle(() => reject(error)));
      },
    );
    deadline = setTimeout(() => {
      settle(() => reject(probeTimeoutError()));
      req.destroy();
    }, request.timeoutMs);
    req.on('error', (error) => settle(() => reject(error)));
    if (body) req.write(body);
    req.end();
  });
}

/**
 * One real, SSRF-guarded HTTP request to `rawUrl`, answered as it came back: the status, the headers and the start of the body. The address is resolved and validated first (a refusal throws
 * `SafeTargetError`), the connection is pinned to the validated address, redirects are never followed, and the whole probe — including name resolution — shares ONE deadline (an `AbortError`
 * on expiry). Any network or TLS error is thrown as Node raised it (its `code` tells the caller what happened); nothing is fabricated and nothing is retried.
 */
export async function probeEndpoint(rawUrl: string, request: ProbeRequest): Promise<ProbeResponse> {
  const timeoutMs = request.timeoutMs ?? PROBE_TIMEOUT_MS;
  const startedAt = Date.now();
  let lookupTimer: NodeJS.Timeout | undefined;
  const target = await Promise.race([
    resolveSafeTarget(rawUrl),
    new Promise<never>((_, reject) => {
      lookupTimer = setTimeout(() => reject(probeTimeoutError()), timeoutMs);
    }),
  ]).finally(() => clearTimeout(lookupTimer));
  return sendPinnedProbe(target, { ...request, timeoutMs: Math.max(1, timeoutMs - (Date.now() - startedAt)) });
}
