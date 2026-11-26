import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

/**
 * A real, SUPER_ADMIN-triggered outbound HTTP reachability check for the Integration Sources "Add Integration"
 * catalog (the generic-REST-shaped providers only — Custom PMS/EPMS, Other ERP/CRM, Generic REST API; no
 * adapter exists for Salesforce/SAP/Oracle's own APIs, so this is never offered for those — see
 * docs/SOURCE_REGISTRY_FOUNDATION.md). This performs a genuine network call and reports what actually
 * happened — it must never be faked into reporting "Connected" for a URL nothing was actually sent to.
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

export interface TestConnectionOutcome {
  reachable: boolean;
  statusCode?: number;
  message: string;
  latencyMs: number;
}

/** What `safeFetch` resolves with — intentionally `fetch`-`Response`-shaped (`.ok`/`.status`/`.json()`) so
 *  every existing caller (this file's own `testHttpConnection`, and `GenericRestAdapter.fetchPage`) keeps
 *  working unchanged; the whole body is already read into memory (capped by `MAX_RESPONSE_BYTES`) by the time
 *  this is returned, so `.json()` here is synchronous-under-the-hood and never performs further I/O. */
export interface SafeResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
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

/** Converts an IPv4-mapped IPv6 address's hex-group form (`::ffff:a9fe:a9fe`) to dotted-decimal
 *  (`169.254.169.254`) so it can be re-checked by the IPv4 classifier above. Node's own URL parser can
 *  silently rewrite a dotted-decimal IPv4-mapped literal into exactly this hex form (confirmed:
 *  `new URL('http://[::ffff:169.254.169.254]/').hostname === '[::ffff:a9fe:a9fe]'`), so recognizing only the
 *  dotted-decimal textual form (as an earlier version of this function did) is not enough. */
function ipv4MappedHexToDotted(highHex: string, lowHex: string): string {
  const high = parseInt(highHex, 16);
  const low = parseInt(lowHex, 16);
  return `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`;
}

function isPrivateOrReservedIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === '::1') return true; // loopback
  if (normalized === '::') return true; // unspecified
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // unique local (fc00::/7)
  if (normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb')) return true; // link-local (fe80::/10)
  if (normalized.startsWith('ff')) return true; // multicast
  // IPv4-mapped, dotted-decimal form (::ffff:a.b.c.d).
  const dotted = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return isPrivateOrReservedIpv4(dotted[1]);
  // IPv4-mapped, hex-group form (::ffff:xxxx:yyyy) -- see ipv4MappedHexToDotted's own doc comment above.
  const hex = normalized.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) return isPrivateOrReservedIpv4(ipv4MappedHexToDotted(hex[1], hex[2]));
  return false;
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
  if (version === 6) {
    const n = ip.toLowerCase();
    if (n === '::1') return 'private';
    if (n === '::' || n.startsWith('ff') || n.startsWith('fe8') || n.startsWith('fe9') || n.startsWith('fea') || n.startsWith('feb')) return 'never';
    if (n.startsWith('fc') || n.startsWith('fd')) return 'private';
    const dotted = n.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (dotted) return classifyIpv4(dotted[1]);
    const hex = n.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hex) return classifyIpv4(ipv4MappedHexToDotted(hex[1], hex[2]));
    return isPrivateOrReservedIpv6(ip) ? 'never' : 'public';
  }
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

/** Resolves `rawUrl`'s hostname and refuses anything that isn't a public http(s) address. Returns the
 *  validated URL AND the specific address that was validated on success, or throws a safe, user-facing
 *  message on refusal. Exported so every outbound caller (the "Test connection" button above, and Phase 2's
 *  `GenericRestAdapter`) shares exactly one SSRF guard — never two copies that could quietly drift apart. */
export async function resolveSafeTarget(rawUrl: string, options: { allowlist?: ReadonlyArray<HostAllowlistEntry> } = {}): Promise<SafeTarget> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('Enter a valid URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Only http:// and https:// addresses can be tested.');
  }

  const hostname = url.hostname;
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  const approved = allowlisted(hostname, port, options.allowlist);
  if (hostname === 'localhost' && !approved) throw new Error('This address is not reachable from here.');
  // url.hostname brackets an IPv6 literal ("[::1]") -- net.isIP does not recognize the bracketed form (it
  // returns 0 for it), so without stripping brackets first, EVERY IPv6-literal URL would silently fall into
  // the dns.lookup() branch below instead of being checked directly as the literal address it already is.
  const unbracketed = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;

  let addresses: { address: string }[];
  try {
    addresses = isIP(unbracketed) ? [{ address: unbracketed }] : await lookup(hostname, { all: true });
  } catch {
    throw new Error('This address could not be resolved.');
  }
  // Without an allowlist entry for exactly this host (and port) nothing but a public address passes — exactly as before. With one, a private address
  // passes too, but a link-local / multicast / reserved / unparseable one never does, entry or not.
  const blocked = (address: string): boolean => {
    if (!approved) return isPrivateOrReservedIp(address);
    return classifyAddress(address) === 'never';
  };
  if (!addresses || addresses.length === 0 || addresses.some((a) => blocked(a.address))) {
    throw new Error('This address is not reachable from here.');
  }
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
function sendPinnedRequest(target: SafeTarget, headers: Record<string, string>, timeoutMs: number): Promise<SafeResponse> {
  return new Promise((resolve, reject) => {
    const isHttps = target.url.protocol === 'https:';
    const port = target.url.port ? Number(target.url.port) : (isHttps ? 443 : 80);
    const requestFn = isHttps ? httpsRequest : httpRequest;

    const req = requestFn({
      host: target.validatedIp,
      port,
      path: `${target.url.pathname}${target.url.search}`,
      method: 'GET',
      // Host explicitly overrides what Node would otherwise derive from `host` above (the raw IP) --
      // without this, a name-based virtual host on the target server would never see the real hostname.
      headers: { ...headers, Host: target.url.host },
      timeout: timeoutMs,
      ...(isHttps ? { servername: target.url.hostname } : {}),
    }, (res) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let truncated = false;
      res.on('data', (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          truncated = true;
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
        resolve({
          ok: status >= 200 && status < 300,
          status,
          json: async () => JSON.parse(bodyText),
        });
      });
      res.on('error', reject);
    });

    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (error) => reject(error.message === 'timeout' ? Object.assign(new Error('timeout'), { name: 'AbortError' }) : error));
    req.end();
  });
}

/** SSRF-guarded fetch: resolves `rawUrl` through `resolveSafeTarget` first, connects ONLY to the address that
 *  was validated (see `sendPinnedRequest`), never follows a redirect, and times out after `timeoutMs`. Throws
 *  (never returns a fabricated response) on refusal, timeout, or any network error — the caller decides how
 *  to report that. The one real network primitive both the "Test connection" button and `GenericRestAdapter`'s
 *  paginated fetch are built on. */
export async function safeFetch(rawUrl: string, options: { headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<SafeResponse> {
  const target = await resolveSafeTarget(rawUrl);
  return sendPinnedRequest(target, options.headers ?? {}, options.timeoutMs ?? REQUEST_TIMEOUT_MS);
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
        ...(isHttps ? { servername: target.url.hostname } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let truncated = false;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > options.maxBytes) {
            truncated = true;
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

export async function testHttpConnection(input: TestConnectionInput): Promise<TestConnectionOutcome> {
  const startedAt = Date.now();
  try {
    const response = await safeFetch(input.baseUrl, { headers: buildAuthHeaders(input) });
    const latencyMs = Date.now() - startedAt;
    if (response.status >= 300 && response.status < 400) {
      return { reachable: false, statusCode: response.status, message: `The server redirected (HTTP ${response.status}) -- redirects are not followed.`, latencyMs };
    }
    if (response.status >= 200 && response.status < 300) {
      return { reachable: true, statusCode: response.status, message: `Reached successfully (HTTP ${response.status}).`, latencyMs };
    }
    return { reachable: false, statusCode: response.status, message: `The server responded with HTTP ${response.status}.`, latencyMs };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    if (error instanceof Error && error.name === 'AbortError') {
      return { reachable: false, message: `No response within ${REQUEST_TIMEOUT_MS / 1000}s.`, latencyMs };
    }
    const message = error instanceof Error ? error.message : 'Could not reach this address.';
    return { reachable: false, message, latencyMs };
  }
}
