import { probeEndpoint, ProbeResponse, resolveSafeTarget, SafeTargetError } from '../../../common/utils/connection-test.util';
import {
  CONNECTION_TEST_AUTHENTICATION,
  CONNECTION_TEST_CODE,
  CONNECTION_TEST_LIMITS,
  ConnectionTestAuthentication,
  ConnectionTestCode,
  ConnectionTestMethod,
} from './connection-test.constants';
import { ConnectionTestInput, PreparedConnectionTest, prepareConnectionTest } from './connection-test.config';

/**
 * The integration "Test connection": sends the configured test request to the provider and says exactly what that established.
 *
 *  1. The configuration is validated first (connection-test.config.ts) — nothing is sent for a Base URL that is not an API address, an endpoint that is not a path, or credentials that are missing.
 *  2. The request is made for real (SSRF-guarded, pinned to the validated address, redirects never followed, one deadline, only the start of the answer read).
 *  3. The answer is judged: only a SUCCESS status (2xx) the person EXPECTED, from something that is not a web page and does not say it failed, is a success. 401/403 mean the credentials were
 *     refused; 404 the endpoint is not there; and so on.
 *  4. When credentials are configured, a SUCCESS is not enough to say they were verified. The same request is repeated twice (only for GET / HEAD, which never change anything): once WITHOUT the
 *     credentials and once with a deliberately WRONG one. Only when the provider refuses BOTH (401/403) has it shown that it requires authentication AND checks the value → `verified`. If it
 *     answers the same without credentials the endpoint is public; if it answers the same to a wrong value it only looks for a header — either way `not_verified`, and the result says so rather
 *     than claiming otherwise.
 *
 * Never a success because a URL parsed, a name resolved, a server answered, no exception was thrown, or an unrelated public page returned 200. No credential, header or provider body is ever put
 * in the result or in a log.
 */

export interface ConnectionTestResult {
  /** The whole test passed (`code` is SUCCESS). Kept under the name the first version of this endpoint used, so existing callers keep working; it is NOT "a server answered". */
  reachable: boolean;
  code: ConnectionTestCode;
  /** One safe, human sentence: what was established, or what to fix. Never carries a credential, a header or any of the provider's response. */
  message: string;
  /** The status the provider answered with (absent when nothing answered). */
  statusCode?: number;
  latencyMs: number;
  /** The request in words — the method and the path ("GET /api/v1/health"); never the host or a query string. */
  testedEndpoint?: string;
  /** What was established about the credentials: see CONNECTION_TEST_AUTHENTICATION. */
  authentication: ConnectionTestAuthentication;
}

const CREDENTIAL_WORD: Record<PreparedConnectionTest['authType'], string> = {
  none: 'credentials',
  api_key: 'API key',
  bearer: 'access token',
  basic: 'user name and password',
};

const HOST_ERRORS = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_NODATA', 'EAI_FAIL', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'EADDRNOTAVAIL']);
const CONNECTION_ERRORS = new Set(['ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE', 'UNKNOWN']);
const TIMEOUT_ERRORS = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT']);
const HEADER_ERRORS = new Set(['ERR_INVALID_CHAR', 'ERR_INVALID_HTTP_TOKEN', 'ERR_HTTP_INVALID_HEADER_VALUE']);
// A certificate the provider presented that cannot be trusted: expired, self-signed, issued for another host name, from an unknown authority…
const CERTIFICATE_ERRORS = new Set([
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_REVOKED',
  'CERT_UNTRUSTED',
  'CERT_SIGNATURE_FAILURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'INVALID_CA',
  'PATH_LENGTH_EXCEEDED',
  'HOSTNAME_MISMATCH',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

const isCertificateError = (code: string): boolean => CERTIFICATE_ERRORS.has(code) || code.startsWith('CERT_') || code.startsWith('UNABLE_TO_') || code.startsWith('ERR_TLS_CERT');
// The secure handshake itself failed (not the certificate): a port that does not speak TLS, a protocol or cipher this server does not accept…
const isHandshakeError = (code: string): boolean => code === 'EPROTO' || code.startsWith('ERR_SSL') || code.startsWith('ERR_TLS');

const seconds = (ms: number): number => Math.round(ms / 100) / 10;

const authenticationOnFailure = (hasCredentials: boolean): ConnectionTestAuthentication =>
  hasCredentials ? CONNECTION_TEST_AUTHENTICATION.NOT_VERIFIED : CONNECTION_TEST_AUTHENTICATION.NOT_APPLICABLE;

function failure(code: ConnectionTestCode, message: string, details: { latencyMs: number; hasCredentials: boolean; statusCode?: number; testedEndpoint?: string }): ConnectionTestResult {
  return {
    reachable: false,
    code,
    message,
    ...(details.statusCode !== undefined ? { statusCode: details.statusCode } : {}),
    latencyMs: details.latencyMs,
    ...(details.testedEndpoint ? { testedEndpoint: details.testedEndpoint } : {}),
    authentication: authenticationOnFailure(details.hasCredentials),
  };
}

/** What a network or TLS error means, in the words of the result. Never the error's own message (it can carry addresses and certificate details). Exported: the sync contract validation words the
 *  same failures of the same network layer the same way. */
export function classifyNetworkError(error: unknown): { code: ConnectionTestCode; message: string } {
  if (error instanceof SafeTargetError) {
    switch (error.reason) {
      case 'BLOCKED':
        return { code: CONNECTION_TEST_CODE.BLOCKED, message: 'This address is not reachable from here. Loopback, private-network, link-local and cloud-metadata addresses are blocked.' };
      case 'UNRESOLVED':
        return { code: CONNECTION_TEST_CODE.HOST_UNREACHABLE, message: 'The API host could not be found. Check the host name in the Base URL.' };
      default:
        return { code: CONNECTION_TEST_CODE.INVALID_URL, message: 'The Base URL is not an http:// or https:// address that can be tested.' };
    }
  }
  const raised = (typeof error === 'object' && error !== null ? error : {}) as { name?: unknown; code?: unknown };
  const code = typeof raised.code === 'string' ? raised.code : '';
  if (raised.name === 'AbortError' || TIMEOUT_ERRORS.has(code)) {
    return { code: CONNECTION_TEST_CODE.TIMEOUT, message: `The provider did not respond within ${seconds(CONNECTION_TEST_LIMITS.timeoutMs)} seconds.` };
  }
  if (isCertificateError(code)) {
    return {
      code: CONNECTION_TEST_CODE.TLS_ERROR,
      message: "The provider's security certificate could not be verified (it may be expired, self-signed, issued for another host name or not trusted). Certificate checking is never switched off.",
    };
  }
  if (isHandshakeError(code)) {
    return {
      code: CONNECTION_TEST_CODE.TLS_ERROR,
      message: 'A secure (TLS) connection could not be established. The address may not offer https on this port, or may use settings this server does not accept.',
    };
  }
  if (HOST_ERRORS.has(code)) {
    return { code: CONNECTION_TEST_CODE.HOST_UNREACHABLE, message: 'The API host could not be reached. Check the host name in the Base URL and that it is reachable from this server.' };
  }
  if (HEADER_ERRORS.has(code)) {
    return { code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR, message: 'A credential or header contains characters that cannot be sent in an HTTP request.' };
  }
  if (CONNECTION_ERRORS.has(code)) {
    return { code: CONNECTION_TEST_CODE.CONNECTION_FAILED, message: 'The connection to the provider was refused or interrupted. Check the host and port, and that the service is running.' };
  }
  return { code: CONNECTION_TEST_CODE.CONNECTION_FAILED, message: 'The connection to the provider failed.' };
}

// How an HTML document begins (after the whitespace): a doctype, a root or head element, or a comment followed by one of them.
const HTML_DOCUMENT = /^(?:<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>]|<title[\s>]|<meta[\s>]|<!--[\s\S]{0,400}?-->\s*(?:<!doctype\s+html|<html[\s>]))/i;

/**
 * An API answers with data, never with a page. The body is what decides, when there is one: HTML markup at its start is a web page whatever the server calls it, and a JSON or plain-text body is
 * not one however the server labels it (many APIs send a health "OK" as text/html). A HEAD answer has no body, and an empty one has nothing to read, so for HEAD the declared content type is
 * all there is to judge by.
 */
function isWebPage(response: ProbeResponse, method: ConnectionTestMethod): boolean {
  const type = (response.headers['content-type'] ?? '').toLowerCase();
  const declaredAsPage = type.includes('text/html') || type.includes('application/xhtml');
  if (method === 'HEAD') return declaredAsPage;
  const start = response.bodySnippet.trimStart().slice(0, 600);
  if (start === '') return false;
  if (HTML_DOCUMENT.test(start)) return true;
  // Declared as a page, and what follows is markup — not JSON, not plain text such as "OK", not an XML document.
  return declaredAsPage && start.startsWith('<') && !start.startsWith('<?xml');
}

const ERROR_STATUS_WORDS = new Set(['error', 'fail', 'failed', 'failure', 'unauthorized', 'unauthenticated', 'forbidden']);

/** A value that says something is wrong: a non-empty text, list or object, or `true`. (`null`, `false`, `0`, `""`, `[]` and `{}` say nothing.) */
function isFilled(value: unknown): boolean {
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object' && value !== null) return Object.keys(value).length > 0;
  return value === true;
}

/**
 * Whether a JSON answer says, in its own words, that the request failed although the HTTP status was a success (some APIs answer 200 to everything): `success` or `ok` false, a `status` that names
 * an error (or is an error status), or a filled `error` / `errors`. Conservative on purpose — a body that is not a JSON object, or was cut short, or says none of this is not judged.
 */
function reportsAnError(response: ProbeResponse): boolean {
  if (response.truncated) return false;
  const text = response.bodySnippet.trim();
  if (!text.startsWith('{')) return false;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return false;
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return false;
  const fields = body as Record<string, unknown>;
  if (fields.success === false || fields.ok === false) return true;
  for (const status of [fields.status, fields.statusCode]) {
    if (typeof status === 'string' && ERROR_STATUS_WORDS.has(status.trim().toLowerCase())) return true;
    if (typeof status === 'number' && status >= 400 && status <= 599) return true;
  }
  return isFilled(fields.error) || isFilled(fields.errors);
}

/** `promise`, or `fallback` when it has not settled within `ms` — for a check that only improves the wording of a result and must never hold the test up. */
function withDeadline<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/** Whether the SSRF guard would refuse the address a redirect points at. (Never rejects: an address that cannot be judged is simply not "blocked".) */
async function redirectsToBlockedAddress(from: URL, location: string): Promise<boolean> {
  try {
    await resolveSafeTarget(new URL(location, from).href);
    return false;
  } catch (error) {
    return error instanceof SafeTargetError && error.reason === 'BLOCKED';
  }
}

/** A redirect is never followed. If it points at an address the guard would refuse, the result says so; otherwise it says where the person should look. */
async function judgeRedirect(test: PreparedConnectionTest, response: ProbeResponse, latencyMs: number): Promise<ConnectionTestResult> {
  const details = { latencyMs, hasCredentials: test.hasCredentials, statusCode: response.status, testedEndpoint: test.label };
  const location = response.headers.location;
  if (location && (await withDeadline(redirectsToBlockedAddress(test.url, location), CONNECTION_TEST_LIMITS.redirectCheckTimeoutMs, false))) {
    return failure(CONNECTION_TEST_CODE.BLOCKED, `The endpoint redirected (HTTP ${response.status}) to an address that is not reachable from here, so it was not followed. Redirects are never followed.`, details);
  }
  return failure(
    CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE,
    `The endpoint redirected (HTTP ${response.status}). Redirects are not followed — enter the address it redirects to as the Base URL.`,
    details,
  );
}

/** A status the person did not expect, in words: the credentials were refused, the endpoint is not there, the method is not allowed, or the provider answered something else. */
async function judgeUnexpectedStatus(test: PreparedConnectionTest, response: ProbeResponse, latencyMs: number): Promise<ConnectionTestResult> {
  const { status } = response;
  const details = { latencyMs, hasCredentials: test.hasCredentials, statusCode: status, testedEndpoint: test.label };
  if (status === 401 || status === 403) {
    // A 403 with nothing configured is a refusal, which may or may not be about credentials: say what it is, not more.
    const withoutCredentials =
      status === 401
        ? 'The endpoint requires authentication (HTTP 401), but none is configured. Choose an authentication method and enter its credentials.'
        : 'The endpoint refused access (HTTP 403) and no authentication is configured. If it needs credentials, choose an authentication method and enter them.';
    return failure(
      CONNECTION_TEST_CODE.AUTHENTICATION_FAILED,
      test.hasCredentials ? `The provider rejected the configured ${CREDENTIAL_WORD[test.authType]} (HTTP ${status}). Check it and try again.` : withoutCredentials,
      details,
    );
  }
  if (status === 404) return failure(CONNECTION_TEST_CODE.ENDPOINT_NOT_FOUND, 'The test endpoint was not found (HTTP 404). Check the Base URL and the test endpoint path.', details);
  if (status === 405) return failure(CONNECTION_TEST_CODE.METHOD_NOT_ALLOWED, `The endpoint does not allow ${test.method} requests (HTTP 405). Choose another test method.`, details);
  if (status >= 300 && status < 400) return judgeRedirect(test, response, latencyMs);
  if (status === 429) return failure(CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE, 'The provider is limiting requests (HTTP 429). Wait a moment and test again.', details);
  if (status >= 500) return failure(CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE, `The provider reported a server error (HTTP ${status}).`, details);
  return failure(
    CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE,
    `The endpoint answered with HTTP ${status}, which is not one of the expected status codes (${test.expectedStatusCodes.join(', ')}).`,
    details,
  );
}

/** What the repeats showed, so the result can say why the credentials were — or were not — verified. */
type Finding =
  | { kind: 'verified' }
  | { kind: 'not_applicable' }
  /** answered the same without credentials: the endpoint does not require them */
  | { kind: 'public' }
  /** refused without credentials but answered the same to a wrong value: it only looks for a header */
  | { kind: 'any_value' }
  /** neither a refusal nor the same answer: nothing can be concluded */
  | { kind: 'inconclusive'; withoutStatus: number; wrongStatus: number }
  /** a POST test is never repeated (a second POST could act twice) */
  | { kind: 'post' }
  /** the repeats were not made (no time left) or did not complete */
  | { kind: 'unchecked' };

const verification = (finding: Finding): { authentication: ConnectionTestAuthentication; finding: Finding } => ({
  authentication:
    finding.kind === 'verified'
      ? CONNECTION_TEST_AUTHENTICATION.VERIFIED
      : finding.kind === 'not_applicable'
        ? CONNECTION_TEST_AUTHENTICATION.NOT_APPLICABLE
        : CONNECTION_TEST_AUTHENTICATION.NOT_VERIFIED,
  finding,
});

/**
 * Whether the provider demonstrably checks the credentials. The same request is repeated WITHOUT them and with a deliberately WRONG one (random, never anyone's key); both must be refused. Only for
 * GET and HEAD — a second POST could act twice. A refusal is a 401 / 403 (or an answer that says in its own body that the request failed). Anything else — the same answer without credentials (a
 * public endpoint), the same answer to a wrong value, another status, a failed repeat — proves nothing, so it is `not_verified`: conservative, never flattering.
 */
async function verifyAuthentication(test: PreparedConnectionTest, remainingMs: number): Promise<{ authentication: ConnectionTestAuthentication; finding: Finding }> {
  if (!test.hasCredentials) return verification({ kind: 'not_applicable' });
  if (test.method === 'POST') return verification({ kind: 'post' });
  const wrongHeaders = test.headersWithWrongCredential;
  const budgetMs = Math.min(CONNECTION_TEST_LIMITS.repeatTimeoutMs, remainingMs);
  if (!wrongHeaders || budgetMs < CONNECTION_TEST_LIMITS.minRepeatBudgetMs) return verification({ kind: 'unchecked' });

  const repeat = (headers: Record<string, string>): Promise<ProbeResponse> =>
    probeEndpoint(test.url.href, { method: test.method, headers, timeoutMs: budgetMs, maxBodyBytes: CONNECTION_TEST_LIMITS.maxBodyBytes });
  const refused = (answer: ProbeResponse): boolean =>
    answer.status === 401 || answer.status === 403 || (test.expectedStatusCodes.includes(answer.status) && reportsAnError(answer));
  const answeredAsExpected = (answer: ProbeResponse): boolean => test.expectedStatusCodes.includes(answer.status) && !refused(answer);

  try {
    const [without, wrong] = await Promise.all([repeat(test.headersWithoutCredentials), repeat(wrongHeaders)]);
    if (refused(without) && refused(wrong)) return verification({ kind: 'verified' });
    if (answeredAsExpected(without)) return verification({ kind: 'public' });
    if (refused(without) && answeredAsExpected(wrong)) return verification({ kind: 'any_value' });
    return verification({ kind: 'inconclusive', withoutStatus: without.status, wrongStatus: wrong.status });
  } catch {
    return verification({ kind: 'unchecked' });
  }
}

function successMessage(test: PreparedConnectionTest, status: number, finding: Finding): string {
  const word = CREDENTIAL_WORD[test.authType];
  const answered = `The endpoint answered as expected (HTTP ${status})`;
  switch (finding.kind) {
    case 'verified':
      return `${answered} and accepted the configured ${word}; the same request is refused without it and with a wrong one.`;
    case 'not_applicable':
      return `${answered}. No authentication is configured.`;
    case 'public':
      return `${answered}, but it answers the same without credentials, so the configured ${word} was not verified. Choose a protected endpoint to verify it.`;
    case 'any_value':
      return `${answered}, but it answers the same to a wrong ${word}, so it does not check the value and the configured ${word} was not verified.`;
    case 'inconclusive':
      return `${answered}, but its answers without credentials (HTTP ${finding.withoutStatus}) and to a wrong ${word} (HTTP ${finding.wrongStatus}) did not show that it checks them, so the configured ${word} was not verified.`;
    case 'post':
      return `${answered}. The ${word} could not be verified independently: a POST test is never repeated without it.`;
    default:
      return `${answered}. The ${word} could not be verified: the checks without it did not complete.`;
  }
}

/** Runs one connection test. Never throws: every outcome, including a refusal of the SSRF guard, is a result with a code. */
export async function runConnectionTest(input: ConnectionTestInput): Promise<ConnectionTestResult> {
  const prepared = prepareConnectionTest(input);
  if (!prepared.ok) {
    const configured = input.authType !== undefined && input.authType !== null && input.authType !== '' && input.authType !== 'none';
    return failure(prepared.code, prepared.message, { latencyMs: 0, hasCredentials: configured });
  }
  const test = prepared.test;
  const startedAt = Date.now();
  let response: ProbeResponse;
  try {
    response = await probeEndpoint(test.url.href, {
      method: test.method,
      headers: test.headers,
      body: test.body,
      timeoutMs: CONNECTION_TEST_LIMITS.timeoutMs,
      maxBodyBytes: CONNECTION_TEST_LIMITS.maxBodyBytes,
    });
  } catch (error) {
    const { code, message } = classifyNetworkError(error);
    return failure(code, message, { latencyMs: Date.now() - startedAt, hasCredentials: test.hasCredentials, testedEndpoint: test.label });
  }
  const latencyMs = Date.now() - startedAt;
  const details = { latencyMs, hasCredentials: test.hasCredentials, statusCode: response.status, testedEndpoint: test.label };

  // Only a success status the person expected passes. The range is checked here as well, so that no configuration can ever make a refusal, a redirect or a failure the answer a test waits for.
  const accepted = response.status >= 200 && response.status < 300 && test.expectedStatusCodes.includes(response.status);
  if (!accepted) return judgeUnexpectedStatus(test, response, latencyMs);
  if (isWebPage(response, test.method)) {
    return failure(CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE, 'The address answered with a web page, not an API response. Check that the Base URL and the test endpoint point at the API.', details);
  }
  if (reportsAnError(response)) {
    return failure(
      CONNECTION_TEST_CODE.UNEXPECTED_RESPONSE,
      `The endpoint answered HTTP ${response.status}, but its answer reports an error. Check the Base URL, the test endpoint and the authentication.`,
      details,
    );
  }

  const { authentication, finding } = await verifyAuthentication(test, CONNECTION_TEST_LIMITS.totalTimeoutMs - (Date.now() - startedAt));
  return {
    reachable: true,
    code: CONNECTION_TEST_CODE.SUCCESS,
    message: successMessage(test, response.status, finding),
    statusCode: response.status,
    latencyMs,
    testedEndpoint: test.label,
    authentication,
  };
}
