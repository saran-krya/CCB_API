/**
 * The vocabulary of the integration "Test connection": what a test can conclude, and the limits it runs under.
 *
 * A test succeeds ONLY when the configured test endpoint of the provider answered with one of the expected status codes and was not a web page; whether the configured credentials were
 * genuinely accepted is reported separately (`authentication`), never assumed. See connection-test.runner.ts.
 */

/** Every conclusion a connection test can reach. Exactly one is returned. */
export const CONNECTION_TEST_CODE = {
  SUCCESS: 'SUCCESS',
  AUTHENTICATION_FAILED: 'AUTHENTICATION_FAILED',
  INVALID_URL: 'INVALID_URL',
  INVALID_ENDPOINT: 'INVALID_ENDPOINT',
  HOST_UNREACHABLE: 'HOST_UNREACHABLE',
  CONNECTION_FAILED: 'CONNECTION_FAILED',
  TIMEOUT: 'TIMEOUT',
  ENDPOINT_NOT_FOUND: 'ENDPOINT_NOT_FOUND',
  METHOD_NOT_ALLOWED: 'METHOD_NOT_ALLOWED',
  UNEXPECTED_RESPONSE: 'UNEXPECTED_RESPONSE',
  CONFIGURATION_ERROR: 'CONFIGURATION_ERROR',
  TLS_ERROR: 'TLS_ERROR',
  /** The address is one this server never connects to (loopback, private, link-local, cloud metadata, reserved) — the SSRF guard refused it before any request was sent. */
  BLOCKED: 'BLOCKED',
} as const;

export type ConnectionTestCode = (typeof CONNECTION_TEST_CODE)[keyof typeof CONNECTION_TEST_CODE];

/**
 * What the test established about the credentials — stated honestly, never implied:
 *  - `verified`        the provider ACCEPTED the configured credentials and REFUSED the same request both without them and with a deliberately wrong one, so the endpoint genuinely requires
 *                      authentication and checks its value (not merely that a header is present).
 *  - `not_verified`    credentials are configured, but nothing shows the provider checked them: it answered the same without them (a public endpoint), answered the same to a wrong value,
 *                      answered neither with a refusal, or the repeats could not be made (a POST test, no time left, a failure).
 *  - `not_applicable`  no authentication is configured.
 */
export const CONNECTION_TEST_AUTHENTICATION = {
  VERIFIED: 'verified',
  NOT_VERIFIED: 'not_verified',
  NOT_APPLICABLE: 'not_applicable',
} as const;

export type ConnectionTestAuthentication = (typeof CONNECTION_TEST_AUTHENTICATION)[keyof typeof CONNECTION_TEST_AUTHENTICATION];

export const CONNECTION_TEST_METHODS = ['GET', 'HEAD', 'POST'] as const;
export type ConnectionTestMethod = (typeof CONNECTION_TEST_METHODS)[number];

export const CONNECTION_TEST_LIMITS = {
  baseUrlMaxLength: 500,
  endpointMaxLength: 500,
  /** A request body is only for the provider that needs one to answer; a health check never needs much. */
  bodyMaxLength: 10_000,
  headersMax: 20,
  headerNameMaxLength: 100,
  headerValueMaxLength: 2_000,
  expectedStatusCodesMax: 10,
  /** The whole test request — name resolution, connection, TLS and the response — must finish within this. */
  timeoutMs: 10_000,
  /** The two repeats that follow a success (one without credentials, one with a wrong value) run together and share what is left of `totalTimeoutMs`, at most this long: the provider has just answered. */
  repeatTimeoutMs: 8_000,
  /** The whole test — the request and, after a success, its repeats — is never given longer than this. */
  totalTimeoutMs: 15_000,
  /** With less than this left of the total the repeats are not started (an answer could not be trusted to arrive in time) and the credentials are reported as not verified. */
  minRepeatBudgetMs: 1_500,
  /** The most the look at where a redirect points (a name lookup) may take. It only decides the wording of the result, so it never holds the test up. */
  redirectCheckTimeoutMs: 3_000,
  /** How many different tests may run at once on this server (each is a real outbound request, up to three): beyond it a test is refused (HTTP 429), not queued. */
  maxConcurrentTests: 10,
  /** Only the start of a response is ever read (enough to tell an API answer from a web page); the rest is dropped. */
  maxBodyBytes: 64 * 1024,
} as const;

/** Expected when the person has not named any: a plain GET of a health or read-only endpoint answers 200. */
export const DEFAULT_EXPECTED_STATUS_CODES: readonly number[] = [200];

/** The expected statuses are SUCCESS statuses: a 3xx is a redirect (never followed) and a 4xx / 5xx is a refusal or a failure, so none of them can ever be what a passing test is waiting for. */
export const EXPECTED_STATUS_RANGE = { min: 200, max: 299 } as const;

/** The start of the deliberately wrong credential the test sends to learn whether the provider checks the VALUE of a credential. Clearly not anyone's key, so it can never match a real one. */
export const WRONG_CREDENTIAL_PREFIX = 'ccb-probe-';

/** The answer (HTTP 429) when too many different tests are already running on this server. */
export const CONNECTION_TEST_BUSY_MESSAGE = 'Too many connection tests are running right now. Wait a moment and try again.';

export const DEFAULT_TEST_METHOD: ConnectionTestMethod = 'GET';

/** Names a person may not set: the transport owns them (setting one could corrupt or smuggle a request). */
export const FORBIDDEN_TEST_HEADERS: ReadonlySet<string> = new Set([
  'host',
  'content-length',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'expect',
  'accept-encoding',
  'proxy-authorization',
  'proxy-connection',
]);

/** Sent unless the person's headers already name them: many APIs refuse a request without a User-Agent, and a health check is a JSON conversation. */
export const DEFAULT_TEST_HEADERS: Readonly<Record<string, string>> = {
  Accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
  'User-Agent': 'CCB-Integration-ConnectionTest/1.0',
};
