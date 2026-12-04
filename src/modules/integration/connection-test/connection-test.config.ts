import { randomBytes } from 'node:crypto';
import { buildAuthHeaders } from '../../../common/utils/connection-test.util';
import {
  CONNECTION_TEST_CODE,
  CONNECTION_TEST_LIMITS,
  CONNECTION_TEST_METHODS,
  ConnectionTestMethod,
  DEFAULT_EXPECTED_STATUS_CODES,
  DEFAULT_TEST_HEADERS,
  DEFAULT_TEST_METHOD,
  EXPECTED_STATUS_RANGE,
  FORBIDDEN_TEST_HEADERS,
  WRONG_CREDENTIAL_PREFIX,
} from './connection-test.constants';

/**
 * Turns what a person entered (a Base URL, a test endpoint, a method, the expected status codes, an authentication method and its credentials, optional headers and body) into the ONE request the
 * test sends — or says, in words, what is wrong with it. Pure: nothing here touches the network, so every rule is testable on its own.
 *
 * Nothing is guessed and nothing is skipped silently: an API key method without a key, a Base URL that is not an API address, an endpoint that is not a path — each is refused here, BEFORE any request
 * is sent, with the reason. (The previous test sent whatever it was given, minus any credential that was blank, and called any 2xx a success.)
 */

/** What a caller may send. Every field is checked as untrusted text, whatever the transport validated before. */
export interface ConnectionTestInput {
  baseUrl?: unknown;
  authType?: unknown;
  apiKey?: unknown;
  apiKeyHeader?: unknown;
  bearerToken?: unknown;
  basicUsername?: unknown;
  basicPassword?: unknown;
  headers?: unknown;
  testEndpoint?: unknown;
  method?: unknown;
  expectedStatusCodes?: unknown;
  body?: unknown;
}

export type PreparationFailureCode = typeof CONNECTION_TEST_CODE.INVALID_URL | typeof CONNECTION_TEST_CODE.INVALID_ENDPOINT | typeof CONNECTION_TEST_CODE.CONFIGURATION_ERROR;

export interface PreparedConnectionTest {
  /** The final address: the Base URL with the test endpoint joined to it. */
  url: URL;
  method: ConnectionTestMethod;
  /** Every header the test sends: the defaults, the person's headers and the credentials. */
  headers: Record<string, string>;
  /** The same request WITHOUT the credentials (the person's own headers stay) — what the test sends a second time to learn whether the endpoint requires them. */
  headersWithoutCredentials: Record<string, string>;
  /** The same request with a deliberately WRONG credential in the place of the real one (absent when no authentication is configured) — what the test sends to learn whether the endpoint checks
   *  the VALUE of a credential or only that one is present. Never derived from the real credential: random, and clearly labelled (so it can never be somebody else's key). */
  headersWithWrongCredential?: Record<string, string>;
  body?: string;
  expectedStatusCodes: number[];
  authType: 'none' | 'api_key' | 'bearer' | 'basic';
  /** An authentication method other than none is configured (and, having passed validation, complete). */
  hasCredentials: boolean;
  /** The request in words for the result — the method and the PATH, never the host and never a query string (which may carry a secret). */
  label: string;
}

export type Preparation = { ok: true; test: PreparedConnectionTest } | { ok: false; code: PreparationFailureCode; message: string };

const fail = (code: PreparationFailureCode, message: string): Preparation => ({ ok: false, code, message });

// RFC 9110 token characters: what an HTTP header name may contain.
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
// Printable ASCII and Latin-1 (what Node accepts in a header value); no control characters, so no line break can be smuggled into a request.
const HEADER_VALUE = /^[\t -~\u0080-ÿ]*$/;
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f]/;
const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i;
const TRAVERSAL_SEGMENT = /^(\.|%2e){2}$/i;

type Parsed<T> = { value: T } | { message: string };

/**
 * The Base URL: the address of the API itself — an http(s) address with a host, no credentials and no fragment (neither is ever sent). A query string is refused too, unless `allowQuery`: with NO test
 * endpoint the Base URL itself is what is called, exactly as the sync adapter calls it (it keeps a query string the Base URL carries), so one is allowed; with a test endpoint it would be ambiguous
 * which part the query belongs to, so the endpoint is joined below a query-free Base URL and carries its own.
 */
export function parseBaseUrl(raw: unknown, options: { allowQuery?: boolean } = {}): Parsed<URL> {
  if (typeof raw !== 'string' || raw.trim() === '') return { message: 'Enter the Base URL, for example https://api.example.com.' };
  const value = raw.trim();
  if (value.length > CONNECTION_TEST_LIMITS.baseUrlMaxLength) return { message: `The Base URL is too long (at most ${CONNECTION_TEST_LIMITS.baseUrlMaxLength} characters).` };
  if (CONTROL_OR_SPACE.test(value)) return { message: 'The Base URL must not contain spaces or control characters.' };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { message: 'The Base URL is not a valid address. Use one that starts with http:// or https://, for example https://api.example.com.' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { message: 'Only http:// and https:// addresses can be tested.' };
  if (!url.hostname) return { message: 'The Base URL needs a host name, for example https://api.example.com.' };
  if (url.username || url.password) return { message: 'Remove the user name and password from the Base URL and enter them under Authentication.' };
  if (url.hash || value.includes('#')) return { message: 'The Base URL must not contain a fragment (#).' };
  if ((url.search || value.includes('?')) && !options.allowQuery) {
    return {
      message:
        'With a test endpoint, the Base URL cannot contain a query string: the endpoint is joined below the Base URL (for example https://api.example.com/v1). Move the query string into the test endpoint.',
    };
  }
  return { value: url };
}

/**
 * The address the test calls: the test endpoint joined onto the Base URL. The endpoint is a PATH (with an optional query string), joined below the Base URL's own path — Base URL
 * `https://api.example.com/v1` and endpoint `/health` give `https://api.example.com/v1/health`. It can never name another host, climb out of the Base URL (`..`), or carry a fragment. No endpoint
 * means the Base URL itself is what is tested.
 */
export function buildTestUrl(base: URL, rawEndpoint: unknown): Parsed<URL> {
  if (rawEndpoint === undefined || rawEndpoint === null || (typeof rawEndpoint === 'string' && rawEndpoint.trim() === '')) return { value: new URL(base.href) };
  if (typeof rawEndpoint !== 'string') return { message: 'The test endpoint must be text.' };
  const endpoint = rawEndpoint.trim();
  if (endpoint.length > CONNECTION_TEST_LIMITS.endpointMaxLength) return { message: `The test endpoint is too long (at most ${CONNECTION_TEST_LIMITS.endpointMaxLength} characters).` };
  if (CONTROL_OR_SPACE.test(endpoint) || endpoint.includes('\\')) return { message: 'The test endpoint must not contain spaces, backslashes or control characters.' };
  if (SCHEME_PREFIX.test(endpoint) || endpoint.startsWith('//')) return { message: 'Enter only the path of the test endpoint (for example /api/v1/health), not a full address.' };
  if (endpoint.includes('#')) return { message: 'The test endpoint must not contain a fragment (#).' };

  const queryAt = endpoint.indexOf('?');
  const path = queryAt === -1 ? endpoint : endpoint.slice(0, queryAt);
  const query = queryAt === -1 ? '' : endpoint.slice(queryAt);
  if (path.split('/').some((segment) => TRAVERSAL_SEGMENT.test(segment))) return { message: 'The test endpoint must not contain ".." segments.' };

  // Only a query string ("?ping=1"): it belongs to the Base URL's own path exactly as written — joining would force a trailing slash on it, and "/v1" and "/v1/" are different addresses to many servers.
  if (path === '') {
    const same = new URL(base.href);
    same.search = query;
    return { value: same };
  }

  const root = new URL(base.href);
  if (!root.pathname.endsWith('/')) root.pathname = `${root.pathname}/`;
  let url: URL;
  try {
    // "./" keeps a first segment such as "a:b" a path, never a scheme.
    url = new URL(`./${path.replace(/^\/+/, '')}${query}`, root);
  } catch {
    return { message: 'The test endpoint is not a valid path.' };
  }
  if (url.origin !== root.origin || !url.pathname.startsWith(root.pathname)) return { message: 'The test endpoint must stay below the Base URL.' };
  return { value: url };
}

function parseMethodAndBody(input: ConnectionTestInput): { method: ConnectionTestMethod; body?: string } | { message: string } {
  const rawMethod = input.method === undefined || input.method === null || input.method === '' ? DEFAULT_TEST_METHOD : input.method;
  const method = typeof rawMethod === 'string' ? (rawMethod.trim().toUpperCase() as ConnectionTestMethod) : undefined;
  if (!method || !CONNECTION_TEST_METHODS.includes(method)) return { message: `The test method must be one of ${CONNECTION_TEST_METHODS.join(', ')}.` };
  if (input.body === undefined || input.body === null || input.body === '') return { method };
  if (typeof input.body !== 'string') return { message: 'The request body must be text.' };
  if (method !== 'POST') return { message: 'A request body can only be sent with POST. Choose POST, or remove the body.' };
  if (input.body.length > CONNECTION_TEST_LIMITS.bodyMaxLength) return { message: `The request body is too long (at most ${CONNECTION_TEST_LIMITS.bodyMaxLength} characters).` };
  return { method, body: input.body };
}

function parseExpectedStatusCodes(raw: unknown): { codes: number[] } | { message: string } {
  if (raw === undefined || raw === null) return { codes: [...DEFAULT_EXPECTED_STATUS_CODES] };
  if (!Array.isArray(raw)) return { message: 'The expected status codes must be a list of numbers, for example 200.' };
  if (raw.length === 0) return { codes: [...DEFAULT_EXPECTED_STATUS_CODES] };
  if (raw.length > CONNECTION_TEST_LIMITS.expectedStatusCodesMax) return { message: `At most ${CONNECTION_TEST_LIMITS.expectedStatusCodesMax} expected status codes can be given.` };
  const codes: number[] = [];
  for (const code of raw) {
    if (typeof code !== 'number' || !Number.isInteger(code) || code < EXPECTED_STATUS_RANGE.min || code > EXPECTED_STATUS_RANGE.max) {
      return { message: `Each expected status code must be a success status: a whole number from ${EXPECTED_STATUS_RANGE.min} to ${EXPECTED_STATUS_RANGE.max}.` };
    }
    if (!codes.includes(code)) codes.push(code);
  }
  return { codes };
}

/** The credentials of the chosen method, validated. Anything missing or unusable is refused here — never replaced by a default, never dropped. */
function parseAuth(input: ConnectionTestInput): { authType: PreparedConnectionTest['authType']; fields: Record<string, string> } | { message: string } {
  const authType = input.authType === undefined || input.authType === null || input.authType === '' ? 'none' : input.authType;
  const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
  switch (authType) {
    case 'none':
      return { authType: 'none', fields: {} };
    case 'api_key': {
      const apiKey = text(input.apiKey);
      if (!apiKey) return { message: 'Enter the API key. A test without it would not show whether the provider accepts your key.' };
      if (!HEADER_VALUE.test(apiKey)) return { message: 'The API key contains characters that cannot be sent in an HTTP header (line breaks or unsupported symbols).' };
      const header = text(input.apiKeyHeader);
      if (header && (header.length > CONNECTION_TEST_LIMITS.headerNameMaxLength || !HEADER_NAME.test(header))) {
        return { message: 'The API key header name may contain only letters, digits and - _ . characters (at most 100).' };
      }
      if (header && FORBIDDEN_TEST_HEADERS.has(header.toLowerCase())) return { message: `"${header}" cannot be used as the API key header.` };
      // Optional access token sent as `Authorization: Bearer …` beside the key (a gateway that reads the key from its own header and a signed-in user's token from `Authorization`). Absent: only the key is sent, exactly as before.
      const accessToken = text(input.bearerToken);
      if (accessToken && (CONTROL_OR_SPACE.test(accessToken) || !HEADER_VALUE.test(accessToken))) return { message: 'The access token must not contain spaces, line breaks or unsupported symbols.' };
      return { authType: 'api_key', fields: { apiKey, ...(header ? { apiKeyHeader: header } : {}), ...(accessToken ? { bearerToken: accessToken } : {}) } };
    }
    case 'bearer': {
      const bearerToken = text(input.bearerToken);
      if (!bearerToken) return { message: 'Enter the bearer token. A test without it would not show whether the provider accepts your token.' };
      if (CONTROL_OR_SPACE.test(bearerToken) || !HEADER_VALUE.test(bearerToken)) return { message: 'The bearer token must not contain spaces, line breaks or unsupported symbols.' };
      return { authType: 'bearer', fields: { bearerToken } };
    }
    case 'basic': {
      const basicUsername = text(input.basicUsername);
      const basicPassword = typeof input.basicPassword === 'string' ? input.basicPassword : '';
      if (!basicUsername) return { message: 'Enter the user name.' };
      if (basicUsername.includes(':')) return { message: 'A user name for Basic authentication cannot contain a colon (:).' };
      if (!HEADER_VALUE.test(basicUsername) || !HEADER_VALUE.test(basicPassword)) return { message: 'The user name or password contains characters that cannot be sent in an HTTP header (line breaks or unsupported symbols).' };
      // The password may be empty: some providers take the key as the user name and nothing as the password. Only a missing USER NAME is an incomplete connection.
      return { authType: 'basic', fields: { basicUsername, basicPassword } };
    }
    default:
      return { message: 'Unknown authentication method. Choose None, API Key, Bearer Token or Username & Password.' };
  }
}

/** The person's own headers (required by the provider, not credentials), validated and keyed in their own case. */
function parseHeaders(raw: unknown): { headers: Record<string, string> } | { message: string } {
  if (raw === undefined || raw === null) return { headers: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { message: 'The headers must be a list of name and value pairs.' };
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > CONNECTION_TEST_LIMITS.headersMax) return { message: `At most ${CONNECTION_TEST_LIMITS.headersMax} headers can be given.` };
  const headers: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [rawName, rawValue] of entries) {
    const name = rawName.trim();
    if (!name || name.length > CONNECTION_TEST_LIMITS.headerNameMaxLength || !HEADER_NAME.test(name)) return { message: `"${rawName.slice(0, 40)}" is not a valid header name.` };
    if (FORBIDDEN_TEST_HEADERS.has(name.toLowerCase())) return { message: `The ${name} header is set by CCB and cannot be given.` };
    if (seen.has(name.toLowerCase())) return { message: `The ${name} header is given twice.` };
    if (typeof rawValue !== 'string' || rawValue.length > CONNECTION_TEST_LIMITS.headerValueMaxLength || !HEADER_VALUE.test(rawValue)) {
      return { message: `The value of the ${name} header is not valid (text without line breaks, at most ${CONNECTION_TEST_LIMITS.headerValueMaxLength} characters).` };
    }
    seen.add(name.toLowerCase());
    headers[name] = rawValue;
  }
  return { headers };
}

const randomToken = (): string => randomBytes(16).toString('hex');

/**
 * Validates everything, then composes the one request. The first problem found is the one reported: the Base URL, then the endpoint, then the rest.
 * `options.randomToken` is for tests: the unpredictable part of the deliberately wrong credential.
 */
export function prepareConnectionTest(input: ConnectionTestInput, options: { randomToken?: () => string } = {}): Preparation {
  const hasEndpoint = input.testEndpoint !== undefined && input.testEndpoint !== null && !(typeof input.testEndpoint === 'string' && input.testEndpoint.trim() === '');
  const base = parseBaseUrl(input.baseUrl, { allowQuery: !hasEndpoint });
  if (!('value' in base)) return fail(CONNECTION_TEST_CODE.INVALID_URL, base.message);
  const target = buildTestUrl(base.value, input.testEndpoint);
  if (!('value' in target)) return fail(CONNECTION_TEST_CODE.INVALID_ENDPOINT, target.message);

  const methodAndBody = parseMethodAndBody(input);
  if ('message' in methodAndBody) return fail(CONNECTION_TEST_CODE.CONFIGURATION_ERROR, methodAndBody.message);
  const expected = parseExpectedStatusCodes(input.expectedStatusCodes);
  if ('message' in expected) return fail(CONNECTION_TEST_CODE.CONFIGURATION_ERROR, expected.message);
  const auth = parseAuth(input);
  if ('message' in auth) return fail(CONNECTION_TEST_CODE.CONFIGURATION_ERROR, auth.message);
  const custom = parseHeaders(input.headers);
  if ('message' in custom) return fail(CONNECTION_TEST_CODE.CONFIGURATION_ERROR, custom.message);

  // The credentials come from the one shared header builder (the sync adapter uses the same): nothing about them is re-implemented here.
  const credentialHeaders = buildAuthHeaders({
    baseUrl: base.value.href,
    authType: auth.authType,
    apiKey: auth.fields.apiKey,
    apiKeyHeader: auth.fields.apiKeyHeader,
    bearerToken: auth.fields.bearerToken,
    basicUsername: auth.fields.basicUsername,
    basicPassword: auth.fields.basicPassword,
  });
  const credentialNames = new Set(Object.keys(credentialHeaders).map((name) => name.toLowerCase()));
  const clash = Object.keys(custom.headers).find((name) => credentialNames.has(name.toLowerCase()));
  if (clash) return fail(CONNECTION_TEST_CODE.CONFIGURATION_ERROR, `The ${clash} header is already set by the authentication method; remove it from the headers.`);

  const defaults: Record<string, string> = {};
  const customNames = new Set(Object.keys(custom.headers).map((name) => name.toLowerCase()));
  for (const [name, value] of Object.entries(DEFAULT_TEST_HEADERS)) if (!customNames.has(name.toLowerCase())) defaults[name] = value;
  const bodyHeaders: Record<string, string> = methodAndBody.body !== undefined && !customNames.has('content-type') ? { 'Content-Type': 'application/json' } : {};
  const headersWithoutCredentials = { ...defaults, ...bodyHeaders, ...custom.headers };

  // The same method, with a random value that belongs to nobody in the place of the real credential (for Basic, a random user name too: a wrong password for a REAL user name could count against
  // that account at the provider).
  let headersWithWrongCredential: Record<string, string> | undefined;
  if (auth.authType !== 'none') {
    const wrong = `${WRONG_CREDENTIAL_PREFIX}${(options.randomToken ?? randomToken)()}`;
    headersWithWrongCredential = {
      ...headersWithoutCredentials,
      ...buildAuthHeaders({
        baseUrl: base.value.href,
        authType: auth.authType,
        apiKey: wrong,
        apiKeyHeader: auth.fields.apiKeyHeader,
        // a bearer token takes the wrong value only where the real request carries one (the Bearer method, or a key sent with an access token)
        bearerToken: auth.authType === 'bearer' || auth.fields.bearerToken ? wrong : undefined,
        basicUsername: wrong,
        basicPassword: wrong,
      }),
    };
  }

  return {
    ok: true,
    test: {
      url: target.value,
      method: methodAndBody.method,
      headers: { ...headersWithoutCredentials, ...credentialHeaders },
      headersWithoutCredentials,
      headersWithWrongCredential,
      body: methodAndBody.body,
      expectedStatusCodes: expected.codes,
      authType: auth.authType,
      hasCredentials: auth.authType !== 'none',
      label: `${methodAndBody.method} ${target.value.pathname}`,
    },
  };
}

const SAVED_SETTING_NAMES = ['testEndpoint', 'method', 'expectedStatusCodes', 'body', 'headers'];
const KNOWN_AUTH_TYPES = ['none', 'api_key', 'bearer', 'basic'];

/**
 * The connection-test settings saved with a connection (`authConfig.connectionTest`), checked by the SAME rules the test itself runs under — so a definition that could never be tested is not stored.
 * The saved authentication method takes part (its header name, and so a custom header that would clash with it), but with placeholder credentials: the secrets themselves are not this check's business
 * (an edit may carry only the settings). Returns what is wrong, in words — or undefined when there is nothing to object to (including when no settings are given).
 */
export function validateSavedConnectionTest(authConfig: Record<string, unknown> | undefined): string | undefined {
  const settings = authConfig?.connectionTest;
  if (settings === undefined) return undefined;
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) return 'The connection test settings must be an object.';
  const record = settings as Record<string, unknown>;
  const unknown = Object.keys(record).find((name) => !SAVED_SETTING_NAMES.includes(name));
  if (unknown) return `Unknown connection test setting "${unknown}".`;
  // Checked against the Base URL saved with it; a connection saved without one is only checked for the shape of the settings themselves.
  const baseUrl = typeof authConfig?.baseUrl === 'string' && authConfig.baseUrl.trim() ? authConfig.baseUrl : 'https://connection-test.invalid';
  const authType = typeof authConfig?.authType === 'string' && KNOWN_AUTH_TYPES.includes(authConfig.authType) ? authConfig.authType : 'none';
  const prepared = prepareConnectionTest({
    baseUrl,
    authType,
    apiKey: 'placeholder',
    apiKeyHeader: authConfig?.apiKeyHeader,
    bearerToken: 'placeholder',
    basicUsername: 'placeholder',
    basicPassword: '',
    testEndpoint: record.testEndpoint,
    method: record.method,
    expectedStatusCodes: record.expectedStatusCodes,
    body: record.body,
    headers: record.headers,
  });
  return prepared.ok ? undefined : `The connection test settings are not valid: ${prepared.message}`;
}
