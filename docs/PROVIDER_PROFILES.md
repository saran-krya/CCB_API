# Provider Profiles — the integration catalog, made real

> Status: implemented 2026-11-28; the catalog simplified to ONE connector with system categories the same day (see "One connector, five system categories"). This document is the design AND the contract between the API and the web. Code: `src/modules/integration/provider-profile/`, `sync-contract/`, `adapters/generic-rest.adapter.ts`.

## Why

The catalog showed eight providers — Generic REST API, Custom PMS, Custom EPMS, Other ERP, Other CRM, Salesforce, SAP, Oracle — as if each were a connector. They were not: five of them ran on ONE engine (`GenericRestAdapter`) and differed only in a label, a logo and a description; the backend never read `providerKey`; the three vendors had no connector at all but were badged "Preconfigured"; and the catalog itself lived only in the web (`PROVIDER_CATALOG`), so the server could neither describe nor enforce it. A source of a "not supported" provider could be saved, enabled and synchronized.

**Simplified (2026-11-28).** The catalog still drew five cards for the five REST profiles (Generic REST API, Custom PMS, Custom EPMS, Other ERP, Other CRM), which kept suggesting five connectors. They are ONE connector — same engine, same contract, same authentication, same configuration, same sync — so the catalog now shows ONE entry, "Generic REST API", and the kind of system (PMS, EPMS, ERP, CRM, Other) is chosen inside its configuration as a **system category** (section "One connector, five system categories"). Salesforce, SAP and Oracle stay as separate, planned entries.

## Five things, kept apart

| Concept | What it is | Where it lives |
|---|---|---|
| **Connector type** | the engine that executes the integration — one shared REST engine | `ProviderProfile.connector` → `GenericRestAdapter` |
| **System category** | what kind of system it is: PMS, EPMS, ERP, CRM … — a classification, never behaviour | `ProviderProfile.sourceType` (stored on the source as `sourceType`); a connector offers its categories as profiles that name it in `categoryOf` |
| **Provider profile** | HOW that provider's API is called and read: accepted authentication, connection-test defaults, entities, the request per entity, response selectors, paging, default mappings, status — DATA over the engine, versioned | the Provider Profile Registry (backend) |
| **Connection** | the Base URL and the encrypted credentials of ONE source | `integration_sources.auth_config_encrypted` |
| **Sync configuration** | entities, direction, schedule and mappings of ONE source | `supported_entities`, `sync_direction`, `sync_frequency`, `field_mapping` |

There is **one** execution engine. A profile is data it reads; adding a provider is adding a profile, never a connector class.

## Status

| Status | Meaning | Can be configured / enabled / synchronized |
|---|---|---|
| `implemented` | a working connector — Generic REST API, with its system categories (PMS, EPMS, ERP, CRM, Other) | yes |
| `template` | a starting point for a kind of system: same engine, same CCB Generic REST contract, its own defaults and words. No built-in profile has this status any more (the former templates are system categories of Generic REST API, below); it stays valid for a profile meant as a starting point | yes |
| `planned` | announced, not built (Salesforce, SAP, Oracle) — no connector exists and none is invented | **no** |

An unknown provider key, or a pinned version the registry does not hold, is treated like `planned`.

## One connector, five system categories

Generic REST API is **one** connector. Its configuration starts with a **system category** — what kind of system is being connected:

| System category (`sourceType`) | Display name | Short | Profile a source of it is bound to (`providerKey`) |
|---|---|---|---|
| `pms` | Property Management System | PMS | `custom_pms` |
| `epms` | Enterprise Property Management System | EPMS | `custom_epms` |
| `erp` | Enterprise Resource Planning | ERP | `other_erp` |
| `crm` | Customer Relationship Management | CRM | `other_crm` |
| `other_external` | Other | Other | `generic_rest_api` |

A category is a **classification, not a connector.** Choosing one stores it as the source's `sourceType` AND binds the source to the profile in the last column — the existing profile whose category it is — so everything else (Base URL, authentication, connection test, entity selection, field mapping, sync schedule, sync-contract validation) is the one shared configuration, run by the one engine. Nothing new is stored: no table, no column, no migration, no data change.

How the registry expresses it:

- The four category profiles (`custom_pms`, `custom_epms`, `other_erp`, `other_crm`) are `implemented`, are all named **Generic REST API**, and name the connector in `categoryOf: 'generic_rest_api'`. Their keys and their version (1) are unchanged: every existing source holds one of them, and a source is bound to its profile by key and version.
- `generic_rest_api` is the connector itself, and the category **Other**. Its description is the connector's: *Connect external systems that expose REST APIs compatible with the CCB Generic REST API contract. Supports integration with different business system categories through a shared connector.*
- `ProviderProfileRegistry.categoriesOf(key)` answers a connector's categories: the connector's own profile (for its own category) and every listed profile that names it, newest versions only, in the order PMS, EPMS, ERP, CRM, Other (`CATEGORY_ORDER`; a category outside the order comes after, in registry order). It is empty for a profile that has none — a category profile, a planned vendor, an internal profile. The descriptor API hands each profile's answer to `toDescriptor`.
- The categories are checked when the registry is built (start-up fails, with the profile named, otherwise): `categoryOf` names a profile that exists, is not the profile itself and is not itself a category (no chains); both profiles are executable and run on the same connector; within one connector each system category appears once.
- The server's rule is unchanged: a source named with a provider must carry that provider's category as its `sourceType` (`custom_pms` with `pms` is accepted, `custom_pms` with `erp` is refused). The category the web offers is therefore the profile it names — a category and a profile that disagree cannot be saved.

**Sources saved before this change are not migrated.** A source whose `provider_key` is `custom_pms`, `custom_epms`, `other_erp` or `other_crm` keeps it, runs exactly as before, stays editable, and now *reads* as "Generic REST API" with its category ("Property Management System", …): the summary's `name` is the profile's, and its `category` / `categoryLabel` are the source's own `sourceType`. A source with no provider key (the plain manual form) reads the same way, with its own type as the category. The three native vendors (Salesforce, SAP, Oracle) remain separate **planned** entries: no connector exists, so they cannot be configured, enabled or synchronized.

## The registry

`ProviderProfileRegistry` (`provider-profile.registry.ts`) holds every profile in every version it still needs. It validates the whole list when the application starts (`provider-profile.validation.ts`): a malformed profile — a path that climbs out of the Base URL, a selector that reaches the prototype chain, paging that cannot end, a default mapping to a field a source may not own — stops start-up with the profile named.

`resolve({ providerKey, profileVersion, sourceType })` answers "which profile is this source bound to, and may it run?":

- the built-in Manual source and the test source are bound by their type (Manual has no connector; the test source runs the mock adapter);
- any other source is bound by `providerKey` — none: the default profile `generic_rest_api` — at its pinned `profileVersion`;
- **legacy**: a source with no pinned version (every source registered before profiles) runs on **version 1** of its provider, however many versions exist later. Version 1 of every REST profile IS the original CCB contract, so those sources keep working with no reconfiguration;
- a **new** source is pinned to the newest version at registration (`profile_version`); changing its provider re-pins it.

### Profile shape (`provider-profile.types.ts`)

`key`, `version`, `name`, `description`, `sourceType` (category), `categoryOf` (optional: the key of the connector profile this one is a system category of), `connector`, `status`, `statusNote`, `listed`, `logo`, `auth` (allowed methods, default), `connectionTest` (endpoint / method / expected statuses — suggestions), `syncDirections`, `webhook`, `defaults` (pre-selected entities, direction, frequency) and `entities`: for each entity type the provider supplies —

```
method          GET | POST
path            joined BELOW the Base URL's path ('' = the Base URL itself)
staticQuery / staticBody   constant, non-secret parameters
params          { entityType?, pageSize?, updatedSince? }  → name on the wire, in: query | body, time format
pagination      cursor { cursorParam, nextCursorPath, hasMorePath? } | page { pageParam, firstPage?, hasMorePath? }
                | offset { offsetParam, hasMorePath? } | none
response        recordsPath, idPath, updatedAtPath/Format, parentIdPath, fieldsPath   (dot paths; '' = the answer / the record itself)
defaultFieldMapping   external → CCB field, overridden per key by the source
```

The `entities` map IS the capability list: an entity type with no definition cannot be selected or synchronized under that profile.

### The built-in profiles

| Key | Name | Status | Category | Notes |
|---|---|---|---|---|
| `generic_rest_api` | Generic REST API | implemented | Other | the connector and the default profile; the CCB Generic REST contract |
| `custom_pms` | Generic REST API | implemented | Property Management System | category of `generic_rest_api`; pre-selects communities, properties, units |
| `custom_epms` | Generic REST API | implemented | Enterprise Property Management System | same |
| `other_erp` | Generic REST API | implemented | Enterprise Resource Planning | same |
| `other_crm` | Generic REST API | implemented | Customer Relationship Management | same |
| `salesforce_crm`, `sap_erp`, `oracle_erp` | Salesforce, SAP, Oracle | planned | Customer Relationship Management / Enterprise Resource Planning / Enterprise Resource Planning | no entities, no authentication: nothing is called |
| `internal_manual`, `internal_test_mock` | Manual (CCB Admin), Test source (mock) | (internal) | — | not listed; bound by `sourceType` |

All five REST profiles (one connector) are version 1 = the original contract:

```
GET {Base URL}?entityType=<type>&pageSize=<n>[&cursor=<c>][&updatedSince=<iso>]
→ 200 { "records": [ { "id", "updatedAt"?, "parentId"?, "fields": { … } } ], "nextCursor": string | null, "hasMore": boolean }
```

Meters (`master_meters`, `sub_meters`) are never pre-selected: a meter synced from outside creates inventory and goes to review.

## API

### `GET /api/v1/integration/provider-profiles`
Descriptors of the listed profiles (newest version each) — `ProviderProfileDescriptor[]` in `provider-profile.types.ts`: identity, `category` + labels, `categoryOf` (the connector this profile is a system category of, else `null`), `categories[]` (for a connector that has them: every system category in the order offered — `category`, `label`, `shortLabel`, `profileKey`, the profile a source of it is bound to; empty otherwise), `connector`, `status` + `statusLabel` + `statusNote`, `executable`, `logo`, `auth`, `connectionTest`, `syncDirections`, `webhook`, `entities[]` (type, method, path, incremental, pagination, default mapping), `defaults`, and `contract` — the request and answer written for a person (parameters, example JSON, paging, incremental), generated from the profile so it can never say what the engine does not do. Permission: `INTEGRATION_SOURCE_VIEW`, `INTEGRATION_SOURCE_MANAGE` or `PLATFORM_INTEGRATION_MANAGE`. The web draws the catalog and the wizard from this alone: ONE entry for each descriptor with `categoryOf: null` (Generic REST API and the three planned vendors); the four system-category profiles are reached through Generic REST API's `categories`, not drawn as entries of their own.

### Integration source responses
Every source carries `providerKey: string | null` and `profile: SourceProfileSummary` (`key`, `version`, `name`, `category`, `categoryLabel`, `status`, `statusLabel`, `executable`, `message`, `legacy`), so a card or page needs no catalog lookup. `name` is the profile's ("Generic REST API" for every source of the connector, whichever category profile its row holds); `category` / `categoryLabel` are the **source's own** system category — its `sourceType`, in words — so a source registered with no provider key but the type `pms` says "Property Management System", not the default profile's "Other".

### Connection test — `POST /integration-sources/test-connection`
Gains `providerKey?`. The profile's `connectionTest` fills what the request leaves out (`testEndpoint`, `method`, `expectedStatusCodes`); an authentication method the profile does not accept is a `CONFIGURATION_ERROR` result; a planned or unknown provider is refused with `400`. It still answers only: can CCB reach the endpoint, is the authentication accepted.

### Sync contract validation — `POST /integration-sources/validate-sync-contract` and `POST /integration-sources/:id/validate-sync-contract`
A **separate** check from the connection test. For each entity type it fetches ONE page through the same profile-driven request a synchronization sends (same SSRF guard, same parser) and reports whether the answer has the structure the sync reads: status, JSON, the list of records where the profile says, an id and a fields object per record, paging fields, whether the required CCB fields can be produced from a sampled record under the effective mapping. It writes nothing and returns structure only — counts and field NAMES, never values. Result: `SyncContractResult` (`sync-contract/sync-contract.types.ts`). The stateless route takes the connection as entered (`providerKey`, `baseUrl`, credentials, `entityTypes?`, `fieldMapping?`); the `:id` route uses the stored connection and mapping. Both need the connection access (`INTEGRATION_SOURCE_MANAGE` or `PLATFORM_INTEGRATION_MANAGE`), share the connection test's rate limit and concurrency cap, and join an identical running request.

**A passing connection test does not mean synchronization is valid, and the screens show the two separately.**

### Choosing the API style — and what the validation says when the choice is wrong
A Generic REST source has ONE API style — the communication pattern of the client's REST API (its `connectorSettings.apiStyle`, described as METADATA in `provider-profile/api-styles.ts`; see `INTEGRATION_ENGINE.md`); the sync, the connection test's default, the request preview and the sync contract validation all build it from the same code (`definitionFor` → `buildPageRequest`, read by `profile-response.ts`). The three styles below are the public ones; an identifier a source was stored under before they had neutral names is a legacy alias that is still understood and never shown:

| API style | Request | Answer | Use it for |
|---|---|---|---|
| **Generic REST API** (`ccb_contract`, the default) | `GET {Base URL}?entityType=<type>&pageSize=<n>[&cursor=<c>][&updatedSince=<iso>]` — **nothing is appended to the Base URL** | `{ "records": [{ "id", "updatedAt"?, "parentId"?, "fields": {…} }], "nextCursor", "hasMore" }` | ONE address that takes the entity type as a parameter: a custom API, a serverless / Edge Function, a thin adapter. External identity is the record's `id`; business codes stay in `fields` — a record's business code is its business-code field (`businessCode`, `business_code` …) or, when it sends none, a text `id` of at most 20 characters (docs/SOURCE_DATA_PRESERVATION.md). |
| **Table-Based REST API** (`table_based`) | `GET {Base URL}/<table>?select=*&order=<order>&limit=<n>&offset=<k>[&<updated_at>=gte.<iso>]` — **one address per table** | a bare JSON list of rows | an API that exposes one endpoint per collection and takes the fields, the order and a change filter in the query. External identity is the table's id field (`id`); business codes are separate fields (a `business_code` column is stored as the record's business code). |
| **Custom API Contract** (`contract_and_tables`) | master data: `GET {Base URL}?entityType=<type>&pageSize=<n>[&cursor=<c>][&updatedSince=<iso>]`; the meter inventory: `GET {Base URL}/master_meters?limit=<n>&offset=<k>` and `GET {Base URL}/sub_meters?limit=<n>&offset=<k>` | master data: `{ records, nextCursor, hasMore }`; meters: a bare JSON list | ONE address that serves master data through the contract and the meter inventory as plain lists, with numeric ids throughout (an id or a parent reference that is not a whole number is refused as a problem of that record). |

A single-endpoint system read as a Table-Based REST API has no `/<table>` addresses, so every entity type answers HTTP 404 (or answers its own envelope instead of a list). The validation therefore asks **once more** — for the first entity type that missed, through the same code path and with the connection exactly as entered — the profile's own request (the CCB contract). If that answers in the structure a sync reads, each entity type that missed carries `suggestedApiStyle: "ccb_contract"` and says so, and the wizard offers "Use Generic REST API", which switches the style and keeps the key, its header and the access token as they were validated. At most one extra GET, nothing written, no other style is probed, and a source already on the CCB contract is never probed. Under the Table-Based REST API style a 404 is worded for what that style asks for (the Base URL followed by the table name).

### Entity discovery — which data does the API offer?
A style that serves everything from ONE address (Generic REST API, Custom API Contract) lists the data it offers when that address is asked without an entity type: `GET {Base URL}` answers `{ "status": "ok", "supportedEntities": ["communities", "properties", …] }`. The wizard's API Configuration step asks exactly that (`POST /integration-sources/discover-entities`, `discovery/entity-discovery.service.ts`): ONE GET through the same guarded request primitives as the connection test (SSRF guard, size cap, the style's key header), read by the pure `discovery/entity-discovery.ts`. Whether a style lists its data, and under which field, is the style's own metadata (`ApiStyleSpec.discovery.entitiesField`); a style without it (a table-based API has no single address to ask) is answered `unsupported` without a request.

- **Only what the API lists is offered**, and only what CCB synchronizes (`MappedEntityType`); names the API lists that CCB does not synchronize come back in `other`, sanitized and bounded, never offered. A list in which nothing is importable is a failure (`none_supported`), never an empty success. A `status` that is not `ok` is `not_ready`. Nothing of the answer but those names is returned.
- **Every outcome is a result**: `{ found: true, entities, other }` or `{ found: false, reason, message }` with `reason` one of `unsupported`, `configuration`, `unreachable`, `authentication`, `not_found`, `unexpected_status`, `not_json`, `not_ready`, `no_list`, `none_supported` — each a different thing to fix, said in words.
- **Read-only**: a GET; nothing is stored or applied to a source — the person still chooses what to import. The connection access only, the connection test's rate limit and concurrency cap; a saved source whose edit left a secret blank is asked with the stored secret (same method only, `sourceId`).
- A discovered data type is then configured from the API style's default definition (`GET api-definition-metadata` → `templates[style].definitions[entityType]`); the **sync contract validation** is what proves the configured request returns a page in the structure the sync reads — a reachable Base URL, or a list of names, proves nothing about that.

## Enforcement (server side — the web only mirrors it)

| Where | Rule |
|---|---|
| `POST /integration-sources` (create) | `providerKey` must be a registered, executable profile (400 otherwise); `sourceType` must equal the profile's category when a provider is named (400: The provider "Generic REST API" is for the Property Management System category (source type "pms"), not "crm".); `supportedEntities` ⊆ the profile's entities; `syncDirection` ∈ the profile's directions; `authConfig.authType` ∈ the profile's methods; the field mapping is valid; a source of a non-executable profile cannot be created enabled |
| `PATCH /integration-sources/:id` (update) | the same for what changes; **switching a source ON requires an executable profile**; an existing source of a planned/unknown provider can still be renamed, switched off and deleted, but its **connection (`authConfig`) cannot be replaced** — whether or not the request names an authentication method — because a planned provider cannot be configured |
| manual sync (`POST :id/sync`) | refused (409) when the source's profile cannot run |
| scheduled sync (`SyncSchedulerService`) | a due source whose profile cannot run is skipped — never started |
| retry (`POST sync-executions/:id/retry-failed`) | refused (409) the same way |
| webhook (`POST :id/webhook/:entityType`) | answered with the same uniform 401 as any webhook that cannot be authenticated (no oracle for which sources exist); `processWebhookEvent` refuses again |

The orchestrator is the choke point: `runSync`, `retryFailedRecords` and `processWebhookEvent` each resolve the source's profile first, so no entry point can bypass it.

## The profile-driven adapter

`GenericRestAdapter` reads the request from the profile's entity definition (`profile` on `FetchPageParams`): method, path joined below the Base URL (a Base URL's own query string is kept), constant and logical parameters placed in the query or a POST body, paging (cursor / page-number / offset / none — the next page number or offset travels in the opaque cursor), response selectors, `updatedAt` formats. With no profile it speaks the original contract exactly. SSRF protection is the existing guard (`safeFetch` → `resolveSafeTarget`, pinned IP, no redirects, size cap, certificate validation) — not duplicated and not weakened; `safeFetch` only gained a method and a body.

## Field mapping

Stored as before (a flat `{ external: ccbField }`) **or** entity-scoped: `{ "default": { … }, "entities": { "units": { … } } }` (`field-mapping.ts`). The effective map of an entity type = profile default → source `default` → source `entities.<type>` (later wins per key; `null` removes one). Empty effective map: fields pass through; otherwise only mapped fields are kept — the original behaviour, so every saved mapping reads exactly as before.

## Database

`integration_sources.provider_key`: `ENUM(8 keys)` → `VARCHAR(50) NULL`, validated against the registry; new `profile_version INT NULL`. Migration `1799800000000-ProviderProfileKeyAndVersion` — idempotent, data-preserving (no row is touched, only the column type changes and one nullable column is added), reversible (`down` refuses while a row holds a key outside the original eight, then restores the ENUM and drops `profile_version`). Existing rows: `provider_key` unchanged, `profile_version` NULL = legacy = version 1. The system categories add nothing to the schema: a source's category is its existing `source_type`, and the profile it is bound to is its existing `provider_key`.

## Limitations (honest)

- Salesforce, SAP and Oracle have no connector. They are planned, shown as such, and cannot run.
- The five REST profiles are ONE connector with ONE contract (the system category only classifies): a system that does not speak the CCB contract needs a profile that describes its own API (a new registry entry — no new engine) or a thin adapter in front of it.
- Authentication stays the four implemented methods; OAuth 2.0 is not implemented.
- Outbound / bidirectional sync is not implemented: profiles offer `inbound` only. Sources that saved another direction before keep it (the engine never read it).
- Profiles are defined in code (reviewed, versioned, validated at start-up); they are not editable at run time.
- Sync contract validation reads ONE small page (5 records) per entity type: a structure problem that only shows on a later page or record is not seen by it, and an empty page can prove the page structure but not the record structure.
- A passing connection test and a valid sync contract are independent facts; neither implies the other (the screens show them separately).
- **Migration order.** `1799800000000-ProviderProfileKeyAndVersion` is newer than the still-pending `1799700000000-HybridMeterInventoryAndSync`. Apply them together, in order (an API start with migrations on, or `npm run migration:run`). Never apply the newer one alone while the older is pending: TypeORM would then refuse the older one as "older than a migration already executed".
- `safeFetch` / `safeFetchBytes` (also used by the reading-source fetch) now REJECT a response over their size cap ("The response was too large.") — before, the request was destroyed without ever settling, so a sync of an oversized page hung.
- A saved provider the registry does not know (a key removed from the registry later) is treated like a planned one: it cannot be switched on, synchronized or given a connection, but it can still be renamed, switched off and deleted.
