# Integrations (EPMS / PMS / ERP / CRM) — who is responsible for what

> **Status (2026-11-25).** Implemented in the API (`src/modules/integration`) and the web app **in code and documentation only**. By instruction nothing was compiled, linted, built, run, rendered or
> tested, **no migration was executed and no database was touched**. The specs written or re-aligned for this work (`integration-source.service.spec`, `sync-query.service.spec`, the two controller
> permission specs, `audit-scope.spec`, `administration-permissions.spec`, `business-admin-provisioning.service.spec`, and the web route / navigation specs) were **not run**. Read with
> [PLATFORM_RBAC.md](PLATFORM_RBAC.md), [ROLE_RESPONSIBILITIES.md](ROLE_RESPONSIBILITIES.md) and [READING_SOURCE_RESPONSIBILITIES.md](READING_SOURCE_RESPONSIBILITIES.md), whose model this document applies
> to the second registry.

CCB has **two registries of external systems**, each with **one** module, **one** controller family and **one** processing pipeline. Neither was duplicated or moved; each is split by **permission** into the
platform's part (the **connection**) and the business's part (**how the system is used**).

| Registry | Module | What it feeds | Split documented in |
|---|---|---|---|
| **Meter reading sources** | `modules/reading-source` (+ `reading-ingestion`, `meter-master-import`) | meter readings (SFTP, REST pull, MQTT, webhook) | [READING_SOURCE_RESPONSIBILITIES.md](READING_SOURCE_RESPONSIBILITIES.md) |
| **Integration sources** | `modules/integration` | Community / Property / Unit master data from an EPMS, PMS, ERP or CRM | **this document** |

## 1. What exists (read from the code before anything was changed)

* **Integration sources** (`integration_sources`): `sourceType` `internal_manual` (the seeded built-in), `client`, `epms`, `pms`, `erp`, `crm`, `other_external`, and `test_mock` (an in-memory test source); an optional
  `providerKey` preset from the "Add Integration" catalogue (`custom_epms`, `custom_pms`, `generic_rest_api`, `other_erp`, `other_crm`; `salesforce_crm`, `sap_erp`, `oracle_erp` are **registrable but have no live
  connector**). Every live source runs through **one** adapter, `GenericRestAdapter` (CCB's own documented contract: `GET {baseUrl}?entityType=…` → `{ records, nextCursor, hasMore }`; auth none / API key / bearer / basic).
* **The connection is one encrypted blob per source**: `auth_config_encrypted` (AES-256-GCM, `select: false`) holds the **base URL and the credentials together**, and `webhook_secret_encrypted` the HMAC secret of the
  inbound webhook. Neither is ever returned by a read: the API says only whether one is stored. There is no readable non-secret connection configuration, so **the whole `authConfig` is a connection setting**.
* **The business settings** are plain columns: `name`, `code`, `source_type`, `provider_key`, `enabled`, `supported_entities`, `field_mapping`, `ownership_rules` (allow-listed — no billing, status, rent, owner or
  tenant field can ever be claimed), `sync_direction`, `sync_frequency` (manual / every 15 min / hourly / daily / cron / webhook).
* **Processing** (unchanged): `SyncOrchestratorService` (runs a source's fetch → map → create-or-update through the Community / Property / Unit services, one run per source via a lock row, 3 retries per page),
  `SyncSchedulerService` (cron tick over due sources, as the system), `SyncWebhookController` (public, HMAC-verified, duplicate-event table), history in `sync_executions` / `sync_record_results`, conflicts resolved
  by hand (`resolve-conflict`).
* **EPMS** has **no adapter of its own**: an EPMS integration is `sourceType epms` (or the `custom_epms` preset) on the generic REST adapter, so its connection model is exactly the base URL + auth method above.
  An EPMS that delivers **meter readings** is a *reading source* (sftp / rest_pull / mqtt / webhook adapter), covered by READING_SOURCE_RESPONSIBILITIES.md. Both patterns are preserved as they were.
* **Several registrations cannot share one connection**: the connection is a column of the source row, so each source holds its own. Sharing one needs a connection table (see §8).

Before this work **every** integration-source route — registering, field mapping, ownership rules, schedule, sync runs, history, conflict resolution — was `@Permission(PLATFORM_INTEGRATION_MANAGE)`: all of it was
the platform administrator's and the business administrator had no access.

> **Amendment (2026-11-27) — full access to the integration part includes the connection.** The business Integrations screens must not hide the *Connection* step (base URL + credentials, connection
> test, webhook secret) behind a "managed by the platform administrator" notice. So **`INTEGRATION_SOURCE_MANAGE` now also carries the connection access of the INTEGRATION sources**: a holder enters and replaces
> the connection of the sources it registers, runs a connection test, generates the webhook secret, sees whether credentials / a webhook secret are stored (never a value) and the connection health with the
> technical error text. **`PLATFORM_INTEGRATION_MANAGE` is unchanged** (still a platform code no business policy can hold, still the way a platform-only administrator completes a connection), and the **`test_mock`
> source stays the platform's own authority** (`IntegrationAccess.platform`). `INTEGRATION_SOURCE_VIEW` and `_SYNC` still reach no connection route. Where the table below says the business "never sees / cannot
> set" the connection, read it as "unless it holds `INTEGRATION_SOURCE_MANAGE`". **Meter reading sources are NOT changed** (`READING_SOURCE_CONNECTION_MANAGE` / `READING_SOURCE_TEST` stay platform-only). No
> migration, no seed change (the BUSINESS_ADMIN already holds `INTEGRATION_SOURCE_MANAGE`). Web: `useIntegrationAccess().canConnect` = either code, so the wizard / edit form / Connection tab open for it.

## 2. The line

| | PLATFORM (`PLATFORM_INTEGRATION_MANAGE`) — SYSTEM_ADMIN, SUPER_ADMIN, or a platform role that holds it | BUSINESS (`INTEGRATION_SOURCE_VIEW / _MANAGE / _SYNC`) — BUSINESS_ADMIN, the SUPER_ADMIN (cross-scope), and the roles the BUSINESS_ADMIN delegates to |
|---|---|---|
| **Connection**: base URL, credentials (API key, bearer, basic), headers, vendor fields — i.e. `authConfig` | **owns** — enters it once, completes it for a source the business registered | never sees a value or even whether credentials exist; cannot set or change one (403 naming `authConfig`) |
| Webhook secret (generate / regenerate, shown once) | **owns** | never sees it, cannot generate it |
| Connection test (`POST integration-sources/test-connection`, SSRF-guarded) | **owns** | refused (403) |
| Connection **health** — the state of the latest run and its **technical error text** (host, port, account) | **sees it** (Connection column and tab) | sees only "the last attempt failed — the technical detail is visible to the platform administrator" |
| Switch a source **off** (the security stop) | **may** (never the built-in Manual source) | may |
| Register a source; name, code, type, provider preset | **no access** (403) | **owns** |
| Supported entities, field mapping, ownership rules, sync direction, schedule | **no access** (a change → 403 naming the setting; the list shows none of them) | **owns** |
| **Value mappings** — what the source's words for a meter's type / size / communication type / unit of measure mean in CCB's lists (`integration-sources/:id/value-mappings`, `…/unmapped-values`; docs/EXTERNAL_VALUE_MAPPINGS.md) | **no access** (the platform permission opens none of these routes) | **owns** — read `INTEGRATION_SOURCE_VIEW`, change `INTEGRATION_SOURCE_MANAGE` (part of the field mapping) |
| Switch a source **on** | **cannot** (403) | **owns** — only once the connection is complete |
| Delete a source | **no access** | **owns** (never the built-in Manual source) |
| Sync now / full / incremental / selected entities, retry failed records, resolve a field-ownership conflict | **no access** | **owns** (`INTEGRATION_SOURCE_SYNC`) |
| Sync history and per-record results, last / next sync | **no access** — it sees no run count, record or reading | **owns** (`INTEGRATION_SOURCE_VIEW`) |
| Audit of the above | the **platform trail** (what a platform administrator did: connection, webhook secret, switching off) | the **Business Activity Audit** (registration, mapping, schedule, enabling, sync runs, conflicts) |

`PLATFORM_INTEGRATION_MANAGE` is in the platform bucket (resource `PLATFORM_OPERATIONS`, `administration-permissions.ts`): SYSTEM_ADMIN and SUPER_ADMIN hold it and no policy of any business role can. `INTEGRATION_SOURCE_VIEW /
_MANAGE / _SYNC` (resource `INTEGRATION_SOURCE`, new) are **business codes**: delegable, in the BUSINESS_ADMIN's catalogue-derived system policy, **never held by a SYSTEM_ADMIN** (its permitted set is the platform ∪ common allow-list) and —
since the three-level hierarchy (PLATFORM_RBAC.md §0) — **held by the SUPER_ADMIN**, the cross-scope owner (every code but the business approvals), so it can do both sides: the connection *and* registration, mapping, scheduling and syncing.
The three codes were added because no existing code fits (the reading-source codes are for meter readings); `PLATFORM_INTEGRATION_MANAGE` was reused unchanged for the connection.

## 3. Enforcement (service level, not just the route)

* **Routes** — there is **no class-level rule**; every route names its permission, so one added later without one is refused (deny by default):

  | Route | Permission (any of) |
  |---|---|
  | `GET integration-sources`, `GET integration-sources/:id` | `INTEGRATION_SOURCE_VIEW`, `PLATFORM_INTEGRATION_MANAGE` (the service decides what each is shown) |
  | `POST integration-sources` (register), `DELETE :id` | `INTEGRATION_SOURCE_MANAGE` |
  | `PATCH :id` | `INTEGRATION_SOURCE_MANAGE`, `PLATFORM_INTEGRATION_MANAGE` (the service lets each change only its own fields) |
  | `POST test-connection`, `POST :id/webhook-secret` | `INTEGRATION_SOURCE_MANAGE`, `PLATFORM_INTEGRATION_MANAGE` (amended 2026-11-27 — was `PLATFORM_INTEGRATION_MANAGE` alone; both routes are `SHARED` scope now, not `SYSTEM`) |
  | `POST :id/sync`, `POST sync-executions/:id/retry-failed`, `POST sync-records/:id/resolve-conflict` | `INTEGRATION_SOURCE_SYNC` alone |
  | `GET :id/sync-executions`, `GET sync-executions/:id`, `GET sync-executions/:id/records` | `INTEGRATION_SOURCE_VIEW` alone |
  | `POST :id/webhook/:entityType` (the sender's) | public — authenticated by its HMAC signature, unchanged |

* **Access** is worked out once per request from the **live** permission set (`IntegrationAccessService` → `{ connection, platform, business, businessRead }`; `platform` = `PLATFORM_INTEGRATION_MANAGE`, `business` = `INTEGRATION_SOURCE_MANAGE`, `connection` = either of those two; a role
  revoked a moment ago stops counting on the next request) and passed to `IntegrationSourceService` / `SyncQueryService`, which enforce the field rules.
* **Create** needs the business side. A connection (`authConfig`) from a caller without the connection permission → **403**; `enabled: true` while the connection is missing → **400** ("register it now, enable it
  afterwards"); a source registered without a connection starts **switched off**. The `test_mock` source type cannot be registered or selected without `PLATFORM_INTEGRATION_MANAGE` itself (it feeds invented records into the master data) — connection access through `INTEGRATION_SOURCE_MANAGE` does not unlock it.
* **Update**: a caller without the connection permission cannot send `authConfig` (403); a caller without the business permission cannot change any business field (403, **naming the settings**, never a value) — only
  **resending the stored value** or a blank over a blank is not a change, and `enabled: false` is allowed (the stop), `enabled: true` is not. Switching a source **on** needs a complete connection (a stored base URL,
  or one supplied in the same request) — otherwise 400.
* **Reads**: a caller without any business code (the platform administrator) receives the **registered list's columns only** — name, code, type, preset, state, kind — with the business settings `null`; a caller
  without the connection permission never receives `authConfigured` / `webhookSecretConfigured` (the response says only `connection: { configured, canManage }`). `connection.health` is filled for the platform
  administrator alone.
* **Technical error text**: a run's `errorSummary` (and the health's `lastError`) can name hosts, ports and accounts. The platform administrator reads it; the business reads one fixed sentence. Per-record errors are
  data-level (mapping, validation, hierarchy rules) and are shown as they are.
* **A credential leak closed on the way**: `POST :id/sync` and `retry-failed` used to return the **entity a run produces**, which carries the source it loaded — including `authConfigEncrypted` (the AES ciphertext
  of the connection). They now return the same sanitised execution the history returns (`SyncQueryService.toExecutionResponse`). The web client already expected that shape (`response.data.id` / `.sourceId`).
* **Audit**: `integration_sources` rows follow **who did it** (`AUDIT_AUDIENCE.ACTOR`, like reading sources): a platform administrator's connection change lands in the platform trail, the business's registration /
  mapping / schedule / sync / conflict in the business trail; rows written before the split were all a super administrator's and stay in the platform trail (a read-side filter — nothing is rewritten). A connection
  change is audited as `connectionUpdated: true` — **never** the address or a credential.
* **Never logged or returned**: the base URL, credentials and webhook secret (except the one-time reveal of a freshly generated webhook secret, to the platform administrator).

## 4. Meter reading sources (unchanged here)

The meter-reading registry already follows the same line (READING_SOURCE_RESPONSIBILITIES.md): the platform enters the SFTP host / port / path, REST URL, MQTT broker, credentials, certificates, network allow-list and
webhook secret and runs the connection tests (`READING_SOURCE_CONNECTION_MANAGE`, `READING_SOURCE_TEST`); the business registers the source and owns its mapping, schedule, DTU / meter identifiers, import
monitoring (runs, batches, expected deliveries, conflicts), raw payloads, retry / run now and the provider meter-master import. Nothing in that module was changed by this work.

## 5. Where it is in the sidebar

One application, one login, one shell. A page appears in a menu only for an account whose permissions open it (the sidebar asks the page's own route rule).

> **Navigation update (2026-11-26):** the pages now live under `/business/integrations/**` (Integration Sources at `/business/integrations/sources`, Meter Reading Sources at `/business/integrations/meter-reading-sources`); every older address (`/system-admin/integrations`, `/system-admin/reading-sources`, `/system-admin/meter-master`, `/platform/integrations`) redirects there.
>
> **Navigation update (2026-11-25):** every integration feature now lives under **Business Administration → Integrations**; System Administration's menu has **no integration group** any more (it keeps application
> infrastructure and global technical settings only). The "Platform —" rows below describe the *connection* half, which is now reached through the same Business pages by a session that holds the connection
> permission (the SUPER_ADMIN); the console no longer lists them, and a SYSTEM_ADMIN has no menu entry or page for them (the older `/platform/integrations/**` addresses still resolve but are drawn as Business
> Administration, and send a platform-only administrator back to its dashboard). **API permissions are unchanged**: `PLATFORM_INTEGRATION_MANAGE` is still a platform-operations code, so a platform role that holds it can
> still call the connection endpoints directly — only the front end no longer offers them. Removing those codes from the SYSTEM_ADMIN's allowed set would be an API change, not made here.

| Brief's label | Where it is | Notes |
|---|---|---|
| Brief's label | Where it is | Notes |
|---|---|---|
| **Business — Integrations (section)** | the business menu section **Integrations** (built by the menu from the two catalogue sub-modules below; `lib/navigation/integrations-nav.ts` in the web) | drawn only for a session that may open one of its entries |
| **Platform — Connection Settings** | a source's **Connection** tab on `/business/integrations/sources/[id]` (was a console page "Connection settings") | state, credentials flag, webhook secret, "Enter / Replace connection" — shown with `PLATFORM_INTEGRATION_MANAGE` |
| **Platform — Connection Health** | the **Connection** column of the Integration sources list and the **Connection** tab (state, last attempt, technical error) | no separate page: it is derived from the latest run, so a second page would show the same thing |
| **Platform — Infrastructure Integration Logs** | the **platform audit trail** (`/platform/audit/logs`, `PLATFORM_AUDIT_VIEW`) — connection changes and webhook-secret events of both registries | the platform administrator has no run-level log: sync history is the business's operational data (§8) |
| Platform — Meter reading source connections | the connection fields of `/business/integrations/meter-reading-sources/[id]` (`READING_SOURCE_CONNECTION_MANAGE`) | was `/platform/integrations/reading-sources` in the console menu |
| **Business — Integration sources** | `/business/integrations/sources` — **Integration sources** in the Integrations section (`INTEGRATION_SOURCES`, gated by `INTEGRATION_SOURCE_VIEW`); **Add Integration** (manual or provider catalogue) is its button | registers, maps, schedules, runs, monitors |
| **Business — EPMS Integration** | the **Integration sources** list, filtered by type **EPMS** (provider *Custom EPMS*) | an EPMS is an integration source (§1); no separate page |
| **Business — Meter Reading Sources** | `/business/integrations/meter-reading-sources` — **Meter Reading Sources** in the Integrations section | unchanged |
| **Business — Meter Mapping** | **External meter import** (`/business/integrations/meter-reading-sources/meter-master`), opened from the Meter Reading Sources header; each source's **Meter identifiers** tab | unchanged — no second menu row, to avoid a duplicate page |
| **Business — Reading Import Monitoring** | **Meter Reading Operations** (the existing business monitor) and each source's **Runs / Batches / Expected** tabs | unchanged |

The business menu is catalogue-driven: **Integration sources** is the seeded sub-module `INTEGRATION_SOURCES` (stored address `/platform/integrations`, mapped by the web's `BUSINESS_ROUTE_OVERRIDES` to
`/business/integrations/sources`, exactly as `READING_SOURCES` is). The menu lifts both out of the System Admin module into one **Integrations** section; the database rows are untouched.

## 6. Web

* **One set of pages, two areas**: `/business/integrations/sources/*` re-exports the pages under `/platform/integrations/*` (list, details, edit, add, add manually, catalogue, provider wizard). A page reads its area from
  its address only to build links; what it shows and offers is the session's permissions (`hooks/useIntegrationAccess.ts`: `canConnect`, `canManage`, `canSync`, `canMonitor`).
* **List**: a *Connection* column for everyone (Not entered / Entered, and for the platform administrator Healthy / Failing / Running / No run yet); the *Supported entities* column and *Add Integration* only
  for sessions that may see / register them. Both addresses head the page **Integration sources** (`ConsolePage` takes an optional title / description).
* **Details**: the business sees *Synchronization* and *Sync history* (the sync buttons, Retry and Resolve only with `INTEGRATION_SOURCE_SYNC`); the platform administrator sees *Connection*. The Enable / Disable
  switch: the business both ways (on only once the connection is complete); the platform administrator **Disable** only. The webhook-secret action moved from the Synchronization panel to the Connection tab.
* **Forms** (`IntegrationSourceForm`, the provider wizard) take an **edit scope** (`lib/utils/integration-access.util.ts`): *business* — no connection card / steps, no `authConfig` is ever sent, a new source is
  registered switched off; *connection* — only the Base URL and credentials (+ test) and only `authConfig` is sent; *all* — a session that was deliberately given both. The connection payload is composed in
  one place (`buildConnectionAuthConfig`).
* **Route rules** (`route-permissions.ts`): `/business/integrations/sources` needs `INTEGRATION_SOURCE_VIEW` (add / catalogue / edit: `_MANAGE`); `/platform/integrations` needs `PLATFORM_INTEGRATION_MANAGE`, and the
  platform's add / catalogue pages need `_MANAGE`, so a platform-only session cannot open a registration flow (the provider wizard opens for either side — it is also how the connection of a catalogue source is
  edited — and refuses the platform administrator a *new* registration).

## 7. Database, seeds and migrations

**No new table, column or migration.** Every existing source keeps its row, its encrypted connection and its webhook secret: the split is a view and a write rule over the same rows. The next API start writes,
idempotently (the existing boot-time seeding, never a migration): the catalogue resource `INTEGRATION_SOURCE`, the sub-module / screen `INTEGRATION_SOURCES`, the three action rows, and the BUSINESS_ADMIN system policy
is reconciled to include the three codes; SUPER_ADMIN's policy (every code but the approvals, since the three-level hierarchy) picks them up on the same start, and SYSTEM_ADMIN's is platform ∪ common. Nothing was started, so none of it has been observed.

## 8. Limitations (the exact technical ones, not workarounds)

* **One connection per source.** Two registrations of the same EPMS enter the connection twice (each is its own blob). Sharing one connection needs a new table — not built, because it would be a schema change to
  the working pipeline.
* **No run-level log for the platform administrator.** The latest run decides `connection.health` (a run that died before it read a record is *failing*; a run whose records failed reached the source, so it is
  *ok*). The history, counts and records are business data and are not given to the platform. "Infrastructure Integration Logs" is therefore the platform audit trail, not a log of sync runs.
* **The business cannot see whether the webhook secret has been generated** (only `connection.configured`); a webhook source whose sender is not set up looks the same as one that is.
* **Error redaction covers a run's `errorSummary`.** A per-record error message is shown to the business as it is; today those are mapping / validation texts, but a future adapter must not put a host in one.
* **`GenericRestAdapter` is the only live adapter** (Salesforce / SAP / Oracle presets have none; their vendor fields are connection fields and are the platform's). Not changed.
* **The Integrations list's search and type filter are client-side** over a short unpaginated list (as before this work).
* **Existing roles**: nobody but BUSINESS_ADMIN **and the SUPER_ADMIN (since the three-level hierarchy)** holds `INTEGRATION_SOURCE_*` until a policy lists them. A deployment that relied on SUPER_ADMIN to register or sync a source may do it as the SUPER_ADMIN in Business Administration again, or as the business
  administrator; **scheduled syncs keep running** (the scheduler acts as the system). The platform administrator can no longer start a sync.
* **Nothing was compiled, built, linted, run or browser-checked**; the Arabic text of the new labels is not native-reviewed.
