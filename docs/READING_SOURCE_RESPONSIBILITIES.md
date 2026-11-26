# Meter reading sources — who is responsible for what

> **Status (2026-11-24, final model).** Implemented in the API (`src/modules/reading-source`) and the web app **in code and documentation only**. After the "no tests" instruction nothing was compiled, run or
> rendered, and the module's specs (`reading-source.service.connection.spec`, `reading-source-controllers.spec`) were **not updated** for the final split below (they still describe the platform caller holding the
> business codes). Read with [ROLE_RESPONSIBILITIES.md](ROLE_RESPONSIBILITIES.md) and [METER_READING_INGESTION.md](METER_READING_INGESTION.md) (the ingestion engine, unchanged).

> **See also** [INTEGRATION_RESPONSIBILITIES.md](INTEGRATION_RESPONSIBILITIES.md): the **other** registry — the integration sources (EPMS / PMS / ERP / CRM master-data feeds, `modules/integration`) — is split on the same
> line (2026-11-25): the platform administrator owns the connection (base URL, credentials, webhook secret, tests, health), the business owns registration, mapping, schedule, sync runs and history. An EPMS that
> delivers **meter readings** is a source *here*; an EPMS that feeds **master data** is an integration source *there*. The two share no table, adapter or pipeline.

The registry is **one** module with **one** controller (`reading-sources`) and **one** adapter contract. The module was not moved or duplicated: its fields and routes were split by **permission**. Ingestion
(runner, adapters, mapping engine, scheduler, push endpoint, MQTT worker, the legacy SFTP source) is untouched.

> **Updated 2026-11-25 for the three-level hierarchy.** The line below is drawn between the **platform-only administrator (SYSTEM_ADMIN and the other platform roles)** and the **BUSINESS_ADMIN**. The **SUPER_ADMIN — the owner, cross-scope —
> holds both sets of codes** (the platform connection codes *and* the business registration / mapping / monitoring codes, through its system policy), so it can do both sides. Where a cell below says a platform administrator has
> **no access** (create → 403, a business change → 403 `BUSINESS_REFUSAL`, no run / batch / reading), that is the SYSTEM_ADMIN; the split is by *permission*, so nothing in the service had to change for the SUPER_ADMIN — it holds the
> business codes now, which the earlier "never held by SUPER_ADMIN" line (struck below) no longer says. This applies to the integration sources too ([INTEGRATION_RESPONSIBILITIES.md](INTEGRATION_RESPONSIBILITIES.md)).

## The line

| | PLATFORM — SYSTEM_ADMIN (and the SUPER_ADMIN) — `READING_SOURCE_CONNECTION_MANAGE`, `READING_SOURCE_TEST` | BUSINESS — BUSINESS_ADMIN (and the SUPER_ADMIN) — `READING_SOURCE_VIEW / _MANAGE / _TRIGGER / _RAW_VIEW / _METER_IMPORT / _METER_RESOLVE` |
|---|---|---|
| **Connection**: server address / URL, port, folder, headers, certificates, broker topics, every credential, the network allow-list, the webhook secret | **owns** — enters it **once**, completes it for a source the business registered | never sees a value, can neither set nor change one (403, naming the setting, never a value) |
| Connection tests (`READING_SOURCE_TEST`) | **owns** | — |
| Register a source, choose its type (adapter), name, description | **no access** (create → 403) | **owns** |
| Business settings: mapping, schedule, retry / breaker policy, expected deliveries (the communities and properties a source serves), retention, the adapter's business settings (pagination, file pattern, batch size, timeouts …) | **no access** (a change → 403 `BUSINESS_REFUSAL`) | **owns** |
| Meter identifiers (DTU / meter mappings of a source), property mapping | **no access** | **owns** |
| Enable, disable, pause, resume, delete a source; run now; purge expired raw payloads | **no access** | **owns** (a source is enabled only once its connection is complete) |
| Monitoring and history (health, runs, batches, expected deliveries, conflicts), raw payload downloads — `reading-sources/*` and `reading-operations/*` | **no access** — it sees no run, batch or reading | **owns** (the technical text of an error is hidden from it: the platform administrator's) |
| Provider meter-master import and its manual resolution (`meter-master/*`) | **no access** | **owns** |

`READING_SOURCE_CONNECTION_MANAGE` and `_TEST` are the **platform permissions** (resource `READING_SOURCE_CONNECTION`, `administration-permissions.ts`): SYSTEM_ADMIN and SUPER_ADMIN hold them (through their system policies), and no
policy of a business role can. `READING_SOURCE_VIEW / _MANAGE / _TRIGGER / _RAW_VIEW / _METER_IMPORT / _METER_RESOLVE` (resource `READING_SOURCE`) are the business's: delegable, in the BUSINESS_ADMIN's catalogue-derived system policy,
**never held by a SYSTEM_ADMIN** (its permitted set is the platform ∪ common allow-list) and — since the three-level hierarchy — **held by the SUPER_ADMIN** (every code but the business approvals). The meter-master-import controller is
permission-guarded (`READING_SOURCE_VIEW` / `_METER_IMPORT` / `_METER_RESOLVE`) — no longer `@Roles(SUPER_ADMIN)`.

## Where the line is drawn — on the adapter, once

Each adapter says which of its settings are connection settings (`FieldDescriptor.connection` in `adapters/reading-source-adapter.interface.ts`); every secret field is a connection setting by definition. A setting an
adapter does not declare at all is treated as a connection setting (the safe side). `reading-source-connection.ts` turns that into the rules below, so a new source type states it where its fields are defined and nothing
else is kept in step.

| Adapter | Connection settings (platform) | Business settings (business) |
|---|---|---|
| `sftp` | `host`, `port`, `remotePath`, `archiveBase`, `hostKeyFingerprint`; credentials (`username`, `password`, `privateKey`, `passphrase`) | `filePattern`, `maxFilesPerRun`, `maxFileMB`, `archive` |
| `rest_pull` | `baseUrl`, `method`, `queryParams`, `requestBody`, `headers`; credentials (API key, bearer, basic, OAuth client) | `pagination`, `sinceParam`, `sinceFormat`, `overlapMinutes`, `timeoutSeconds`, `maxResponseMB` |
| `mqtt` | `brokerUrl`, `topics`, `clientId`, `rejectUnauthorized`, `caPem`; credentials (`username`, `password`, client certificate and key) | `qos`, `clean`, `keepaliveSeconds`, `batchMaxMessages`, `batchMaxWaitSeconds` |
| `webhook` | none in the configuration; the **webhook secret** (`POST :id/webhook-secret`, `READING_SOURCE_CONNECTION_MANAGE`) | `requireEventId`, `requireTimestamp`, `toleranceSeconds`, `maxBodyKB` — a webhook source can be registered and tuned completely by the business |

Source-level fields — name, description, mapping, schedule, timezone, retry policy, breaker threshold, expectation, retention — are all business fields; `networkAllowlist` is a connection field.

## Enforcement (service level, not just the route)

* **Routes** (`reading-source.controller.ts`): no class-level `@Roles`; every route names its permission(s) — VIEW (health, batch detail, runs, batches, expected, aliases), **VIEW or CONNECTION_MANAGE (adapters,
  list, one)**, MANAGE (create, delete, enable, disable, pause, resume, preview mapping, purge raw, aliases), **MANAGE or CONNECTION_MANAGE (update)**, TRIGGER (`run`), TEST (both connection tests), RAW_VIEW
  (raw download), **CONNECTION_MANAGE (`webhook-secret`)**.
* **Access** is worked out once per request from the live permission set (`accessOf` → `SourceAccess { connection, business }`: `READING_SOURCE_CONNECTION_MANAGE` / `READING_SOURCE_MANAGE` across the user's live
  roles and inline policies) and passed to the service, which enforces the field rules.
* **Create** needs the business side (`business`): a caller without it → 403. By a business caller without the connection side: a connection setting, a credential or an allow-list entry → **403**; `enabled: true` →
  400 ("register it now and enable it afterwards"); the source is validated for everything else with the connection's own checks deferred (`validateSourceFields(…, { deferConnection: true })`), so a business
  administrator can register a source whose connection the platform administrator completes later.
* **Update** by a business caller without the connection side: the submitted configuration is merged — its business settings are applied and **the stored connection part is kept untouched**; it may resend the
  connection values it was not shown (nothing changes), but **changing one, sending a credential, or changing the allow-list → 403**. A blank form field is not a change. **By a platform caller without the
  business side:** only the connection part (connection settings, credentials, allow-list) is merged; **changing any business field → 403 (`BUSINESS_REFUSAL`)**.
* **Enable**: the full validation always runs, connection included; if the connection is incomplete the business administrator is told it is the platform administrator's to complete.
* **Webhook secret**: the service refuses it without the connection permission even if the route let it through.
* **Reads** (`list`, `findOne`, `health`, create / update / enable / pause / resume responses): for a caller without the connection permission the view contains the business settings only — **no connection value, no
  allow-list host, no credential field names**; `connection: { configured, canManage }` says only whether the required connection settings are filled. The legacy SFTP source shows only whether its nightly job is on,
  not the server, port or folder (the `SFTP_*` environment). Credentials are write-only for everyone (a read says which fields exist, only to the platform administrator). The **technical text of an error** — a
  source's `lastError` and a run's `errorSummary` (a connection error names hosts, ports and accounts) — is shown to the platform administrator only; the business administrator sees the failure's category
  (`errorKind`), the source's health and a neutral sentence ("the technical detail is visible to the platform administrator"), the same line the business Meter Reading Operations view already draws.
* **Audit**: unchanged and attributed to the user; credentials are never part of any entry; a refused attempt is logged by the service (user id and the setting names).

## What was preserved

Ingestion behaviour, the runner, adapters, mapping engine, scheduler, push endpoint, MQTT worker, the legacy SFTP source, every existing source record and every stored credential are untouched. **No new table, column
or migration** — existing sources keep their `config` and encrypted `auth`; the split is a view and a write rule over the same rows. The connection is entered once (no duplicate base URLs or credentials): the business side has
no field to enter one.

## Web

* Platform console (unchanged place): `/platform/integrations/reading-sources` and `/[id]` — for the platform administrator, who holds no `READING_SOURCE_VIEW`, the list is the **registered** list (name, type, whether
  the connection is configured, on / off — no health, run or reading; `ReadingSourcesListPage` asks for the monitored list only with `READING_SOURCE_VIEW`) and the detail page offers **Overview and Configuration**
  only (mapping, meter identifiers, runs, batches and expected deliveries are the business's tabs); the configuration shows a notice — *"The business settings are managed by the business administrator"* — and the
  connection, credentials, network-access and test cards, and saves the connection only. There is no *Add source* for it.
* Business area: `/system-admin/reading-sources`, `/new`, `/[id]` — the **same components** (`ReadingSourcesListPage`, `ReadingSourceDetailView`, `NewReadingSourceView`) with a different base path; menu entry
  **Meter Reading Sources** under System Administration (the catalogue's stored address points at the console, so the business menu maps it to the business page: `route-map.ts` `BUSINESS_ROUTE_OVERRIDES`),
  gated by `READING_SOURCE_VIEW`; adding a source needs `READING_SOURCE_MANAGE`. The list's header also offers **External meter import** (`/system-admin/meter-master`, the provider meter master import — it moved from the
  platform console, whose old address redirects there).
* Without `READING_SOURCE_CONNECTION_MANAGE` the form and the wizard show a notice — *"The connection is managed by the platform administrator"* — in place of the connection, credentials, network access and test cards,
  offer the adapter's business settings only, send no connection field, and the review step creates the source switched off. The webhook-secret action, the credential / allow-list lines of the overview and the
  connection test belong to the platform permissions.
* The English-only text of this module (it was never translated) is unchanged in kind.

## Upgrade notes

`READING_SOURCE_VIEW / _MANAGE / _TRIGGER / _RAW_VIEW / _METER_IMPORT / _METER_RESOLVE` were platform-only until the split and inert for every role but SUPER_ADMIN; they became the business's, and with the three-level hierarchy the
SUPER_ADMIN holds them **again, deliberately, as the cross-scope owner** (the next start adds them back to its system policy; a SYSTEM_ADMIN never holds them). Any existing role whose policy lists them **starts working on the next request** — review such roles. The seeded action rows are written on the next start
(the `READING_SOURCE_CONNECTION_MANAGE` action and resource; the SUPER_ADMIN policy picks the platform ones up; the BUSINESS_ADMIN policy is reconciled).

## Limits

* The mapping-preview routes (`MANAGE`) read no connection; a sample payload is sent by the caller.
* The purge of expired raw payloads and the raw payload download are business actions (`MANAGE`, `RAW_VIEW`).
* Whether a source should require a passing connection test before it can be enabled is not enforced (the existing behaviour: validation only) — a business decision, unchanged.
* The platform-only administrator (SYSTEM_ADMIN) cannot see whether a source is delivering (that is monitoring, the business's): it sees only whether its connection is configured and whether the source is on. The SUPER_ADMIN sees both.
* **Sidebar (final hierarchy):** the connection pages are System Administration's (*Integration management → Reading sources*, `/platform/integrations/reading-sources`); the registration, mapping, monitoring and the meter-master import are
  Business Administration's (*Meter reading sources*, `/system-admin/reading-sources`; *External meter import*). The SUPER_ADMIN's sidebar lists both, each under its own top-level parent.
