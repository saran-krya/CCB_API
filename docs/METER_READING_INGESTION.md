# Meter reading ingestion — sources, adapters, mapping, operations

Meter readings used to arrive by one route only: the nightly SFTP job, configured in the environment. CCB now has a **source-independent ingestion architecture**: any number of *sources* of different kinds (SFTP, REST pull, webhook push, MQTT stream) deliver raw payloads, which are stored, parsed, mapped, converted to kWh and handed to **one** shared ingestion core. The original SFTP ingestion is registered as the *legacy source* and behaves exactly as before.

```
 Source registry ──► Scheduler / push endpoint / MQTT worker
                          │
                       Adapter            transport only: gets bytes (pull) or receives them (push / stream)
                          │
                 Raw payload storage      bytes on disk + metadata row (hash, size, status, trace)   [idempotent]
                          │
                       Parser             CSV · XLSX · JSON · XML
                          │
                 Declarative mapping      fields · meter identifier · date/time/zone · value · unit
                          │
                 Unit normalisation       everything to kWh (strict: unknown unit = row rejected)
                          │
                 Ingestion core           validation · meter resolution · duplicates · conflicts · anomalies · persistence
                          │
                 Existing approval flow   pending → approved / rejected / corrected   (unchanged; billing unchanged)
```

## 1. Decisions (final) and where they live

| # | Decision | Implemented in |
|---|---|---|
| D1 | Dedicated `reading_sources` registry, not the master-data `integration_sources` | `modules/reading-ingestion/entities/reading-source.entity.ts` |
| D2 | Normalise to kWh before the core; configurable factors; invalid/unsupported units rejected, never assumed | `mapping/unit-normalization.ts`, `mapping/field-mapper.ts` |
| D3 | One daily cumulative reading per meter (the model leaves room for other frequencies: `frequency`, `observed_at`) | `mapping.types.ts` (`frequency: 'daily'`), `meter_readings.observed_at` |
| D4 | Raw payloads in file storage, metadata in MySQL, **never auto-deleted without a retention policy** | `raw-payload-storage.service.ts`, `raw-payload.service.ts` |
| D5 | Legacy SFTP keeps the `SFTP_*` environment | `legacy-source.service.ts`, `sftp-reading.adapter.ts` (`useEnvironment`) |
| D6 | Source management in the SUPER_ADMIN console; a separate business view | `/platform/integrations/reading-sources` (web), `reading-source.controller.ts` vs `reading-operations.controller.ts` |
| D7 | MQTT in a separate worker process | `src/workers/mqtt-worker.ts` |
| D8 | Same value = idempotent duplicate; different value = conflict, quarantined, never overwritten | `reading-ingestion-core.service.ts`, `reading_conflicts` |
| D9 | Private/LAN hosts only through an explicit per-source allowlist approved by a SUPER_ADMIN | `common/utils/connection-test.util.ts`, `adapters/network-guard.ts` |

## 2. Source types

| Key | Mode | How readings arrive |
|---|---|---|
| `sftp` | pull | Lists a remote folder, downloads new files (host-key pinning, password or private key). The legacy source uses the `SFTP_*` environment instead. |
| `rest_pull` | pull | Calls an HTTP(S) API on a schedule: auth none / API key / bearer / basic / OAuth2 client credentials, pagination none / cursor / page / offset, incremental checkpoint. |
| `webhook` | push | The source POSTs to `/api/v1/reading-ingest/<code>`, signed with HMAC-SHA256. |
| `mqtt` | stream | Subscribes to topics on a broker (`mqtt://` or `mqtts://`) — runs only in the MQTT worker process. |

**Nothing about any vendor lives in code.** A vendor (a head-end system, an HES/MDM, a DTU cloud) is a *configured source*: a type, its connection settings and a mapping. No vendor protocol, credential or API shape is assumed anywhere; where a vendor needs something the generic types cannot express, it needs its own adapter written from its real specification.

### Adding a new source type

1. Implement `ReadingSourceAdapter` (`modules/reading-source/adapters/reading-source-adapter.interface.ts`): `key`, `mode`, `describe()` (the descriptor the console generates its form from), `validateConfig()`, `testConnection()` and — by mode — `poll()` / `receive()` / `startStream()`. An adapter is **transport only**: it hands over `RawBatch`es and nothing else.
2. Add the class to `ADAPTERS` in `reading-source-core.module.ts`.
3. Add an adapter contract spec (see `adapters/adapters.spec.ts`).

The registry, runner, pipeline, ingestion core, API and console do not change.

## 3. Mapping (declarative, never code)

A mapping is plain JSON stored on the source and validated strictly on save (unknown keys are errors). Nothing in it is ever executed.

```json
{
  "version": 1,
  "format": "json",
  "recordsPath": "readings",
  "fields": {
    "meterKey":    { "from": "meter" },
    "readingDate": { "from": "date" },
    "value":       { "from": "kwh" },
    "unit":        { "from": "unit" }
  },
  "meterKey": { "strategy": "sub_meter_code" },
  "date":     { "format": "YYYY-MM-DD", "timezone": "Asia/Dubai", "pick": "only" },
  "value":    { "semantics": "cumulative_register", "decimalSeparator": "." },
  "units":    { "mode": "strict", "conversions": { "MWh": 1000, "Wh": 0.001 } },
  "frequency": "daily"
}
```

* **format** `csv | xlsx | json | xml`; `csv` options `delimiter, encoding, hasHeader, headers, skipLines, quote`; `xlsx` options `sheet, headerRow`; `recordsPath` (json/xml) locates the list of readings.
* **fields** — each is `{ from }` (column header or path), `{ fromFileName }` (a named group of `fileName.pattern`) or `{ const }`, with an optional `default` and `transforms`: `trim, upper, lower, strip, replace, prefix, suffix, substring, extract` (a fixed list; regular expressions are length-limited and checked).
* **meterKey.strategy** — how the source's identifier is matched to a CCB meter: `sub_meter_code` (the default; a saved `business_code` is read as this), `serial_number`, `m_bus_address`, or `alias` (identifiers you register per source). An identifier that matches more than one meter is rejected, never guessed.
* **date.format** — tokens `YYYY YY MM DD HH mm ss SSS`, or `iso`, `epoch_s`, `epoch_ms`; `timezone` is an IANA zone and decides which *day* a reading belongs to; `pick` (`only | last_in_day | first_in_day`) chooses THE daily reading when a source sends several timestamped values per meter per day.
* **value** — only `cumulative_register` is supported: a consumption delta is rejected, never guessed.
* **units** — `strict` (all sources except legacy): every value is converted to kWh with a configured factor or the row is rejected; `defaultUnit` is used only when the source sends none (otherwise a row without a unit is rejected). `kWh` itself is always known.

The console's *Mapping* tab edits this, and **previews a sample file without writing anything**: each row shows the meter it resolves to, its date, value in kWh, and what ingesting it would do (stored, flagged, unknown meter, duplicate, conflict).

## 4. Webhook push

`POST /api/v1/reading-ingest/<source code>` — public (no staff session), authenticated by signature.

| Header | |
|---|---|
| `X-Signature` | hex HMAC-SHA256 of the **exact request body bytes** with the source's webhook secret (optionally `sha256=` prefixed) |
| `X-Event-Id` | a unique id per event; the same id (or the same bytes) is processed once |
| `X-Timestamp` | optional (required when the source says so): epoch seconds/ms or ISO; refused outside the tolerance (default 300 s) |
| `Content-Type` | `application/json`, `text/csv`, `application/xml` … whatever the mapping's format says |

```bash
body='{"readings":[{"meter":"SMT-AZR-001","date":"2026-11-10","kwh":1250.5,"unit":"kWh"}]}'
sig=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')
curl -X POST "https://ccb.example/api/v1/reading-ingest/meter-data-server" \
     -H "Content-Type: application/json" -H "X-Event-Id: evt-0001" -H "X-Signature: $sig" --data-binary "$body"
```

* Every authentication failure (unknown source, not a push source, wrong or missing signature, stale timestamp) is the **same** `401 Unable to process this request.` — the endpoint cannot be used to discover which sources exist.
* A verified sender gets `503` while its source is disabled or paused (it should retry later), `400` for a problem with the request, `422` when the batch could not be processed, `200` with `status: processed | duplicate` otherwise.
* The body is read as raw bytes up to **5 MB** (a source may allow less; default 1 MB). Every other route keeps its 100 KB limit. A request without `X-Signature` is not even buffered.
* The secret is generated in the console (*Overview → Generate webhook secret*), shown **once**, and stored encrypted; generating a new one stops the old one at once.
* Rate limit: 1200 requests per minute per IP (`READING_INGEST_THROTTLE_LIMIT`).

## 5. Conflicts (D8)

The same meter and day arriving again with the **same** value is an ordinary duplicate and creates nothing. A **different** value is never written over the stored reading: it is quarantined in `reading_conflicts` and shown in *Meter Reading Operations → Conflicts*. A reviewer (same permission as correcting a reading, `METER_READING_APPROVE`) either keeps the stored reading or corrects it to the incoming value through the normal, audited correction path — the original value is kept, the reading returns to *pending* and is approved as a separate step.

## 6. Health, retries, circuit breaker

* **Retries**: a *transient* failure (network, 5xx, timeout) is retried inside the run with exponential backoff and jitter (default 4 attempts, 1 s → 30 s). Permanent and configuration failures are not retried.
* **Authentication failures are never retried** (they can lock an account): the source is **paused** (`auth_failure`) until an administrator fixes the credentials, tests the connection and resumes it.
* **Circuit breaker**: after *N* failed runs in a row (default 5) the source is paused (`circuit_breaker`). A paused source is not scheduled.
* **Health**: `idle` (never ran) · `healthy` · `degraded` (last run failed) · `stale` (no success within the expected cadence) · `down` (circuit open) · `needs_attention` (credentials refused) · `paused` · `disabled`.
* Push and stream sources are never paused by bad *deliveries* (that would only lose data); they show as *degraded*. A stream is paused only by refused credentials or by many unprocessable batches in a row; an unreachable broker only degrades it (the client reconnects by itself; QoS 1 messages are delivered from the persistent session).
* **Expected deliveries**: a source can declare what it owes (one file per registered DTU, or every active mapped meter each day, with a cut-off time); *Expected deliveries* shows what is missing.

## 7. Security model

* **Credentials** are encrypted at rest (AES-256-GCM, `ENCRYPTION_KEY`), write-only (a read says only which fields are configured) and never appear in responses, logs or the audit trail.
* **Network (D9)**: public addresses are reachable; a private/LAN address only through an **exact host (and optional port) entry in that source's allowlist**, approved by a SUPER_ADMIN (who and when are recorded). Link-local, cloud-metadata, multicast and reserved addresses can never be reached, allowlisted or not. Connections are pinned to the address that was validated; redirects are not followed.
* **Permissions** (`READING_SOURCE_VIEW / MANAGE / TEST / TRIGGER / RAW_VIEW`) are administration permissions: SUPER_ADMIN only, enforced on the server (`@Roles` + `@Permission` on every route). Business users get *Meter Reading Operations* (`SFTP_MONITOR_VIEW`; deciding a conflict needs `METER_READING_APPROVE`, which SUPER_ADMIN never holds) and never see a source's address, credentials, mapping or raw payloads.
* **Audit**: create/update/enable/disable/pause/resume/test/run/webhook-secret/allowlist/purge/raw-download/alias/conflict decisions are written to the audit trail (`reading_sources`), without any credential.

## 8. Data model (additive migration `1798900000000-CreateReadingSourceRegistry`)

`reading_sources` (registry, health, encrypted credentials) · `reading_source_runs` (execution history) · `reading_raw_payloads` (batch metadata + file reference; unique `(source, content hash)` and `(source, event id)`) · `reading_conflicts` · `meter_external_ids` (a source's identifiers for its meters) · nullable `meter_readings.source_id / raw_payload_id / source_row_ref / observed_at` (readings that predate this are untouched; NULL = the legacy source's). Nothing was dropped or renamed; the SFTP tables are unchanged.

## 9. Operations

| Setting | Default | |
|---|---|---|
| `READING_RAW_STORAGE_DIR` | `<working directory>/storage/reading-raw` | Where raw payload files live. **Back it up with the database** and keep it on durable storage; files are laid out `<source>/<yyyy>/<mm>/<dd>/<sha256>.<ext>`. |
| `READING_SOURCES_SCHEDULER` | on | `false` turns the pull scheduler off on a node (e.g. an API-only node). |
| `READING_INGEST_THROTTLE_LIMIT` | 1200 | Webhook requests per minute per IP. |
| `READING_STREAM_RECONCILE_SECONDS` | 30 | How often the MQTT worker re-reads the registry. |

* **Retention (D4)**: raw payloads are kept forever unless a source has a retention policy (*Keep raw payloads (days)*). Only then are payloads older than that deleted — by a nightly job and by *Delete expired raw payloads* — and only their files; batches, readings and traces stay.
* **MQTT worker** (separate process, never in the web API): `npm run build` then `npm run start:worker:mqtt` (development: `npm run start:worker:mqtt:dev`). It uses the same `.env` as the API, never synchronises the schema or runs migrations, holds one subscription per enabled MQTT source (a per-source database lock keeps two workers from subscribing the same source) and closes them on SIGTERM. Run it under a process manager (pm2, a Windows service, systemd) so it restarts; sources whose settings change are re-subscribed within `READING_STREAM_RECONCILE_SECONDS`.
* **Scheduler**: pull sources are started by a once-a-minute tick; a tick with nothing due leaves no trace. Runs of one source never overlap (advisory lock per source), also across several API nodes.

### Hardening rules worth knowing (added after review)

- **Webhook, before the sender is authenticated:** a request with no `X-Signature` is not read at all; a body is read only for a push source that exists and only up to *that source's* `maxBodyKB` (never the 5 MB ceiling because a header was present); at most 64 MB is held across all deliveries being read (the excess is answered 503 + `Retry-After`). Anything not read — unsigned, unknown code, too large — reaches the controller with no bytes and gets the **same** 401 as a wrong signature, so the endpoint reveals nothing about which sources exist or how big a body they allow; the server log says what happened ("declared N bytes, over the M its source accepts"). A legitimate delivery larger than its source's limit therefore looks like an authentication failure to the sender: raise `maxBodyKB` on the source (max 5120).
- **SFTP:** a file larger than the source's `maxFileMB` (default 50, max 200) is never downloaded — it stays in the folder and is named under "Skipped" on the run. The test connection shows the host-key fingerprint the server presents and says plainly when it is not pinned (any server at that address would be trusted); pinning is recommended.
- **A run in which every batch failed** is a FAILED run (it counts toward the circuit breaker); it is not "partly failed". A run where some batches failed keeps the incremental checkpoint where it was, so the failed data is asked for again (processed batches come back as duplicates by content hash). A batch that is only "being processed elsewhere, try again shortly" is neutral.
- **A run never undoes an administrator:** on finishing, a run writes only the health fields; a pause is written only `WHERE paused = 0`; the next start is set only while the source is still enabled, un-paused and on the same schedule. A pulled run left RUNNING by a process that died is closed as failed after two hours (every ten minutes).
- **MQTT stop:** the worker waits for the batch in progress, flushes what arrived meanwhile, then closes the connection; a failing pipeline is retried a few times on the way out and the remainder is logged, not hidden. A message that arrives while a failed batch waits for its backoff does not trigger an attempt of its own.
- **Plain configuration never carries a credential:** the REST source refuses `headers` / `queryParams` whose names look like credentials (authorization, api key, token, secret, password …) — they belong in the encrypted authentication.
- **Per-source locks never pin a pooled connection:** the advisory lock of a run or an MQTT session lives on its own database connection opened outside the application's pool (a session holds its lock for hours; with enough sources a pinned pooled connection would starve the pool the worker needs to store readings). A stream lock pings its connection every 30 seconds and reports when it is lost (the server dropped it): the session closes as failed and the next check reopens it with a new lock.
- **The daily readings list names the source** of each reading (`sourceId`, `sourceCode`, `sourceName` on each item of `GET /meters/daily-readings`, same permission as before); a reading that predates source registration but came from an ingested file is shown as the original SFTP ingestion, a unit that sent nothing has none.
- **Unexpected errors** are never shown to a sender or stored on a batch: the batch gets a generic message with a short reference, and the full text is in the server log under that reference.

## 10. Known limits

* The four generic source types are tested against local fakes (an SFTP server, an HTTP server, signed requests, a fake MQTT client). **No vendor system, credential or live broker has been exercised.** A head-end system with its own protocol needs its adapter written from its real specification.
* One cumulative reading per meter per day. A consumption-delta value is rejected, never guessed.
* The business URL keeps its old `/meters/sftp-monitor` path (only the name changed to *Meter Reading Operations*) so bookmarks and the menu catalogue keep working.
