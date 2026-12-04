# Supabase (and any table API) as a source of Community / Property / Unit master data

CCB supports Supabase as an **API style of the existing Generic REST API integration** — the same integration architecture, the same wizard, the same configuration model as a PMS or an EPMS source. There is no
Supabase connector, no Supabase catalog entry and no Supabase category: a source says "the system behind me answers like a table API (PostgREST)", and the one shared engine reads it.

## What belongs to whom

| | Owner |
|---|---|
| Community, Property, Unit (their names, codes, numbers, types, parents, status) | **The source** (Supabase). CCB shows them read-only; a synchronization follows the source. |
| Customers and accounts, customer ↔ unit links, **occupancy**, move-in / move-out, meters and their assignments, readings, bills | **CCB**. A synchronization never reads, creates, overwrites or infers any of them. |
| Meters | Never read from a table API. They are CCB's inventory. |

The hierarchy is Community → Property → Unit. Development and Phase do not exist.

## Configuring a source

Register it as an ordinary **Generic REST API** source (Business Administration → Integrations → Connect Third-Party Integration → Generic REST API). In the first step:

1. **API style** — *Table API (PostgREST, e.g. Supabase)*. (The default, *CCB Generic REST contract*, is what every earlier source uses.)
2. **API Base URL** — the project's REST root, e.g. `https://<project>.supabase.co/rest/v1`.
3. **Authentication** — *API Key*. The key travels in the `apikey` header (the wizard pre-fills it; a source that names no header gets `apikey`). Optionally an **access token**, sent as `Authorization: Bearer …` beside the key.
4. **Connection test** — pre-filled with `/communities?select=*&limit=1`: one authenticated read.

Then, in the same wizard: *Entity Selection* (communities, properties, units — never meters) with the **tables and columns**; *Sync Configuration* with the **run settings**; *Connection Validation*; *Sync Contract* (reads one page per
table and reports the real field names — counts and names only, never values); *Review & Register*.

### The connector settings (stored in `integration_sources.connector_settings`)

Names and numbers only — never a host, a header or a credential. Everything is validated before it is stored (`provider-profile/connector-settings.ts`).

| Setting | Meaning | Default / limits |
|---|---|---|
| `apiStyle` | `ccb_contract` or `postgrest` | `ccb_contract` (omitted) |
| `entities.<type>.table` | the table or view of the entity type (`communities`, `properties`, `units`) | `communities` / `properties` / `units` |
| `…idField` | the column that holds the row's id | `id` |
| `…updatedAtField` | the change-time column; **empty** = read in full every time | `updated_at` |
| `…parentIdField` | the column that names the parent (a property's community, a unit's property) | `community_id` / `property_id` |
| `…orderBy` | PostgREST `order`, for stable paging | `id.asc` |
| `…statusField`, `…inactiveValues` | a column that says a row is no longer in use, and the values that mean so | inactive, archived, disabled, deleted, closed, false |
| `…deletedAtField` | a timestamp column: a row with a value here was deleted at the source | — |
| `pageSize` | rows per request | 10 – 500 |
| `requestTimeoutMs` | per-request time limit | 1 000 – 60 000 |
| `overlapSeconds` | how far an incremental run reaches back past the newest change it has seen | 0 – 86 400; default 300 |
| `lifecycle.missingRecords` | `archive` (default) or `ignore` | `archive` |
| `lifecycle.maxArchivePercent` | the most records of one entity type a single run may archive | 1 – 100; default 25 |

> **The conventional table and column names are conventions, not facts about your project.** They are flagged as unverified: use the connection test and the sync-contract validation (they report what the project really
> answers), and change any name in the wizard. A table API source stores the names explicitly, so a later release changing a convention never changes what an existing source reads.

### What CCB sends

Only `GET` requests, always: `GET {Base URL}/<table>?select=*&order=<orderBy>&limit=<pageSize>&offset=<n>[&<updatedAtField>=gte.<time>]` — with `apikey` (and, if configured, `Authorization: Bearer`). The answer is a bare JSON array.
A `snake_case` column is also offered as `camelCase` (`unit_number` → `unitNumber`), so a project whose columns follow CCB's names needs no field mapping.

## What a synchronization does

* **Order and parents.** Communities, then properties, then units; each record is created under the parent the source names. A record whose parent is not in CCB yet is a *failed record* that a retry can resolve.
* **Full / incremental / selected entities.** Incremental reads `updated_at ≥ watermark − overlap`. The watermark never moves past a record that failed (the retry queue holds a floor), so a failure is never skipped.
* **Idempotent.** Running again creates nothing new.
* **Validation before writing.** Lengths, whole numbers, allowed words (`propertyType`: residential/commercial/mixed; `unitType`: apartment/studio/office/shop/garage) are checked; a bad record is reported with the field named — never cut off, never defaulted, never dropped silently.
* **Adoption.** A record whose *exact natural key* (community code; property code under the same community; unit number within the same property) matches an existing CCB record that no source has mapped is **linked**, not duplicated — audited. An ambiguous or duplicate match is a failed record, never a guess.
* **Parent change.** A property or unit that moves at the source follows it. A unit that is **in use** (a customer, an open meter assignment, a confirmed occupancy) is *not* moved: it is held and flagged for a person.
* **Records that leave the source** (judged only against a *complete* listing):
  * archived — **never deleted** — with `status_source = external`; made *inactive* when the source says inactive; archived when it carries a deleted marker;
  * a record **in use** is not changed: flagged for a person (the *Needs attention* tab);
  * **never** when the source returned nothing at all (that is what a row-level-security policy looks like), and **never** when more than the safety limit of an entity type vanishes in one run;
  * a record that comes back is reactivated only if the sync archived it; one a person archived is flagged instead.
* **Stale data never wins.** A record older than what CCB already holds from the source does not overwrite it.
* **Occupancy.** A unit a synchronization creates is **Unknown / Not Registered** — never Vacant. Only a person with `UNIT_MOVE_IN` / `UNIT_MOVE_OUT` confirming a move-in / move-out changes it. A synchronization, a customer registration or a customer mapping does not.

### Reliability

* Transient failures (network, timeout, 408 / 425 / 429 / 5xx — honouring `Retry-After`) are retried a bounded number of times; permanent ones (401, 403, 404, malformed answers) are not.
* A failed run records a sanitized reason (never a URL, key or token), increments `consecutive_failures` and — for scheduled runs — backs off (`min(60 s · 2ⁿ, 6 h)`); a good run resets it.
* A scheduled run that cannot even start (invalid stored settings) is recorded as a **failed run**, not skipped silently.
* One run per source at a time. The lock has a heartbeat (30 s); a lock not renewed for 5 minutes is taken over and its dead run is marked failed; a boot sweep clears locks left by a crashed process.
* A manual sync answers `202` at once with the running execution; the *Synchronization* tab follows it.
* History: 90 days (`SYNC_HISTORY_RETENTION_DAYS`), the last 50 runs of every source, webhook rows 30 days (`WEBHOOK_EVENT_RETENTION_DAYS`); pending conflicts are never removed. Nightly at 03:15.

## Webhooks (CCB-contract sources only — a table API is polled, never pushed)

`POST /api/v1/integration-sources/:id/webhook/:entityType` with:

```
X-Webhook-Event-Id:   <the sender's id of this delivery>
X-Webhook-Timestamp:  <Unix seconds, Unix milliseconds or ISO 8601 — when the sender signed it>
X-Signature:          hex( HMAC-SHA256( secret, "<timestamp>\n<eventId>\n" + <raw body bytes> ) )
```

A delivery is accepted only inside the tolerance window (`WEBHOOK_TOLERANCE_SECONDS`, default 300, 30–3600); a replay of the same delivery answers `duplicate`; the same event id with another body answers `409`; every other failure is one identical
`401`. The old body-only signature is accepted only while `WEBHOOK_ALLOW_LEGACY_SIGNATURE=true`.

## Operating it

* **Where to look.** *Business Administration → Integrations → the source*: *Synchronization* (last successful sync, last result, failure details, the next attempt, what the source has linked per entity type), *Sync history* (with archived / reactivated / linked / held counts), *Needs attention* (the retry queue with **Retry queued records** — which re-reads the entity types that have queued records **and the levels above them**, so a unit that waited for a new property finds it — and **Dismiss**, which takes a record out of the queue without touching the source: a still-wrong record is listed again by the next full sync; and the records that need a decision), *Connection*.
* **Disable vs delete.** *Disable* stops every sync and removes nothing. A source that has synchronized anything **cannot be deleted** (409, "Disable it instead"). Records are never deleted by a synchronization.
* **Records.** A Community, Property or Unit page shows its *Source* card (the source and the source's own id for the record) to sessions that may read integrations.
* **Permissions.** `INTEGRATION_SOURCE_VIEW` reads; `INTEGRATION_SOURCE_SYNC` runs, retries and dismisses; `INTEGRATION_SOURCE_MANAGE` configures (connector settings are the business's, never the platform side's); `UNIT_MOVE_IN` / `UNIT_MOVE_OUT` confirm a move.

## Supabase side: a key that can only read

CCB needs to **read three tables**. It must be given a credential that can do nothing else:

* **Do not use the project's secret / `service_role` key.** It bypasses row-level security and is not read-only. (A source in the local database was found holding it; replace it — see the security note in the delivery report.)
* The **publishable key** is public by design and is subject to RLS. With RLS on and no policy for it, the three tables answer **no rows** — which is exactly what CCB's safety rules treat as "nothing to read" (nothing is archived).
* To let CCB read, give it a **SELECT-only** path. Two common ways (to be chosen and applied by the project owner — **this project did not run any SQL on Supabase**; check them against your project's current API-key and JWT model):
  1. a dedicated Postgres role granted `SELECT` on `public.communities`, `public.properties`, `public.units` (and an RLS policy `for select to <role> using (true)`), with a JWT for that role supplied as the source's **access token** (`apikey: <publishable key>` + `Authorization: Bearer <jwt>`);
  2. an RLS policy for the publishable (`anon`) role restricted by something only CCB can present — weaker, because the publishable key is not secret.

  ```sql
  -- sketch for option 1 (review before running)
  create role ccb_reader nologin noinherit;
  grant usage on schema public to ccb_reader;
  grant select on public.communities, public.properties, public.units to ccb_reader;
  grant ccb_reader to authenticator;
  create policy ccb_read_communities on public.communities for select to ccb_reader using (true);
  create policy ccb_read_properties  on public.properties  for select to ccb_reader using (true);
  create policy ccb_read_units       on public.units       for select to ccb_reader using (true);
  ```

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Connection test: *authentication failed* | wrong key, wrong header name (`apikey`), or the project wants an access token |
| Connection test passes, sync contract says *no records to check* | RLS: the key can reach the table but sees no rows |
| Sync contract: *endpoint not found* | a table or view name is wrong (the PostgREST message names it) |
| Records in *Failed records* | the row's data does not fit CCB (the reason names the field), or its parent is not in CCB yet (retry after the parent arrives) |
| Run warning *nothing was archived* | the source returned nothing, or more than the safety limit vanished — check the key / RLS and the filter, then raise the limit only if the removal is real |
| *Needs attention* lists a record | it left the source (or changed parent) but is still in use in CCB — a person decides |
