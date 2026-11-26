# CCB API — operations guide

For the person who installs, runs and upgrades a CCB installation. CCB is on-premises software: one installation, one database, one set of secrets per
customer (docs/ON_PREMISE_SUPER_ADMIN.md). Everything here is about running **this** installation safely. The security model is in
docs/SECURITY_HARDENING.md; the first administrator and recovery are in docs/ON_PREMISE_SUPER_ADMIN.md.

> Sections are added as the platform grows; each one states what is configured by an environment variable and what by the application itself.

## 1. Requirements

| Component | Supported | Notes |
|---|---|---|
| **Node.js** | **22 LTS or 24 LTS** | See "Node.js" below. |
| MySQL | 8.0 or newer | `utf8mb4`. The runtime account should be data-only (`scripts/db/provision-db-users.sql`). |
| Redis | optional | The API runs without it (lock-out counters and caches fall back to the memory of one process). Needed to share them between several API instances. Never expose it beyond the server. |
| Mail server (SMTP) | needed for invitations and e-mail notices | `SMTP_*` in the environment file. |

### Node.js

CCB is built and tested on the Node.js LTS lines listed in `package.json` → `engines` (currently **22 and 24**), verified by the CI matrix. A Node.js
release that has reached its **end of life** no longer receives security fixes; the API logs a warning at every start when it runs on one, and
`ENFORCE_SUPPORTED_NODE=true` makes it refuse to start instead. The console's *Application Information* screen shows the same verdict.

| Node.js | End of life | Status for CCB |
|---|---|---|
| 20 | 2026-04-30 | **past end of life** — upgrade |
| 22 | 2027-04-30 | supported |
| 24 | 2028-04-30 | supported |
| 26 | 2029-04-30 | not yet in the CI matrix ("not one of the versions CCB is tested on") |

The table lives in `src/config/node-support.ts` (and, for the console, `CCB_Web/lib/constants/application-info.constants.ts`): add a row when a new major
is released.

*Upgrading the server's Node.js.* Install Node 22 or 24 (a package from your OS vendor, the NodeSource repositories, `nvm`/`fnm`, or the Windows
installer), then in the API folder: `npm ci` (it rebuilds the native modules for the new version), `npm run build`, `npm run preflight`, restart. The
repository's `.nvmrc` names the version developers use. **One dependency is pinned for Node 20:** `sanitize-html` is held at exactly `2.17.5` because
later releases require Node ≥ 22.12 (e-mail template HTML is cleaned with it). Once every machine that runs the API is on Node 22.12+, the pin can be
lifted with `npm install sanitize-html@latest` followed by the test suite.

## 2. Build, check and start

```
cd "CCB API"
npm ci                      # installs the locked dependencies (dev dependencies too: the build needs the TypeScript compiler)
npm run build               # nest build -> dist/
npm run build:check         # verifies the result (see below); add -- --strict to fail on warnings as well
npm run preflight           # verifies the CONFIGURATION and the connections (read-only; see section 3)
npm run start:prod          # node dist/src/main
```

**Where the entry point is.** The build puts the application in `dist/src/` and the operational scripts in `dist/scripts/` — a consequence of
`tsconfig.build.json` (`rootDir: "."`, `include: ["src", "scripts"]`). `start:prod` therefore runs `node dist/src/main`; the pre-start check
(`prestart:prod`) says so plainly if the build is missing. Do not "tidy" `rootDir` away: without it the compiler picks the layout from whatever
files it finds, and a one-file change can silently move the entry point. `npm run build:check` (also run in CI) fails if the layout drifts, if a
compiled file still needs the `@app/*` path alias (only `nest build` rewrites it — a plain `tsc` build does not), if a migration was not
compiled, or if compiled code remains for a source file that no longer exists (delete `dist/` and rebuild before deploying).

**Environment file.** The process reads the file named by the `APP_ENV` variable of the process itself: unset → `.env`, `dev` → `.env.dev`, any other
name → `.env.<name>` (it must exist). Start-up refuses weak or placeholder secrets, the `root` database account and `DB_SYNCHRONIZE` outside a
developer machine, and reports **key names only**, never values.

**Database migrations.** By default the API applies pending migrations when it starts (`DB_MIGRATIONS_RUN`, default on). For a least-privilege setup
(runtime account without schema rights) set `DB_MIGRATIONS_RUN=false` and apply them with a privileged account before starting the new version:

```
npm run migration:run:prod      # compiled: typeorm migration:run -d dist/src/config/data-source.js  (uses DB_MIGRATION_USERNAME/PASSWORD when set)
npm run migration:revert:prod   # reverts the LAST migration
```

`GET /health/ready` answers 503 while a migration is pending, so a load balancer never routes to an instance whose schema is behind.

**Before applying a migration that adds a UNIQUE constraint over existing data** (for example
`1796200000000-AddAttributeKeyUniqueConstraint`, which adds one on `attributes.key`), check first that no
duplicates already exist — the migration fails outright (`ER_DUP_ENTRY`) if they do, and it does not resolve them
for you:

```sql
SELECT `key`, COUNT(*) AS occurrences
FROM attributes
GROUP BY `key`
HAVING COUNT(*) > 1;
```

Any key returned by this query must be resolved manually (rename, merge, or delete the extra row, as appropriate)
before running `migration:run:prod`.

## 3. Pre-flight check

`npm run preflight` (compiled: `npm run preflight:prod`) answers "will this start, and is it safe to run?" before you start or upgrade. It is read-only:
it reads the environment file the API would read, connects to the database and Redis, and prints a verdict per check — environment class, Node.js
support, the start-up validation rules, CORS origins and cookie flags, reverse-proxy setting, Swagger, build output, mail server, database connection,
pending migrations, the database account's privileges, **the `audit_logs` append-only triggers (§7)**, Redis. Secrets are never printed. `-- --json`
prints machine-readable output for a deployment pipeline, `-- --strict` fails on warnings, `-- --skip-db` checks the configuration only. Exit code
0 = ready, 1 = at least one failure.

## 4. Health, readiness and shutdown

Two **public**, unauthenticated, un-versioned endpoints (outside the `/api/v1` prefix) for orchestrators, load balancers and uptime monitors. They answer
with a bare status and never reveal versions, hosts or error text; they are exempt from the request throttle.

| Endpoint | Meaning | Answers |
|---|---|---|
| `GET /health/live` | The process is running. Never checks a dependency, so a database outage does not make a supervisor restart a healthy process. | `200 {"status":"ok"}` |
| `GET /health/ready` | The instance should receive traffic: the database answers (1.5 s), no migration is pending, and the process is not shutting down. Redis is optional — if it is down the answer is `degraded`, still HTTP 200. | `200 {"status":"ok"\|"degraded","checks":{…}}` · `503 {"status":"unavailable","reason":"database-down"\|"migrations-pending"\|"shutting-down"}` |

Answers are cached for 2 seconds (the pending-migration question for 60), so any number of monitors costs the database about one query per two seconds.
The signed-in detail view is *System Health* in the console (SUPER_ADMIN).

```nginx
# nginx upstream health check (open-source nginx: passive checks only; use an active check in HAProxy / the cloud load balancer)
location = /healthz { proxy_pass http://127.0.0.1:4000/health/ready; access_log off; }
```
```
# HAProxy:   option httpchk GET /health/ready      http-check expect status 200
# Docker:    HEALTHCHECK CMD node -e "fetch('http://127.0.0.1:4000/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# Kubernetes: livenessProbe httpGet /health/live · readinessProbe httpGet /health/ready
```

**Graceful shutdown.** On `SIGTERM` / `SIGINT` (a service manager's stop, `docker stop`, `pm2 stop`) the API shuts down in order: readiness flips to
`503 shutting-down` first, so a load balancer stops routing to it; it then waits `SHUTDOWN_DRAIN_MS` (default 0 — set a few seconds when a load balancer
polls less often than that); then Nest closes the HTTP server, the scheduled jobs, the database pool and the Redis connection. If the close hangs, the
process is forced to exit after `SHUTDOWN_TIMEOUT_MS` (default 15000). Give the service manager a stop timeout longer than both (systemd
`TimeoutStopSec=30`). On Windows a plain service stop cannot deliver SIGTERM to Node.js; stop through the service wrapper's own graceful mechanism
(for example NSSM's "Console" shutdown with Ctrl+C) or accept an abrupt stop.

**Database/Redis-down alerting (Phase 6).** `HealthService` now logs at `error` level the moment either dependency's probe transitions from up to down
(`[health] database is DOWN — …` / `[health] redis is DOWN — …`, with the real underlying error message) and again when it recovers
(`… has RECOVERED`) — once per transition, never once per poll, so a sustained outage doesn't flood the log. Point a log-based alert (e.g. a
CloudWatch/Datadog/Grafana Loki alert rule matching `"is DOWN"` in this service's log stream) at this if `/health/ready`'s own 503 polling isn't already
wired to paging — the two are complementary: the health endpoint is what a load balancer acts on, this log line is what should wake a human up.

## 5. Reverse proxy and `TRUST_PROXY`

Put the API behind a reverse proxy (nginx, IIS ARR, HAProxy, a cloud load balancer) to terminate TLS. **Then `TRUST_PROXY` must be set**, and only then:

* **Unset behind a proxy** — every user arrives from the proxy's address. The sign-in lock-out and the request throttle (both keyed by client IP) treat the
  whole organisation as one client, so a few mistyped passwords lock everybody out, and the sign-in history records the proxy instead of the person. The
  API logs a warning when it sees `X-Forwarded-For` while `TRUST_PROXY` is unset.
* **`true` (trust everybody)** is refused at start-up: any client could then send its own `X-Forwarded-For` and choose the address it is rate-limited
  and locked out under.

Valid values: a hop count (`1` = one proxy in front of the API), `loopback`, or a comma-separated list of IP addresses / CIDR ranges
(`10.0.0.0/8, 192.168.1.5`). The proxy must **set** (not append blindly to) the header:

```nginx
location /api/ {
    proxy_pass         http://127.0.0.1:4000;
    proxy_set_header   Host              $host;
    proxy_set_header   X-Forwarded-For   $remote_addr;      # overwrite what the client sent
    proxy_set_header   X-Forwarded-Proto $scheme;
    proxy_read_timeout 60s;
    client_max_body_size 20m;                                # document uploads
}
```

With TLS terminated at the proxy, also set `COOKIE_SECURE=true` and list the web application's **https** origin in `CORS_ORIGINS`. When the web application
and the API are on different sites, use `COOKIE_SAMESITE=none` (always `Secure`) or put both behind one origin (docs/SECURITY_HARDENING.md, §8 item 7).

## 6. Sign-in lock-out

Failed sign-ins are counted per account **and client** (default 10 per 15 minutes), per client IP (20), and per account across all clients (50 — *protected
mode*: only a client that signed in to the account within 30 days still gets through). The model, the audit events and the settings are in
docs/SECURITY_HARDENING.md (§3) and `.env.example` (`LOGIN_*`). The practical consequences:

* A stranger who keeps failing against an administrator's address locks **their own** client out of that account — never the administrator, who signs in
  from where they always do.
* **Lifting a lock.** A signed-in administrator opens the user's *Manage sign-in access* and chooses **Unlock sign-in** (`POST /auth/users/:id/unlock-signin`).
  When nobody can sign in, run on the server:

  ```
  npm run maintenance:unlock-signin -- --email admin@customer.example            # shows what is counted (dry run)
  npm run maintenance:unlock-signin -- --email admin@customer.example --apply    # clears it
  npm run maintenance:unlock-signin -- --ip 203.0.113.9 --apply                  # a locked client address
  # compiled: npm run maintenance:unlock-signin:prod -- …
  ```

  It deletes only the failed-attempt counters in Redis (never a password or an account) and writes an audit entry. Without Redis the counters live in the
  memory of the API process: they are cleared by restarting it, and expire by themselves after the window.
* Locks, protected mode and unlocks appear in the audit trail (module `security`); `LOGIN_FAILED` rows are capped (12 a minute per account, 200 overall), so
  an attack is visible without being able to flood the table.

## 7. Audit trail

Every audited change (`audit_logs`) is written through one of two services — `AuditService.record()` (business-module changes: who changed what, before
and after) or `SecurityEventService.record()` (module `security`: sign-ins, lock-outs, access refusals — `src/audit/audit.constants.ts` lists every
`SECURITY_EVENT`). Both only ever **insert**; neither has an update or delete method, and `AuditLogController` (`GET /audit-logs`, `GET /audit-logs/:id`,
SUPER_ADMIN only) has no write route. Read it in the console's *Audit and compliance* screen, or `GET /audit-logs` directly.

**Append-only, enforced at the database.** Two triggers on `audit_logs` (migration `1795700000000-AddAuditLogsAppendOnlyTrigger`) reject any `UPDATE` or
`DELETE` against the table outright (`SIGNAL SQLSTATE '45000'`), whichever account or code path attempts it. This is the actual security boundary — not
the runtime account's grants, which cannot exclude one table from its UPDATE/DELETE privilege (`scripts/db/provision-db-users.sql` explains why). Only
the migration account holds the `TRIGGER` privilege needed to create or drop them; the API's runtime account does not, so even a fully compromised
runtime credential cannot silently disable them to cover its tracks. `npm run preflight` checks both triggers exist on every start-up review (§3) and
**FAILs** if either is missing — apply the migration with the migration account (§2) if it does.

**Access-denied events.** A signed-in staff request refused with 403 by the authorization guards (RolesGuard, PermissionGuard, the SUPER_ADMIN account
protections, …) is written as `ACCESS_DENIED` (module `security`) by `AccessDeniedAuditService` (`src/common/security/access-denied-audit.ts`), mounted
as Express middleware in `main.ts` so it sees every route the same way. It records only the method, the matched route PATTERN (never a raw id, email or
query string) and the client address — never a request body or header. Capped at 20 a minute per user and 200 overall (the same shape as the sign-in
lock-out's caps above), and at most once a minute per user **and route**, so a script hitting every route it can reach stays visible without flooding
the table. `PASSWORD_CHANGE_REQUIRED` and `MFA_ENROLLMENT_REQUIRED` (§8 — `MfaEnforcementGuard`) are session-state refusals, not authorization denials,
and are never recorded here. Scoped to staff sessions only: a customer-portal 403 is not recorded, because `audit_logs.performed_by` joins the `users`
table and a Customer id is a separate id space (an account-invitations migration note explains this split) — recording one would misattribute the row
or leave the actor blank.

## 8. MFA / 2FA (X1)

TOTP (`common/utils/totp.util.ts`, RFC 6238) plus single-use recovery codes, for staff accounts. Full design in `docs/SECURITY_HARDENING.md` ("MFA / 2FA
(X1)"); this section is what an operator sets up.

**Turning it on.**
1. Generate an encryption key, unique per environment: `openssl rand -base64 32`. Set `ENCRYPTION_KEY` in the environment file. This alone makes MFA
   available — every staff account may enroll voluntarily (Settings > Security > MFA in the console) — without requiring it of anyone.
2. Once administrators have had a chance to enroll, set `MFA_ENFORCE_FOR_SUPER_ADMIN=true` and restart. From then on, a SUPER_ADMIN without MFA enrolled
   is refused every route except the enrollment screen (403 `MFA_ENROLLMENT_REQUIRED`) until they enroll.
3. `npm run preflight` reports both as one row ("MFA (SUPER_ADMIN)") — **FAILs** if enforcement is on but `ENCRYPTION_KEY` is missing or malformed
   (every SUPER_ADMIN would be locked out with no way to enroll), the same thing start-up validation already refuses outright.

**A lost authenticator device.** The account holder uses a recovery code (shown once, at enrollment) to sign in, then `POST /auth/mfa/disable`
(needs a current TOTP code) followed by a fresh enrollment — or, with nothing left to prove control with, an administrator resets it:
`POST /auth/users/:id/mfa/reset` (same `RESET_USER_PASSWORD` permission, and the same initial-administrator protection, as an admin password reset —
`docs/ON_PREMISE_SUPER_ADMIN.md` §4.1). There is no server-side maintenance-tool equivalent of this today — it is always an administrator action
through the API.

**Rotating `ENCRYPTION_KEY`.** There is no rotation tool today: changing it makes every currently-stored MFA secret undecryptable, which would lock
every enrolled account out on their next sign-in. Do not change `ENCRYPTION_KEY` on a running installation with any account already enrolled — if a
key is believed compromised, an operator must reset MFA for every enrolled account (`POST /auth/users/:id/mfa/reset` for each) before rotating it.

## 9. Password recovery (X2)

Self-service "forgot password" (`PasswordRecoveryService`) — full design in `docs/SECURITY_HARDENING.md` ("Password recovery (X2)"). Needs the SAME
`STAFF_PORTAL_URL` / `CUSTOMER_PORTAL_URL` and SMTP configuration as account invitations (§ above, and `.env.example`): with neither set, nothing new
is required — the requester simply never receives an e-mail (the response is identical either way, so this fails silently from their side; check the
server log, `"Password-recovery e-mail not sent: …"`, to tell the two apart). No separate preflight row exists for this — it is covered by the
existing "Mail server (environment)" check.

**A customer or staff user who never receives the e-mail**, once SMTP itself is confirmed working: the account may be ineligible by design — no
password set yet (staff: use "Manage sign-in access" instead; customer: they have not activated yet, see the invitation flow), sign-in disabled by
an administrator (staff), or overdue (customer, billing-suspension). All three refuse recovery deliberately (`docs/SECURITY_HARDENING.md`'s own list)
so the flow can never be a way around an administrator's or the billing system's own decision.

## 10. Session / data retention (Phase 4)

`SessionRetentionScheduler` (`src/auth/session-retention.scheduler.ts`, registered in `AuthModule`) sweeps four tables that otherwise grow forever,
once a day at 03:00 server time (`@Cron(CronExpression.EVERY_DAY_AT_3AM)`) — off-peak and not time-critical, unlike the 10-minute invitation-expiry
sweep. Same re-entrancy guard as every other scheduler in this project (a sweep still running when the next tick fires is skipped, not queued), and
each table is swept independently: one table's delete throwing is logged and does not stop the other three.

| Table | Rule | Configurable? |
|---|---|---|
| `mfa_login_challenges` | deleted once `expires_at` has passed | no — single-use, already consumed or expired, no retention value at all |
| `password_recovery_tokens` | deleted once `expires_at` has passed | no — same reasoning |
| `refresh_tokens` | deleted once `expires_at` is more than `REFRESH_TOKEN_RETENTION_DAYS` (default **30**) in the past | `REFRESH_TOKEN_RETENTION_DAYS` |
| `user_login_history` | deleted once the login itself is more than `LOGIN_HISTORY_RETENTION_DAYS` (default **180**) old | `LOGIN_HISTORY_RETENTION_DAYS` |

`refresh_tokens` gets a grace period PAST its own expiry rather than an immediate hard-delete: these rows aren't audit/compliance records, but
erasing one the instant it lapses removes debugging value ("was this session ever valid?") for no real benefit. `user_login_history` is kept far
longer on purpose — it has genuine security/historical value (the administrator "Login history" screen and the self-service equivalent both read
it), so its window is independent of and much longer than a session's own lifetime.

Both env vars are read directly from `process.env` (same convention as `SHUTDOWN_DRAIN_MS`/`SHUTDOWN_TIMEOUT_MS` in `health.service.ts`): unset,
blank or not a valid non-negative integer falls back to the default rather than refusing to start. Nothing here needs a preflight check or a
migration — both tables and their `expires_at`/`login_at` columns already exist (`1795800000000-AddMfaToUsers`, `1795900000000-AddPasswordRecoveryTokens`,
and the original `refresh_tokens`/`user_login_history` migrations), and this adds application code only.

## 11. Editable security policy (Phase 5)

A SUPER_ADMIN may override, from Settings, the password minimum length/character-class count, the sign-in
lock-out thresholds (per-account and per-IP), the sign-in request-rate limit, and the refresh-token lifetime —
within a safe floor/ceiling enforced by `SecurityPolicyService` regardless of what is requested (see
`src/modules/security-policy/security-policy.constants.ts` for the exact bounds and reasoning; e.g. password
minimum length can never be set below 8 or above bcrypt's own 72-byte hard limit). Every value defaults to
`null` (no override): an installation that never opens the new screen is enforced exactly as before this
feature, and if `security_policy_settings` doesn't exist yet (migration not run), every enforcement point falls
back to the same env/code defaults it always used, logged as a warning, never a crash. Gated `@Roles(SUPER_ADMIN)`,
not a delegable permission code. Every change is audit-logged (`moduleName: security_policy`, action
`SECURITY_POLICY_UPDATED`). Changes take effect immediately, with no restart — including the rate limit, which
turned out to already be read as a live closure by `@nestjs/throttler`, not static decorator metadata.

Migration: `1797000000000-AddSecurityPolicySettings` — not yet applied to any database; run `npm run
migration:run` before the new Settings screen does anything.

## 12. SMTP / mail server configuration (Phase 5)

SMTP was previously 100% `.env`-driven with no admin-facing visibility or way to verify delivery. `SmtpConfigService`
(`src/mail/smtp-config.service.ts`) now layers an optional, per-field database override on top of the existing
env vars — `smtp_config` starts empty, so an installation that never opens the new Platform Settings → SMTP
screen behaves byte-for-byte as before. `GET/PATCH /settings/smtp` (SUPER_ADMIN-only) let an administrator view
a masked config (the password is never returned, only a `passwordSet` boolean) and update any subset of fields;
`POST /settings/smtp/test` sends a real test email through whatever configuration is currently effective and
reports success/failure plainly. The password is AES-256-GCM-encrypted at rest using the same `ENCRYPTION_KEY`
MFA already requires — storing a password override needs that key to be set; host/port/user/from overrides work
without it. Every config change is audited without ever logging the password value.

**Known gap:** `MailService.isConfigured()` (used today only by the Invitations screen's "is email configured"
flag) still reads env vars only — an installation that configures SMTP *purely* through the new DB override will
see that one screen under-report. Low-priority follow-up: make that one call site async and route it through
`SmtpConfigService.getEffectiveConfig()` instead.

Migration: `1797100000000-AddSmtpConfigOverride` — not yet applied to any database.

## 13. Company branding, logo and favicon (Phase 5)

A separate, independent system from the pre-existing e-mail branding (`email-branding.ts`, which only affects
outgoing mail templates): `AppBrandingService` (`src/modules/app-branding/`) lets a SUPER_ADMIN configure the
*application's own* display name, logo and favicon. `GET /app-branding/public` is deliberately unauthenticated
(no secrets in this payload) so the pre-login app shell and sign-in page can read it; `GET/PATCH /app-branding`
is SUPER_ADMIN-only and audited. An installation with no row yet (migration not run, or simply never configured)
gets the original hardcoded defaults — the service is written to never throw on a missing row.

Migration: `1797200000000-AddAppBrandingSettings` — not yet applied to any database. Until it is, the application
title/favicon use their original hardcoded values; nothing breaks either way.

## 14. Email template version history (Phase 5)

Every save that actually changes a template's name, subject, body or active state
(`EmailTemplateService.update`/`resetToDefault`/`restoreVersion`) snapshots the row's CURRENT content into
`email_template_versions` BEFORE applying the change, inside the same transaction — a failed save can never
commit an overwrite without its snapshot, or vice versa. This is a real content history, separate from (and in
addition to) the ordinary `audit_logs` row the module already wrote, which only ever named which fields
changed, never their old/new text. Restoring a past version
(`POST /email-templates/:id/versions/:versionId/restore`) is never destructive: it snapshots what was current
immediately before applying the chosen version, so a rollback is just another forward-moving version.
`GET /email-templates/:id/versions` lists history newest-first, gated by the same SUPER_ADMIN-only RBAC as every
other template route.

Migration: `1797300000000-AddEmailTemplateVersionHistory` — not yet applied to any database; run `npm run
migration:run` before this is live.

## 15. Background jobs and e-mail visibility (Phase 5)

`TaskRunLogService` (`src/task-run-log/task-run-log.service.ts`, registered globally via `TaskRunLogModule`)
records one `task_run_logs` row per run of every `@Cron` scheduler (billing-cycle, tariff, SFTP nightly run,
workflow SLA sweep, account-invitation expiry, session retention) and per outbound e-mail attempt
(`MailService.send`), replacing "read the application log" as the only way to see whether a job or e-mail ran
and what happened. `GET /task-run-logs` (SUPER_ADMIN-only, same gate as `/audit-logs`) lists them with filters
(kind, task name, status, date range) and pagination; CCB_WEB's Background Jobs screen (Platform → Operations)
is the UI for it. An email run's recipient is stored as its domain only, never the full address — this table is
reachable through a read API, not just a log file. Nothing here changes any job's timing, business logic or
retry behavior — purely additive observability. No new environment variable.

Migration: `1797400000000-AddTaskRunLog` — not yet applied to any database.

## 16. Metrics (`/metrics`, Phase 6)

`GET /metrics` — Prometheus exposition format (`prom-client`), for whatever Prometheus-compatible agent an
operator points at this installation (Prometheus itself, a Grafana Agent, Datadog's OpenMetrics check, …).
**Public, un-versioned and outside the `/api/v1` prefix** (`src/main.ts`, same treatment as `/health/live` and
`/health/ready` — see §4: a monitoring agent has no account to authenticate with, and nothing rendered here is
sensitive), and **exempt from the request throttle** for the same reason a probe is — getting 429 during an
incident would blind the very dashboard an operator needs during one.

**What it exposes:**

| Metric | Type | Labels | What it is |
|---|---|---|---|
| `process_*`, `nodejs_*` (prom-client's own default collector) | various | — | Event-loop lag, heap/RSS memory, CPU time, GC pause duration/count, open handles, process start time — the standard Node.js process metrics almost every Grafana "Node.js" dashboard already expects, unprefixed so those dashboards work unmodified. |
| `ccb_http_requests_total` | counter | `method`, `route`, `status_code` | One increment per finished HTTP response. `route` is the matched route **pattern** (e.g. `/api/v1/users/:id`), never the raw URL — the same reasoning `AccessDeniedAuditService` already uses for its own `route` field (§7): a raw id/email in a label would grow Prometheus's label cardinality without bound for as long as the instance runs. |
| `ccb_http_request_duration_seconds` | histogram | `method`, `route`, `status_code` | Request latency, same labels — lets an operator build a p95/p99 latency panel or alert per route. |
| `ccb_database_up` | gauge | — | `1`/`0`. The **exact same** up/down signal `GET /health/ready` and its down/recovery log lines already compute (§4) — read from `HealthService.ready()`'s own public result, never re-probed. A Prometheus alert rule (`ccb_database_up == 0`) can now fire on the identical condition the log-based alert and the load balancer already act on. |
| `ccb_redis_up` | gauge | — | Same idea for Redis (optional dependency — 0 here means "degraded", not "unavailable"; see §4). |
| `ccb_task_run_recent_total` | gauge | `task_name`, `status` (`succeeded`/`failed`) | Today's (server time zone) `task_run_logs` run count per task — the same table and the same read API (`TaskRunLogQueryService.list()`) the Background Jobs screen already uses (§15). Best-effort: if the table does not exist yet (migration `1797400000000-AddTaskRunLog` not applied) or a query fails, this gauge simply keeps its last known value (or is absent) rather than failing the whole scrape — confirmed by this feature's own test suite. Recomputed at most once a minute (`TASK_RUN_GAUGE_CACHE_MS`), so a scraper polling every 15 seconds costs at most one small `COUNT(*)` per distinct task name per minute, not per scrape. |

**Wiring, for the curious:** `HttpMetricsMiddleware` (`src/metrics/http-metrics.middleware.ts`) is plain Express
middleware, mounted as the very first `app.use()` in `main.ts` (before security headers, the request-context
middleware, or anything else) so its recorded duration covers as much of the request's real processing time as
this application controls — the same "start on entry, read the final state on `res.on('finish')`" shape
`AccessDeniedAuditService`'s own middleware already uses, but a separate, independent piece: it does not touch
`RequestContextService` or any audit/task-run-log file (parallel Phase 6 work owns those). `MetricsService`
(`src/metrics/metrics.service.ts`) owns its own `prom-client` `Registry` instance (not the library's shared
global default registry), so nothing here can collide with another registration elsewhere in the process.

**A Prometheus scrape config:**

```yaml
scrape_configs:
  - job_name: ccb-api
    metrics_path: /metrics
    static_configs:
      - targets: ['127.0.0.1:4000']
```

**Example alert rules** (adjust the port/job name to match your scrape config):

```yaml
groups:
  - name: ccb-api
    rules:
      - alert: CcbDatabaseDown
        expr: ccb_database_up == 0
        for: 1m
        labels: { severity: critical }
      - alert: CcbTaskRunFailuresToday
        expr: ccb_task_run_recent_total{status="failed"} > 0
        labels: { severity: warning }
```

**Deliberately not built, noted as a follow-up:** a per-task-name breakdown of **every** historical run (as
opposed to today's count) would need new aggregation machinery in `TaskRunLogQueryService` (a `GROUP BY
taskName, status` query the service does not have today) — out of scope for a quick, natural addition; today's
count via the existing `list()` method's own `pagination.total` was enough to satisfy the "recent success/failure
counts per task" ask without adding that.

## 17. Backup and restore

**What needs backing up: the MySQL database, in full — nothing else.** This installation keeps no separate
blob/file store: `POST /ocr/extract` accepts an upload only into memory (`multer`'s default `MemoryStorage` —
`src/modules/ocr/ocr.controller.ts` never writes it to disk; the buffer goes straight to the external OCR
service and is discarded) and the SFTP module (`src/modules/sftp/`) only ever **reads** meter-reading files from
an external SFTP server the customer already operates — it ingests their contents into the database
(`sftp_ingestion_log`, `meter_readings`, …) and does not keep a local copy of the source files. Every piece of
state this application owns — business data, platform settings, every Phase 4/5 table, the audit trail, TypeORM's
own `migrations` tracking table, and (because `mysqldump` includes triggers by default) the `audit_logs`
append-only triggers themselves (§7) — lives in the one schema named by `DB_DATABASE`.

**Backup.** Use `mysqldump` with `--single-transaction` (a consistent snapshot of every InnoDB table with no
table-level locking, so a backup never blocks the running application), `--triggers` (default on, named here for
clarity — see below for why the *account* matters more than the flag) and `--routines` (off by default; this
project defines no stored procedures/functions today, so it is a no-op, included defensively in case that ever
changes):

```bash
mysqldump \
  --single-transaction \
  --routines --triggers \
  --quick \
  --default-character-set=utf8mb4 \
  --host="$DB_HOST" --port="$DB_PORT" \
  --user=ccb_migrator --password \
  "$DB_DATABASE" > "ccb_backup_$(date +%Y%m%d_%H%M%S).sql"
```

**Run this as the `ccb_migrator` account (or an equivalent DBA account) — not `ccb_app`.** `scripts/db/
provision-db-users.sql` (§7) deliberately withholds the `TRIGGER` privilege from `ccb_app`, the account the
running API connects with: that account could not even read the two `audit_logs` append-only trigger
definitions, let alone dump them. A backup taken with `ccb_app`'s credentials would either fail outright or
silently omit those triggers — restoring it would bring back a database with **no** enforcement against
`UPDATE`/`DELETE` on `audit_logs`, the exact security boundary H3 built. `ccb_migrator` already has `TRIGGER`
(it needs it to apply migration `1795700000000-AddAuditLogsAppendOnlyTrigger`) and is already provisioned to
connect from the ops/deploy host — no new grant is needed to also use it for backups.

**Restore** (onto an empty, same-name schema — this dump is table/trigger DDL plus data, not `CREATE DATABASE`):

```bash
mysql --host="$DB_HOST" --port="$DB_PORT" --user=ccb_migrator --password \
  -e "DROP DATABASE IF EXISTS \`$DB_DATABASE\`; CREATE DATABASE \`$DB_DATABASE\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"

mysql --host="$DB_HOST" --port="$DB_PORT" --user=ccb_migrator --password \
  "$DB_DATABASE" < ccb_backup_20261114_030000.sql
```

**After restoring, always run `npm run preflight`** before pointing the application at it: confirm "Audit log
immutability: PASS" (the triggers came back — see above), and the database/Redis/migration rows read as
expected. Then start the application (or, if it is already running against this schema, restart it) and check
`GET /health/ready` and `GET /metrics` (`ccb_database_up 1`) the same as after any upgrade (§18 below).

**Interaction with migrations (`DB_MIGRATIONS_RUN`) — a restore safely catches back up.** A restored backup is,
by definition, an older schema state: it carries whatever rows TypeORM's own `migrations` table had at backup
time, naming every migration that was applied as of then. This is **exactly** the same situation as a normal
upgrade (§2, §18): on next start, with `DB_MIGRATIONS_RUN` at its default (`true`), the API compares that table
against the migration files it ships with and runs whichever ones are missing, in order — the identical
mechanism that already brings a fresh install from zero to current. Nothing about "this came from a restore"
rather than "this is simply behind" needs special handling, **provided**:
- the restored backup is a genuine past state this application's own migration history actually passed through
  (true for any backup taken by the command above against a correctly-migrated installation — this project does
  not support hand-edited schema changes outside a migration);
- a migration that assumes something true about *existing data* and not just schema shape — today, only
  `1796200000000-AddAttributeKeyUniqueConstraint` (§2's own duplicate-key pre-check) — is re-checked against
  whatever state the **restored** data is actually in, not assumed clean just because it once ran successfully
  against a later (already-deduplicated) state. In practice this only matters if you restore a backup taken
  *before* such duplicates were cleaned up and *after* the migration itself had already been applied once
  elsewhere — an edge case worth knowing about, not a reason to distrust the mechanism generally.
- If `DB_MIGRATIONS_RUN=false` (the least-privilege setup, §2), run `npm run migration:run:prod` with the
  migration account yourself before starting the API against a restored backup — exactly as you already must
  after any upgrade. `GET /health/ready` answers 503 `migrations-pending` until you do, so this is never silently
  missed (§4).

**Recommended frequency and retention.** This is a judgment call with no single universally-correct answer; the
reasoning for the default this document recommends:
- **Daily, full backups**, off-peak (the existing session/data-retention sweep already runs at 03:00 server
  time — §10 — schedule the backup to run *before* it, e.g. 02:00, so a restore reflects the fuller table rather
  than one already past that day's cleanup; this is a cosmetic preference, not a correctness requirement, since
  the retention sweep only ever deletes rows that were already safe to delete).
- **Why daily, not more or less often:** this is a billing/metering system, not a high-frequency transactional
  one — meter readings arrive on a schedule (the SFTP nightly ingestion), billing cycles run periodically, and
  day-to-day administrative changes (tariffs, users, roles, settings) are comparatively low-volume. A 24-hour
  recovery-point objective (worst case: redo one day's billing-cycle/ingestion/administrative activity) is a
  reasonable default for that profile; an installation with materially higher change volume, or a stricter
  internal recovery-point requirement, should shorten the interval (every 6–12 hours) — the command above is the
  same either way, only the scheduling changes.
- **Retention: keep 30 daily backups, plus a monthly copy (the first successful daily backup of each
  calendar month) kept for 12 months.** 30 days matches this project's own existing precedent for "how long is
  worth keeping day-to-day operational history" (`LOGIN_HISTORY_RETENTION_DAYS` defaults to 180 days, i.e.
  roughly six months, precisely *because* login history has real investigative value over a longer span than a
  session token does — §10); a billing system's monthly bill-run history has a similar "someone will ask about
  last quarter" shape, which the monthly-copy tier is for. Treat 12 months as this document's own floor, not a
  ceiling — a customer's actual regulatory/contractual record-retention obligations (which this document cannot
  know) may require longer, and should take precedence over this default.
- **Store backups somewhere other than the database server's own disk** (a different volume, host or, for an
  air-gapped on-premise site, removable media rotated off-site) — a backup that a single disk failure also
  destroys is not a real backup. Restrict filesystem permissions on the dump file (it is a plain-text SQL file:
  application-level encryption — MFA secrets, the SMTP password override — stays encrypted *within* it, §8/§12,
  but customer names, addresses and meter readings do not) to the same standard you already hold the database
  server itself to; encrypt the file at rest (e.g. pipe `mysqldump`'s output through `gpg --encrypt`, or rely on
  the backup volume's own disk encryption) if it will ever leave that server.
- **This project does not use MySQL binary-log-based point-in-time recovery today** — only full logical
  (`mysqldump`) snapshots are covered here. Binlog-based PITR (finer-grained recovery than "as of last night's
  backup") is a legitimate next step for an installation with a tighter recovery-point requirement than daily,
  but is a server-configuration/retention decision for that customer's own DBA to make (`log_bin`, binlog
  retention, `mysqlbinlog` replay) — out of scope here as an invented, unconfigured integration this project has
  no existing hooks for.

## 18. Deployment and upgrade runbook

The order of operations for rolling out a **new release** of this application to an **existing** on-premise
installation — grounded in the tooling this project already has (§2's build/migration commands, §3's preflight,
§4's health endpoints and graceful shutdown, §16's metrics, §17's backup), not generic deployment advice.

1. **Back up first.** Take a `mysqldump` backup per §17, *before* touching anything else — if any step below goes
   wrong, this is the one guaranteed way back to a known-good state.
2. **Pull the new release's code** (the new git tag/commit, or an extracted release archive) into a new or the
   existing deploy directory, alongside (not overwriting, until step 5) the currently-running `dist/` if you
   keep more than one release side by side.
3. **Install dependencies and build:** `npm ci` then `npm run build` then `npm run build:check` (§2) — this is
   the same sequence §2 already documents for a first install; nothing about an upgrade changes it. Do this in a
   new directory (or a build server), not by rebuilding on top of the directory the current process is still
   serving traffic from.
4. **Check the new release's configuration before switching traffic to it:** `npm run preflight` (§3) against
   the new build, pointed at the *production* environment file and the *production* database — catches a
   missing/changed environment variable, a Node.js version problem, or anything else the new release needs that
   the current one did not, before any downtime. `-- --strict` is worth using here specifically (not necessarily
   for everyday use) since an upgrade is exactly the moment a new warning-level requirement is most likely to
   have appeared.
5. **Apply migrations** — follow §2's existing guidance exactly: either leave `DB_MIGRATIONS_RUN` at its default
   (the new process applies them itself on start) or, for the least-privilege setup, run
   `npm run migration:run:prod` with the migration account first. Nothing here is upgrade-specific; §2 already
   covers the attribute-key duplicate-check caveat and every other migration-specific note.
6. **Restart the service** through whatever supervises it (systemd, `pm2`, a container orchestrator) — not a
   raw `kill`. §4's graceful-shutdown order (readiness flips to 503, `SHUTDOWN_DRAIN_MS`, then an ordered close)
   is what makes this safe for in-flight requests; give the supervisor a stop timeout longer than
   `SHUTDOWN_DRAIN_MS + SHUTDOWN_TIMEOUT_MS` (§4's own recommendation: systemd `TimeoutStopSec=30`).
7. **Verify the new instance before considering the upgrade done:**
   - `GET /health/ready` answers `200 {"status":"ok"}` (or `"degraded"` only if Redis is intentionally not
     configured, §4) — **not** `503`. A `migrations-pending` reason here means step 5 did not actually complete
     against this database; a `database-down` reason means the new build cannot reach it at all (check §3's
     "database connection" preflight row again).
   - `GET /metrics` answers `200` with `ccb_database_up 1` (and `ccb_redis_up 1` if Redis is in use) — the same
     signal as the previous bullet, in the form a monitoring dashboard already watches continuously, so this is
     also the moment to confirm a Prometheus-based alert (§16) would have caught it if it had not recovered.
   - Spot-check the console's *System Health* screen and, if any new migration landed, that the feature it
     belongs to behaves as its own `docs/OPERATIONS.md` section describes (e.g. a new Phase 5 Settings screen
     actually loads instead of 404ing).
8. **Only then** retire the previous release's build directory (if you kept one for a fast rollback) and
   consider the upgrade complete.

**Rolling back.** If step 7 fails: stop the new process, restart the **previous** release's build the same way
(step 6), and confirm `/health/ready` is green again on the old code. If a migration in step 5 already ran and
is the actual problem, `npm run migration:revert:prod` reverts only the single most recent migration (§2) — revert
one at a time, oldest-last, until you are back at the schema the previous release expects; if that is not safe
for a particular migration (check its own doc comment — this project's migrations are written and reviewed for
this, e.g. the "refuses to drop a non-empty table" examples in `docs/AUDIT_REMEDIATION_TRACKER.md`), restoring
the §17 backup taken in step 1 is the guaranteed fallback.

## 19. Structured logging and request correlation (Phase 6)

Outside a local developer machine (`NODE_ENV` anything but `development`, including `test`), every log line is a
single JSON object: `{ timestamp, level, context, message, requestId? }`, plus `stack` when the line carries a
caught error. On a local developer machine, the same information renders as one human-readable coloured line
instead (Nest's own default style) — this project already draws that same dev/prod line elsewhere (DB query
logging, Swagger), and a wall of JSON in a developer's own terminal would be worse than what was there before.

Every request is assigned a fresh `requestId` (a UUID, always minted server-side — an inbound `X-Request-Id`
header is never trusted or echoed back as the server's own id) and returned to the caller on the `X-Request-Id`
response header. To correlate one request end-to-end:

1. Take the `X-Request-Id` from the response (or from a structured log line you're already looking at).
2. `grep '"requestId":"<id>"'` across the structured logs — every line that request produced.
3. `SELECT * FROM audit_logs WHERE request_id = '<id>'` / `SELECT * FROM task_run_logs WHERE request_id = '<id>'`
   — any audit or background-job/email rows that request caused, once migration
   `1797500000000-AddRequestIdToAuditAndTaskRunLogs` has been applied (`npm run migration:run`; rows written
   before that migration ran have `request_id = NULL`).

The request id is not currently exposed through the Audit Logs UI/CSV export or the Background Jobs screen
(only queryable directly against the database for now) — a natural small follow-up for whoever next touches
those read paths.

## 20. Meter reading ingestion (sources, webhook, MQTT worker)

Meter readings can arrive from several kinds of source — the nightly SFTP job (the *legacy* source, unchanged), pulled REST APIs and SFTP servers, signed webhook pushes and MQTT streams — all registered and monitored in the SUPER_ADMIN console (**Integration Management → Meter reading sources**) and followed by the business team in **Meter Reading Operations**. The full description is in [METER_READING_INGESTION.md](METER_READING_INGESTION.md); what an operator must know:

* **Migration** `1798900000000-CreateReadingSourceRegistry` is additive (five new tables, four nullable columns on `meter_readings`). Run it with the normal migration step of the deployment (`npm run migration:run:prod`); nothing is dropped or renamed.
* **Raw payload storage**: every received batch is kept as a file under `READING_RAW_STORAGE_DIR` (default `<working directory>/storage/reading-raw`). Put it on durable storage and **include it in the backup** next to the database (section 17); the database holds only the metadata and the reference. Nothing is ever deleted unless a source has an explicit retention policy.
* **Webhook**: `POST /api/v1/reading-ingest/<source code>` is public and authenticated by an HMAC signature; it needs the reverse proxy to pass the body unchanged up to 5 MB (`client_max_body_size 6m;` in nginx) and the `X-Signature` / `X-Event-Id` headers. Rate limit: `READING_INGEST_THROTTLE_LIMIT` (default 1200 per minute per IP).
* **MQTT worker** (only needed when an MQTT source is used): a separate process — `npm run build`, then `npm run start:worker:mqtt` (it reads the same environment file; it never synchronises the schema or runs migrations). Run it under a process manager so it restarts; stop it with SIGTERM. The web API never opens an MQTT connection.
* **Scheduler**: pull sources are started by a once-a-minute tick inside the API (`READING_SOURCES_SCHEDULER=false` switches it off on a node). Runs of one source never overlap, also across nodes (a per-source database lock).
* **Health of a source** is on its page and in the sources list: *paused — credentials refused* needs an administrator to fix the credentials, test the connection and resume; *paused — circuit breaker* needs the cause fixed and a resume; *stale* means nothing has been delivered within the expected cadence.
* **Network**: a source on a private (LAN) address works only after a SUPER_ADMIN approves that exact host in the source's network allow-list; link-local and cloud-metadata addresses can never be used.
