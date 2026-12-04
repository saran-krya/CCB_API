# The integration engine — generic, metadata-driven, provider-neutral

*CCB connects to client-provided REST APIs, not to a particular database technology. Clients provide an API address and credentials; CCB handles the communication through one reusable engine. Provider differences are metadata; technology-specific details stay internal.*

This document describes how CCB reads a client's REST API, where each decision lives, how the request preview the wizard shows is generated, how to add a provider or an API style **without touching the engine**, how identifiers stay compatible with configurations stored earlier, and what a client's API must provide. Related: `PROVIDER_PROFILES.md` (the profile registry), `PARENT_RESOLUTION.md` (parents inside one source), `INTEGRATION_DIRECT_SYNC.md` (the two ingestion methods and what is never synced).

> **API definitions (run-time configuration).** A source can save the request and the answer of each entity type for itself, and field rules for its values — edited in the wizard, stored in the database and executed as they stand, for any REST API, with no new style, registry entry or deployment. The three API styles below are then *templates* (starting points the editor can load) and the engine for a source that saved nothing. See [API_DEFINITIONS.md](API_DEFINITIONS.md).
>
> **Relationships and order across connections.** Where a record's references (a master meter's property, a sub meter's master meter) are looked for is stated per relationship — this connection only, named connections, or the rule of before — with an administrator's explicit reference links for ids that no connection maps; the order the connections' work is done in is derived from those relationships (parents first, across connections, loops reported), scheduled runs follow it, and records waiting for a parent are offered again when it arrives. See [RELATIONSHIPS.md](RELATIONSHIPS.md).

## 1. Layers and who owns what

| Layer | Files (`src/modules/integration/…`) | Knows | Does NOT know |
|---|---|---|---|
| **Engine** — executes | `adapters/generic-rest.adapter.ts`, `adapters/profile-request.ts` (request builder + preview), `adapters/profile-response.ts` (parser), `adapters/profile-inspect.ts`, `connection-test/*`, `sync/*` | HTTP, auth headers, SSRF guard, query/body building, cursor / page / offset / none paging, retry + timeout, error classification, normalising a record, incremental windows | any provider, any style, any entity's path |
| **Provider adapter** — describes, as data | `provider-profile/api-styles.ts` (+ the reusable request formats `table-format.ts`, `list-format.ts`) and the profiles in `provider-profile/built-in-profiles.ts` | which entity types a style supplies, **how each is read**, the identifier format, the key header, the connection test it suggests, whether a delivery is understood | how to send an HTTP request |
| **Connector metadata** (per source) | `provider-profile/connector-settings.ts`, stored in `integration_sources.connector_settings` | the names THIS installation uses (table, id / parent / change-time / status fields, order), page size, timeout, overlap, lifecycle | hosts, paths outside the Base URL, headers, credentials (never accepted) |
| **Descriptor API** | `provider-profile/provider-profile.descriptor.ts` → `GET /integration/provider-profiles` | generates, from the metadata, everything the web draws (entities, styles, contract documentation) | — (the web keeps no copy of any provider) |

The one entry point that decides *what is asked for an entity type* is `styleEntityDefinition(style, entityType, profile)`; `definitionFor` (profile-request.ts) lays the source's names over it. Nothing else branches on a style or a provider. The vocabulary, mapped to the code:

| Concept | In the code |
|---|---|
| `apiStyle` | `ApiStyleSpec` (`provider-profile/api-styles.ts`), chosen per source in `connectorSettings.apiStyle` |
| `providerAdapter` | an API style together with the provider profile it reads through (metadata, not a class per provider) |
| `requestDefinition` | `method`, `path`, `staticQuery`, `staticBody`, `orderParam`, `params` of a `ProfileEntityDefinition` |
| `responseFormat` | `ResponseSelectors` (`recordsPath`, `idPath`, `idFormat`, `parentIdPath`, `unitIdPath`, `propertyIdPath`, `fieldsPath`, `keyStyle`, …) |
| `paginationStrategy` | `PaginationConfig` (`cursor`, `page`, `offset`, `none`) |
| `entityDefinition` | `ProfileEntityDefinition` |
| `connectionConfiguration` | the Base URL and credentials of a source (`authConfig`) and its connector settings |

## 2. ONE pipeline for the connection test, the request preview, the contract validation and the sync

```
   connection test          request preview           sync contract validation              actual sync
         │                        │                              │                                │
 style.connectionTest      definitionFor(entity, profile, settings)  ◄───────────────────────────┤
 withStyleAuthDefaults            │                              │                                │
         │                 previewRequest()            GenericRestAdapter.prepare() ◄────────────┘
         ▼                        │                 (auth defaults + definitionFor + buildPageRequest)
   buildTestUrl ◄── endpointUrl ──┘                              ▼
                                                      safeFetch (ONE SSRF guard)
                                                                 │
                                   parsePage (sync)  /  inspectBody (validation) — same primitives:
                                   readRecordList · readRecord · readPaging
```

* The key header comes from the style's metadata in **all** operations (`withStyleAuthDefaults`); the connection test's default request comes from it too (`connectionTestDefaults`).
* Validation and sync fetch through `GenericRestAdapter.prepare()`; they cannot ask differently. `sync-contract/api-styles.e2e.spec.ts` proves it on real sockets: same addresses, same parameter names; only the page size differs.
* **A passing connection test proves the address and the credentials, nothing more.** Whether each entity endpoint answers in the structure a sync reads is the sync contract validation's question (it reads one real page per entity type).

## 3. The request preview of the Sync Contract step

The wizard lists, before anything is validated, what a sync will call for each entity type (`GET {Base URL}?entityType=communities`, `GET {Base URL}/master_meters`, …).

**Root cause of the earlier mismatch.** That list was composed *in the browser* from two hand-written strings — a table-URL template (`GET {Base URL}/{table}?select=*&order={orderBy}`, duplicated in the API's descriptor and in the web) and a profile-level fallback that printed only the profile's path (`GET {Base URL}`, without `?entityType=…`), ignoring the API style and the names the source states. They described requests in a second place, so they drifted from what `buildPageRequest` really sends: a table-based source showed `/communities?select=*&order=id.asc` for master data, and a contract-style source showed no entity type at all.

**Were the actual requests affected?** No: the engine builds every request from the definition (`definitionFor` → `buildPageRequest`) and the specs/e2e prove the bytes on the wire. A source configured with the table-based style does send table requests for *every* entity type, which is correct for that style and wrong for a client whose API answers master data by `?entityType=` — that client needs the **Custom API Contract** style, which reads master data through the contract and the meter inventory as plain lists.

**The fix.** The list is generated by the API, from the same definitions the engine executes: `POST /integration-sources/preview-sync-requests` → `SyncContractService.preview()` → `previewRequest(entityType, definitionFor(...))`. `previewRequest` and `buildPageRequest` share one function (`identifyingParams`: the constant parameters and the entity-type parameter), so the preview can never name something the request does not carry; paging parameters and the change filter are not part of "what is asked" and are summarised as `paging` / `incremental`. The preview is resolved by the same `bind()` / `subjectOf()` a validation uses (provider, version, settings, supplied entity types). It is pure — no connection, nothing sent — so it needs no credentials. The web composes **no** request (`describeTableEntityRequest`, `describeEntityRequest` and the `{table}` templates are gone) and shows the lines the API returns.

Proven by: `sync-contract/sync-request-preview.spec.ts` (exact words per style; the preview equals the built request — method, path and the parameters that name what is asked — for every style × entity type), `sync-contract/api-styles.e2e.spec.ts` (the preview equals what a server on real sockets *received*), and the wizard test that checks the step asks the API under the settings as typed.

**Where a meter request goes — the trace.** An entity type's request is decided by the source's API style and nothing else (`definitionFor`, §4):

| API style | `master_meters` / `sub_meters` request |
|---|---|
| none chosen, or `ccb_contract` (Generic REST API) | `GET {Base URL}?entityType=master_meters&pageSize=<n>` — the Base URL itself, the entity type as a parameter, like every other entity type of that pattern |
| `contract_and_tables` (Custom API Contract) | `GET {Base URL}/master_meters?limit=<n>&offset=<k>` and `GET {Base URL}/sub_meters?limit=<n>&offset=<k>` — below the Base URL (a trailing slash is absorbed, a query string of the Base URL is kept in front), a direct JSON list |
| `table_based` (Table-Based REST API) | `GET {Base URL}/master_meters?select=*&order=id.asc&limit=<n>&offset=<k>` — one address per table for every entity type |

So a meter request reaches the Base URL *without* a path exactly when the source is on the Generic REST API pattern — by design of that pattern, and the same for the other entity types. A system that serves the meter lists below its address must be registered with the **Custom API Contract**; the preview, the validation and the sync then ask `/master_meters` and `/sub_meters`. A style identifier the engine does not know is **never** read as the default by the Sync Contract or its preview: `subjectOf` refuses it (`The connector settings are not valid: The API style must be …`), so a misspelt or retired identifier cannot make a meter request quietly go to the Base URL. (A sync run itself still reads an unreadable stored identifier as the default — an existing source is never broken by a value a later release no longer accepts.) The connection test is separate and unchanged: it asks the Base URL itself (or the endpoint the person names), never an entity path (`connectionTestDefaults`, `prepareConnectionTest`).

Pinned by `sync-contract/meter-endpoints.spec.ts` (exact URLs for both meters across Base URL spellings, offset paging, no change filter, a stated table name, master data unchanged, the default pattern's contrast; bare-array parsing and the refusal of an envelope; preview == built request; the connection test at the Base URL; unknown styles refused) and, on real sockets, `api-styles.e2e.spec.ts` (a source left on the default pattern asks the meters at the Base URL and the stand-in refuses them; the same connection under the Custom API Contract asks the lists and they validate).

## 4. Metadata

* **Provider profile** (versioned, `ProviderProfile`): auth methods, connection-test suggestion, and per entity type a `ProfileEntityDefinition` — `method`, `path`, `staticQuery`, `orderParam`, logical params (`entityType`, `pageSize`, `updatedSince` with their wire names, placement, time format, `valuePrefix`, `filtersByField`), `pagination`, `response` selectors, `defaultFieldMapping`, `recordErrors`. Sources are **pinned to a profile version**.
* **API style** (`ApiStyleSpec`): `entities` (`'profile'`, or per entity type `{ read: 'profile' }` / `{ read: 'table', format, defaults }`), `identity` (`numeric`), `connectionTest`, `auth`, `contractSummary`, plus the labels and descriptions the descriptor API sends.
* **Reusable request formats**: *profile* (the contract: the entity type is a parameter of the address, an envelope, a cursor), *queryable table* (`table-format.ts`: `/<table>?select=*&order=…&limit&offset`, a bare array, an operator in front of a change-filter value), *plain list* (`list-format.ts`: `/<path>?limit&offset`, a bare array — exactly the two parameters a plain list documents).
* Details a different system would spell differently are **metadata of the definition**, never rules of the engine: the order parameter (`orderParam`), the operator in front of a change-time value (`valuePrefix`), whether the change-time parameter is named after the field it filters (`filtersByField`).
* **Storage**: profiles and styles are versioned code-defined data in the registry (validated at start-up by `validateProfile`); per-source settings are one JSON column that already exists. **No table and no migration was added.**

## 5. The public API styles — and the identifiers stored before they had neutral names

| Label (what the wizard shows) | Public identifier | Communication pattern |
|---|---|---|
| **Generic REST API** (default) | `ccb_contract` | one address that takes the entity type as a parameter (`?entityType=communities`), `{ records, nextCursor, hasMore }`, cursor paging |
| **Table-Based REST API** | `table_based` | one address per collection (`{Base URL}/<table>`), a bare list, limit / offset paging, order and change filter in the query |
| **Custom API Contract** | `contract_and_tables` | ONE address: master data as in the first row, the meter inventory as plain lists (`{Base URL}/master_meters`, `{Base URL}/sub_meters`), numeric ids throughout |

Backward compatibility (`LEGACY_API_STYLE_IDS`, the only place the old identifier is named):

* The table-based style was stored under an older identifier. It is **understood everywhere a style is named** (requests, stored settings, validation) and resolves to the same style with identical runtime behaviour (`provider-profile/neutrality.spec.ts` compares every entity definition, the key header and the test request).
* It is **never rewritten**: a source that stays on its style keeps the spelling it was stored with when it is edited; a new source, or a source whose style the person changes, is written with the public identifier (`withStoredApiStyle`).
* It **never leaves the API**: responses (the descriptor, a source's `connectorSettings`, a contract result) carry the public identifier (`publicConnectorSettings`), and no label, description or message names a vendor or a technology.
* Nothing is migrated: existing rows are untouched; the local database holds no source configured with the older identifier at the time of this change, and the rule is covered by specs for every identifier.

## 6. Identity and relationships

* **The Custom API Contract identifies every one of the five entity types by its numeric `id`.** The style states `identity: numeric`; the parser (`readRecord`) refuses an id — and a parent reference — that is not a whole number *as a problem of that record*, and the sync contract validation reports it (`record-id-format`, `parent-id-format`) without printing a value. The numeric format is never silently assumed. Business codes and serial numbers are ordinary fields.
* Relationships resolve automatically through `external_id` mappings, across entities **and sources** (`ParentResolutionService`; no manual mapping screen, no SQL): Property → Community (`community_id`), Unit → Property (`property_id`), Master Meter → Property (`property_id`), Sub Meter → Master Meter (`master_meter_id`, the parent that decides creation); a Sub Meter's property (`property_id`) and unit (`unit_id`, only when not null) are kept as **reported context** — a sync never installs a meter and a sub meter's property is its master meter's.

## 7. What a client's API must provide for the Custom API Contract

Master data answers `GET {Base URL}?entityType=<communities|properties|units>` with `{ records, nextCursor, hasMore }` (supporting `pageSize`, `cursor`, `updatedSince`), each record carrying its numeric `id`, a numeric `parentId` (the community of a property, the property of a unit) and its business fields under `fields` (codes stay fields). The meter inventory answers `GET {Base URL}/master_meters` and `GET {Base URL}/sub_meters` with bare JSON lists, `limit` / `offset`, in a stable order by `id`, rows carrying `id`, `property_id` (master), `master_meter_id`, `property_id` and `unit_id` (sub). The root of the address is the connection test; the key travels in the header the style names. A system whose master data is still identified by business codes is refused by the validation until it sends the numeric id — nothing is synchronized by codes by accident. (A client's own API source is not part of this repository; nothing here changes it.)

## 8. Adding a provider or a style — no engine change

1. **A new system that answers the contract pattern** — nothing to add.
2. **A new request shape for some entity types** — add an `ApiStyleSpec` to `API_STYLES` in `api-styles.ts` (entities → `profile` / `table` + `format` + `defaults`; `identity`, `connectionTest`, `auth`, label and description). The descriptor, the wizard, validation, the request preview and the contract documentation follow from it; `api-styles.spec.ts` checks every definition is legal, `sync-request-preview.spec.ts` that its preview equals the request built.
3. **A new request format** — add one builder next to `list-format.ts` that returns a `ProfileEntityDefinition` and name it in `EntityRead.format`.
4. **A new vendor profile** — add a `ProviderProfile` (versioned) to `built-in-profiles.ts`; `validateProfile` refuses an illegal one at start-up.

## 9. Discovery (read-only)

`POST /integration-sources/discover-api` (connection access, throttled, SSRF-guarded, GET only) asks the provider for an OpenAPI 3 / Swagger 2 document and reports **only what the document states**: collection endpoints, where the list is, field names and types, id / reference candidates, the paging and change-filter parameters declared. It guesses nothing (undeclared paging is `unknown`, a cursor is declared-but-unconfirmed, entity types are suggested from path names only, every gap is under `unconfirmed`) and returns a **draft** `ProfileEntityDefinition` per suggested entity type — never applied. A provider with no document is a normal answer (`found: false`); its endpoints are then defined by its contract and confirmed by the sync contract validation.

## 10. Provider neutrality is tested

`provider-profile/neutrality.spec.ts` (API) fails if the public descriptor, a style label or description, any message about a style / table / entity type, or the *source of the engine, the request builder and parser, the connection test, the contract validation and the DTOs* names a vendor or a database technology; `lib/utils/provider-neutrality.test.ts` (web) does the same for the integration screens, hooks, interfaces and utilities. The one allowed mention is the legacy alias in `api-styles.ts`.

## 11. Limits

The discovery endpoint has no wizard panel (API only). Webhook deliveries are understood only for entity types read through the profile (master data), never for tables (meters). Historical migrations keep the names they were created with (a migration's name is part of its identity in the migrations table). An earlier engineering record of the first table-based implementation is kept in this folder as a historical document and keeps its original title and wording.
