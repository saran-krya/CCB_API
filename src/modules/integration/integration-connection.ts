/**
 * The stored CONNECTION of an integration source (`authConfig`, one encrypted blob) — what an edit screen may be shown of it, and how an edit that leaves a secret blank keeps the one that is stored.
 *
 *   {
 *     baseUrl, authType: 'none' | 'api_key' | 'bearer' | 'basic',
 *     apiKey, apiKeyHeader, bearerToken, basicUsername, basicPassword,        ← the secrets are apiKey, bearerToken, basicPassword
 *     connectionTest: { testEndpoint, method, expectedStatusCodes, body, headers }
 *   }
 *
 * Two rules, both pure (no I/O) so they are pinned by a spec:
 *   1. `connectionDetailsOf` is the view an edit screen is given: everything EXCEPT the secrets, which are reported as "stored / not stored" and never as values. A header whose name looks like a credential
 *      (Authorization, X-Api-Token …) is returned with its value masked — the person sees that it exists and keeps it by leaving it as it is.
 *   2. `mergeStoredConnection` / `fillBlankSecrets` / `unmaskHeaders` are how a save, a connection test or a sync contract check that comes back from such a screen is completed: a secret left blank is the
 *      stored one — but only while the authentication METHOD is unchanged (a key never travels into a different method), and a masked header value is the stored value of that header.
 * Nothing here logs or returns a secret.
 */

export const CONNECTION_AUTH_TYPES = ['none', 'api_key', 'bearer', 'basic'] as const;
export type ConnectionAuthType = (typeof CONNECTION_AUTH_TYPES)[number];

/** What a masked header value is written as. A value of exactly this text means "the one already stored". */
export const MASKED_HEADER_VALUE = '********';

/** A header name that names a credential: its value is not shown (it is masked) and is kept when the screen sends the mask back. */
const CREDENTIAL_HEADER = /auth|token|secret|key|passw|credential|cookie|signature|session/i;

type Blob = Record<string, unknown>;

export interface ConnectionDetails {
  baseUrl: string | null;
  authType: ConnectionAuthType;
  apiKeyHeader: string | null;
  basicUsername: string | null;
  /** Which secrets are stored — never their values. `bearerToken` is the Bearer method's token, or the API key method's optional access token. */
  secrets: { apiKey: boolean; bearerToken: boolean; basicPassword: boolean };
  test: {
    endpoint: string | null;
    method: 'GET' | 'HEAD' | 'POST';
    expectedStatusCodes: number[] | null;
    body: string | null;
    headers: Record<string, string> | null;
  };
}

const isRecord = (value: unknown): value is Blob => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const filled = (value: unknown): boolean => typeof value === 'string' && value.trim() !== '';

/** The authentication method a connection says (none when it says nothing, or something unknown). */
export function authTypeOf(config: unknown): ConnectionAuthType {
  const type = isRecord(config) ? config.authType : undefined;
  return (CONNECTION_AUTH_TYPES as readonly unknown[]).includes(type) ? (type as ConnectionAuthType) : 'none';
}

/** The secrets each method carries (the wire keys of the blob). */
const SECRETS_OF: Record<ConnectionAuthType, readonly string[]> = {
  none: [],
  api_key: ['apiKey', 'bearerToken'],
  bearer: ['bearerToken'],
  basic: ['basicPassword'],
};

/** The non-secret view of a stored connection, or null when nothing is stored. */
export function connectionDetailsOf(stored: unknown): ConnectionDetails | null {
  if (!isRecord(stored)) return null;
  const authType = authTypeOf(stored);
  const test = isRecord(stored.connectionTest) ? stored.connectionTest : {};
  const method = typeof test.method === 'string' ? test.method.toUpperCase() : 'GET';
  const codes = Array.isArray(test.expectedStatusCodes) ? test.expectedStatusCodes.filter((code): code is number => typeof code === 'number') : [];
  const headers = isRecord(test.headers)
    ? Object.fromEntries(Object.entries(test.headers).filter((entry): entry is [string, string] => typeof entry[1] === 'string').map(([name, value]) => [name, CREDENTIAL_HEADER.test(name) ? MASKED_HEADER_VALUE : value]))
    : null;
  return {
    baseUrl: filled(stored.baseUrl) ? text(stored.baseUrl).trim() : null,
    authType,
    apiKeyHeader: filled(stored.apiKeyHeader) ? text(stored.apiKeyHeader).trim() : null,
    basicUsername: authType === 'basic' && filled(stored.basicUsername) ? text(stored.basicUsername) : null,
    secrets: {
      apiKey: authType === 'api_key' && filled(stored.apiKey),
      bearerToken: (authType === 'bearer' || authType === 'api_key') && filled(stored.bearerToken),
      basicPassword: authType === 'basic' && filled(stored.basicPassword),
    },
    test: {
      endpoint: filled(test.testEndpoint) ? text(test.testEndpoint).trim() : null,
      method: method === 'HEAD' || method === 'POST' ? method : 'GET',
      expectedStatusCodes: codes.length > 0 ? codes : null,
      body: filled(test.body) ? text(test.body) : null,
      headers: headers && Object.keys(headers).length > 0 ? headers : null,
    },
  };
}

/**
 * The secrets a request leaves blank, taken from the stored connection — only while the request names the SAME authentication method as the stored one. Returned as a patch (a request is never mutated).
 */
export function fillBlankSecrets(stored: unknown, submitted: Blob): Blob {
  if (!isRecord(stored)) return {};
  const type = authTypeOf(submitted);
  if (type !== authTypeOf(stored)) return {};
  const patch: Blob = {};
  for (const key of SECRETS_OF[type]) {
    if (!filled(submitted[key]) && filled(stored[key])) patch[key] = stored[key];
  }
  return patch;
}

/** The stored headers of the connection test (the saved ones), by lower-case name. */
function storedHeaders(stored: unknown): Map<string, string> {
  const test = isRecord(stored) && isRecord(stored.connectionTest) ? stored.connectionTest : {};
  const headers = isRecord(test.headers) ? test.headers : {};
  return new Map(Object.entries(headers).filter((entry): entry is [string, string] => typeof entry[1] === 'string').map(([name, value]) => [name.toLowerCase(), value]));
}

/** The headers a request sends with each masked value replaced by the stored value of the header of that name; a masked value with nothing stored behind it is reported (the person enters it again). */
export function unmaskHeaders(stored: unknown, submitted: unknown): { headers: Record<string, string> | undefined; problem?: string } {
  if (!isRecord(submitted)) return { headers: undefined };
  const kept = storedHeaders(stored);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(submitted)) {
    if (value === MASKED_HEADER_VALUE) {
      const original = kept.get(name.trim().toLowerCase());
      if (original === undefined) return { headers: undefined, problem: `The value of the "${name.slice(0, 40)}" header was hidden and nothing is stored to keep for it — enter its value again.` };
      headers[name] = original;
    } else {
      headers[name] = value as string;
    }
  }
  return { headers };
}

/**
 * A connection submitted by an edit, completed with what is stored: a blank secret of the unchanged method is the stored secret, and a masked header value the stored header. The submitted connection is
 * otherwise exactly what the person saved (a removed header is removed, a changed address changed) — only blanks are filled.
 */
export function mergeStoredConnection(stored: unknown, submitted: Blob): { config: Blob; problem?: string } {
  const config: Blob = { ...submitted, ...fillBlankSecrets(stored, submitted) };
  const test = isRecord(submitted.connectionTest) ? submitted.connectionTest : null;
  if (test && isRecord(test.headers)) {
    const { headers, problem } = unmaskHeaders(stored, test.headers);
    if (problem) return { config, problem };
    config.connectionTest = { ...test, headers };
  }
  return { config };
}
