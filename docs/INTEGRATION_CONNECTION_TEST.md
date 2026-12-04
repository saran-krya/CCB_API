# Integration "Test connection"

`POST /integration-sources/test-connection` (permission: `INTEGRATION_SOURCE_MANAGE` or `PLATFORM_INTEGRATION_MANAGE` — see `INTEGRATION_RESPONSIBILITIES.md`). Stateless: it tests the connection **described in the request**, never a saved source's secret, so the wizard and the manual form can test before Save.

**A test succeeds only when the provider's configured test endpoint answered with a status that was expected, and the answer was not a web page.** Whether the credentials were genuinely accepted is reported separately (`authentication`) and is never assumed.

## Why the previous test reported success for anything

The earlier `testHttpConnection` did one GET of the Base URL itself and called **any 2xx "reachable"**:

- a YouTube watch URL, an ordinary web page, or any public address answers 200 → "Reachable";
- the credentials were attached but nothing checked them: a public endpoint ignores a random API key / token and still answers 200;
- a blank API key / token was silently skipped (`buildAuthHeaders` adds a header only if the value is non-empty) — an unauthenticated request went out and "succeeded";
- there was no separate test endpoint, no expected status, no distinction between a refused credential, a missing endpoint, a timeout or a bad certificate — only `reachable` + a message.

## The flow (`src/modules/integration/connection-test/`)

1. **Validate** (`connection-test.config.ts`, pure, nothing is sent): the Base URL must be an http(s) address with a host, no credentials and no fragment (`INVALID_URL`); a query string is refused only when a test endpoint is to be joined below it (with no endpoint the Base URL itself is called, as the sync adapter calls it); the test endpoint must be a **path** below the Base URL — no other host, no `..`, no fragment, no scheme (`INVALID_ENDPOINT`); the method (GET / HEAD / POST), body (POST only), expected statuses (**success statuses only, 200–299**, default 200 — a redirect, a refusal or a failure can never be what a passing test waits for), headers and credentials must be complete and usable — an API key / bearer token **without** its secret, or a Basic method without a user name, is `CONFIGURATION_ERROR`, never replaced by a default (an empty Basic *password* is allowed: some providers take the key as the user name).
2. **Join** the endpoint below the Base URL's own path (`https://api.provider.com/v1` + `/health` → `/v1/health`); the result can never leave the Base URL's host.
3. **Request** (`probeEndpoint` in `common/utils/connection-test.util.ts`): the one SSRF-guarded network call — see below. One deadline (10 s) covers name resolution, connection, TLS and the answer; only the first 64 KiB of the answer is read.
4. **Judge** (`connection-test.runner.ts`): an expected 2xx status is a success **unless** the answer is a web page or says in its own body that the request failed. 401/403 → `AUTHENTICATION_FAILED`; 404 → `ENDPOINT_NOT_FOUND`; 405 → `METHOD_NOT_ALLOWED`; a redirect → not followed (`UNEXPECTED_RESPONSE`, or `BLOCKED` when it points at an address the guard refuses — that look has its own 3 s limit and never holds the test up); 429 / 5xx / anything else → `UNEXPECTED_RESPONSE`. Network errors: `HOST_UNREACHABLE`, `CONNECTION_FAILED`, `TIMEOUT`, `TLS_ERROR` (a certificate that cannot be trusted, and — worded differently — a handshake that failed, such as `https` to a port that does not speak TLS).
   - *A web page*: the body decides when there is one — HTML markup at its start is a page whatever the server calls it, and JSON or plain text (a health `OK` is often sent as `text/html`) is not one however it is labelled. A HEAD answer has no body, so its content type decides.
   - *A body that reports an error* (some APIs answer 200 to everything): a JSON object with `success` / `ok` false, an error `status`, or a filled `error` / `errors` → `UNEXPECTED_RESPONSE`. Deliberately conservative: anything else (a list, text, a body that was cut short) is not judged.
5. **Verify the credentials** (only after a success, only when credentials are configured, only for GET / HEAD — a second POST could act twice, and no repeat is made once less than 1.5 s is left of the 15 s the whole test is given): the same request is repeated **twice, together** — once **without** the credentials, and once with a deliberately **wrong** one (random, `ccb-probe-…`, never derived from the real credential, so it can never be somebody else's key; for Basic the user name is random too, so no real account is counted against). Only when the provider refuses **both** (401/403, or a body that says so) has it shown that it *requires* authentication **and checks the value** → `authentication: "verified"`. Otherwise `authentication: "not_verified"`, and the message says why: it answers the same without credentials (a public endpoint); it answers the same to a wrong value (it only looks for a header — the case a repeat without credentials alone would have called verified); the two answers show nothing either way; or the repeats could not be made (a POST test, no time left, a failure). No credentials configured → `not_applicable`. *Residual:* a provider that accepts any **well-formed** key but rejects the clearly-labelled probe would still be called verified — a look-alike probe would close that, but could hit another customer's real key on a short-key provider, so it is not used.

## Result

```json
{
  "reachable": true,              // the whole test passed (code === "SUCCESS") — kept for existing callers; NOT "a server answered"
  "code": "SUCCESS",              // SUCCESS | AUTHENTICATION_FAILED | INVALID_URL | INVALID_ENDPOINT | HOST_UNREACHABLE | CONNECTION_FAILED | TIMEOUT |
                                  // ENDPOINT_NOT_FOUND | METHOD_NOT_ALLOWED | UNEXPECTED_RESPONSE | CONFIGURATION_ERROR | TLS_ERROR | BLOCKED
  "message": "…",                 // one safe sentence; never a credential, a header, a URL's query string or any of the provider's response
  "statusCode": 200,
  "latencyMs": 320,
  "testedEndpoint": "GET /api/v1/health",   // method + path only
  "authentication": "verified"    // verified | not_verified | not_applicable
}
```

## Request (all new fields optional — an old request still works)

`providerKey` (the provider profile — see below), `baseUrl`, `testEndpoint`, `method` (GET | HEAD | POST), `expectedStatusCodes`, `authType` + credentials (`none`, `api_key` + `apiKeyHeader`, `bearer`, `basic`), `headers` (extra headers the provider requires — not credentials), `body` (POST only). Text fields are not rejected with a bare 400: the test answers `INVALID_URL` / `INVALID_ENDPOINT` / `CONFIGURATION_ERROR` saying what to fix.

## SSRF and safety

- `resolveSafeTarget` resolves the host **and validates every resolved address**: loopback, private (RFC 1918), carrier-grade NAT, link-local (including `169.254.169.254`), multicast and reserved addresses are refused (`BLOCKED`); `localhost` is refused without a lookup. IPv6 is judged on its **16-bit groups, never its text**: the forms that carry an IPv4 address — IPv4-mapped, IPv4-compatible, SIIT, NAT64 `64:ff9b::/96` and 6to4 `2002::/16` — are judged by the IPv4 address inside them (so `64:ff9b::a9fe:a9fe` is the metadata address), while Teredo, documentation and discard-only space, the local-use NAT64 prefix, site-local, link-local and multicast are never connected to. A string that is not an address is refused.
- The connection is **pinned to the validated IP** (never re-resolved, so DNS rebinding cannot change the target); every request — the test and each repeat — validates its own lookup; `Host` and the TLS server name carry the real host. Certificates are always validated (`rejectUnauthorized: true` is stated on the request, so `NODE_TLS_REJECT_UNAUTHORIZED=0` in the environment cannot switch it off for the one request that sends credentials; `TLS_ERROR` on failure).
- Redirects are **never followed**. A `Location` that points at a refused address is reported as `BLOCKED`.
- Only http/https; headers cannot carry line breaks and cannot set `Host`, `Content-Length`, `Transfer-Encoding`, `Connection` …; no retries; the response is read only up to 64 KiB.
- **Load**: one request at a time per identical request from the same caller (`IntegrationSourceService.testConnection` — a double click or a retry joins the running test); at most **10 different tests at once** on the server (an 11th is refused with HTTP 429, not queued); **20 tests per minute per client** (`@Throttle(connectionTestRateLimit())`, tunable with `THROTTLE_CONNECTION_TEST_LIMIT` / `THROTTLE_CONNECTION_TEST_TTL_SECONDS`); the whole test — request and repeats — never takes longer than 15 s.
- Credentials are never logged, never returned, and never part of an error message; the request body of the endpoint, its headers and the provider's answer are not echoed.

## Under a provider profile, and apart from the sync contract

`providerKey` names the provider profile the connection is for (`PROVIDER_PROFILES.md`); omitted, the default profile (Generic REST API) applies. The profile fills in what the request leaves out — its `connectionTest` suggestions (`testEndpoint`, `method`, `expectedStatusCodes`) — and never overrides what the request says; an authentication method the profile does not accept is a `CONFIGURATION_ERROR` result (nothing is sent); a planned or unknown provider is refused with `400`, because there is nothing to test.

**A passing connection test does not mean synchronization is valid.** The test answers two questions only — can CCB reach the endpoint you named, and is the authentication accepted — and it may be pointed at any endpoint (a health check is a good one). Whether the endpoint a SYNC actually calls answers in the structure the sync reads is a separate question with its own endpoint and result: `POST /integration-sources/validate-sync-contract` (`:id/validate-sync-contract` for a saved source), which fetches one page per entity type through the same profile-driven request a synchronization sends, writes nothing, and reports structure only. The screens show the two results separately, and neither implies the other.

## Saving the test definition (no migration)

The test definition is part of the connection. The web sends it with the connection as `authConfig.connectionTest` (`testEndpoint`, `method`, `expectedStatusCodes`, `body`, `headers` — only what differs from the defaults). `authConfig` is the existing encrypted, write-only blob, so **no schema change** was needed; `create` / `update` validate the section with the same rules the test runs under (`validateSavedConnectionTest`: `400` for a definition that could never be tested — including a custom header that would clash with the saved authentication method's own header, checked with placeholder credentials since the secrets are not that check's business). Like the Base URL, it is saved only when a connection is saved (a connection nobody touched is never sent, so saved credentials are never overwritten), and — because `authConfig` is never returned by a read — it is not shown again when a source is edited; type it again to re-test.

> If the definition should be shown and editable without re-entering credentials, it would need its own (non-secret) column on `integration_sources` — a migration, not done here.
