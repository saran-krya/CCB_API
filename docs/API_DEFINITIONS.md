# API definitions and field rules — any REST API, configured at run time

CCB connects to a client-provided REST API. How that API is called and read is **data a source saves for itself**, edited in the wizard and executed as it stands — not a provider profile, an API style or a branch in the engine. Onboarding a client whose API has a different structure needs no new style, no registry entry, no client-specific code and no deployment, for every REST pattern the vocabulary below can describe.

(`INTEGRATION_ENGINE.md` describes the engine and the three built-in patterns, which are now *templates* — starting points the editor can load. This document describes what a source saves.)

## 1. What is stored, and where

| What | Where | Owner |
|---|---|---|
| **API definitions** — the request and the answer of each entity type | table `integration_source_api_definitions` (one row per source × entity type; `definition` is JSON; `origin`, `definition_version`, `format_version`, audit columns) | the connection (`INTEGRATION_SOURCE_MANAGE` — full access to the integration part — or `PLATFORM_INTEGRATION_MANAGE`) |
| **Field rules** — how a provider's values become CCB's | `integration_sources.field_mapping` → `{ "rules": { "<entityType>": [ … ] } }` beside the rename mapping (no schema change) | the business (`INTEGRATION_SOURCE_MANAGE`) |
| **Authentication** — Base URL and credentials | `integration_sources.auth_config_encrypted` (AES-256-GCM), unchanged | the connection |

Migration: `src/migrations-pending/1800010000000-IntegrationSourceApiDefinitions.ts` (one new table, additive, idempotent, `down()` refuses once it holds data). It is **staged**: nothing converts an existing source — a source is converted only when a person saves it.

## 2. One pipeline

```
load configuration → build request → authenticate → fetch → paginate → parse → map fields → validate → upsert
```

* **Load.** A source with saved definitions runs on a *copy* of its provider profile whose entity list is exactly its definitions (`withSourceDefinitions` → `ProviderProfile.sourceDefinitions`). `definitionFor` returns the saved definition as it stands — no API style and no per-entity connector setting is laid over it. A source with none runs on its provider profile and API style exactly as before (nothing about existing sources changes).
* **The one request builder.** `buildPageRequest` (`adapters/profile-request.ts`) builds every request for the **sync**, the **sync contract validation** and the **request preview**; `previewRequest` shares `identifyingParams` with it. A draft that is not saved yet is previewed, validated and checked against the real system through the same functions (`definitions` in the request).
* **Map.** `fieldMapperFor` (`provider-profile/field-mapper.ts`) composes the rename mapping and the field rules for the sync, a webhook delivery, a preview and the contract validation alike.
* **Authenticate.** Unchanged: `none`, `api_key` (the header is configurable), `bearer`, `basic`, custom non-secret headers of the connection test; credentials never appear in a definition, a preview or a response.

## 3. A definition

A definition **is** the engine's own `ProfileEntityDefinition` — there is no second description of a request for a screen to drift from:

```jsonc
{
  "displayName": "Master meters (Company B)",   // optional: what THIS source calls the entity type on CCB's screens (1–80 plain characters)
  "limits": { "pageSize": 50, "maxPages": 40, "maxRecords": 2000 },   // optional: this entity type's own page size and per-run ceilings
  "method": "GET",                      // GET | POST
  "path": "/master_meters",             // below the Base URL ("" = the Base URL itself); never a query string, never leaves the host
  "staticQuery":   { "select": "*" },   // constant query parameters (never a credential)
  "staticHeaders": { "Accept": "application/json" },   // constant, non-secret headers (names that look like credentials are refused)
  "staticBody":    { "type": "meters" },                // constant JSON body, POST only
  "orderParam": "order",                // the parameter a stated order travels in
  "entityTypeValue": "community",       // what the entity-type parameter carries when the provider spells it its own way
  "params": {
    "entityType":   { "name": "entityType" },                              // the parameter that names the entity type
    "pageSize":     { "name": "limit" },
    "updatedSince": { "name": "updated_at", "format": "iso", "valuePrefix": "gte.", "filtersByField": true }
  },
  "pagination": { "type": "offset", "offsetParam": { "name": "offset" } },   // none | cursor | page | offset
  "response": {
    "recordsPath": "records",           // "" or "$" = the answer itself is the list (a direct array); "$.data.items" is "data.items"
    "idPath": "id", "parentIdPath": "parentId", "fieldsPath": "fields",
    "updatedAtPath": "updatedAt", "updatedAtFormat": "iso",                // iso | epoch_seconds | epoch_ms
    "unitIdPath": "unit_id", "propertyIdPath": "property_id",              // sub-meter hints (reported, never applied)
    "idFormat": "numeric", "keyStyle": "snake_to_camel",
    "statusPath": "status", "inactiveValues": ["inactive"], "deletedAtPath": "deleted_at"
  },
  "recordErrors": "collect"             // abort | collect
}
```

Cursor paging adds `cursorParam`, `nextCursorPath` and `hasMorePath`; page paging `pageParam`, `firstPage`, `hasMorePath` and `totalPagesPath`; offset paging `offsetParam` and `hasMorePath`. Paths are dot paths (`data.items`, `meta.next`, `items.0.id`) — a deliberately tiny language: no wildcards, filters or expressions, and nothing that reaches into the prototype chain. `$` is the root: as the records path it means the answer itself is the list (a direct array) — it is stored as the empty path, so `""`, `"$"` and `"$.records"` / `"records"` are one spelling each of the same thing.

### Per-entity page size, ceilings, page count and name

| Key | Meaning | Bounds |
|---|---|---|
| `limits.pageSize` | the records asked for in one page of THIS entity type — before the source's run setting (`connectorSettings.pageSize`) and the engine's default of 100. Needs `params.pageSize` (the parameter that carries it) | whole number 1–500 |
| `limits.maxPages` | a run that would read more pages of this entity type **stops with an error** (`…more than N pages of <type> (the limit set for this entity type); the run was stopped`) | 1–10 000 (the engine's own ceiling; a definition may state a **lower** one, never a higher one) |
| `limits.maxRecords` | a run that has been sent more records of this entity type than this stops with an error **before the page that crosses it is written**; what earlier pages wrote stays, and the listing is never taken for a complete one (so nothing is archived because it was "missing") | 1–1 000 000 (same rule) |
| `pagination.totalPagesPath` (page paging) | where the answer states how many pages there are; the list ends at the last of them (numbered from `firstPage`). An answer that holds no count falls back to `hasMorePath`, then to a page shorter than the page size; an **empty page always ends the list** | a path |
| `displayName` | what the source calls the entity type on CCB's screens: the editor, the review, the source page's lists and filters ("Master meters (Company B)"). CCB's own name is used where there is none | 1–80 plain characters |

The preview and the sync contract validation state them back: the generated request lists the display name and the limits the definition holds, and the validation says whether the answer states a page count. A **preview** of a sync reads at most 20 pages, and never more than the definition's own ceilings (it says when it stopped).

Validation (`api-definition/api-definition.parser.ts` → `validateEntityDefinition`): every key is on a whitelist (anything else is refused, never stored), every value has its type and size bound, and what remains passes exactly the checks a registered provider profile passes — a path can never leave the Base URL, a parameter name is a name, a paging scheme can end, a selector is a path. A definition is validated again when it is loaded: a stored row that no longer passes is not used (that entity type is then simply not supplied).

## 4. Field rules

A rule fills one CCB field of an entity type (`target`, a field the source may own or report — `OWNABLE_FIELDS_BY_ENTITY` ∪ `CONTEXT_FIELDS_BY_ENTITY`). It reads **a provider field or the first present of several**, at any depth, applies **a pipeline of transformations**, translates through a **value map**, falls back to a **default**, and may be **required** and/or **nullable**; or it is just a **constant**.

| Transformation | |
|---|---|
| `trim`, `lowercase`, `uppercase` | text |
| `string`, `number`, `integer`, `boolean` | type conversion (`boolean` reads true/false, yes/no, y/n, 1/0, on/off) |
| `replace {find, with}`, `prefix {text}`, `suffix {text}`, `substring {start, length?}`, `split {separator, index}`, `join {separator}` | text |
| `date {from: iso \| epoch_seconds \| epoch_ms \| pattern, pattern?, to?: iso \| date}` | date formatting (`pattern` uses `YYYY MM DD HH mm ss` and literal characters; UTC) |

Semantics: a **missing / empty** value → the default, else `required` → the record fails with a sentence naming the field, else the field is simply not set (what CCB holds is never overwritten with a guess); an explicit `null` is accepted as null only when `nullable`. A value-map miss follows `unmapped`: `keep` (default), `default`, `null` or `fail`. A rule's problem fails **that record** (non-retryable, with the reason), never the run. Rules sit beside the rename mapping and win for the field they fill; a source with no rules is mapped exactly as before. The operations are the engine's vocabulary; the fields, the words and the formats are the data of a rule — no client field name or value conversion is in the engine.

The parent a record belongs to — in the SAME source — is part of the definition (`parentIdPath`: a property's community, a unit's property, a sub meter's master meter), resolved by the parent-resolution service. A master meter has no parent, and a sub meter's unit / property are not read: `unitIdPath` / `propertyIdPath` were retired (a definition saved with them still loads; they are ignored). See INTEGRATION_DIRECT_SYNC.md.

## 5. API

| Route | Permission | |
|---|---|---|
| `GET /integration-sources/api-definition-metadata?providerKey=` | `INTEGRATION_SOURCE_MANAGE`, `PLATFORM_INTEGRATION_MANAGE` | the vocabulary (paging kinds, transformations, CCB fields per entity type with required flags, limits) and the **templates** — complete definitions of the built-in patterns, to start from. The screen keeps no list of its own. |
| `GET /integration-sources/:id/api-definitions` | `INTEGRATION_SOURCE_VIEW`, `PLATFORM_INTEGRATION_MANAGE` | `mode: saved` (the source runs on them) or `mode: derived` (it saved none; these are what its provider profile and API style come to, **not saved**) |
| `PUT /integration-sources/:id/api-definitions` | connection access | replaces the whole set; an empty list removes it (the source runs on its provider profile and API style again). Audited by names only. |
| `POST /integration-sources` / `PATCH /integration-sources/:id` | | accept `apiDefinitions` (connection access) and `fieldMapping.rules` (business) in the same request as the source |
| `POST /integration-sources/preview-sync-requests`, `POST …/validate-sync-contract`, `POST …/:id/validate-sync-contract` | | accept `definitions` — a draft is previewed (and refused, with the problem in words) and validated against the real system before it is saved |

A source that is edited with a selection of entity types its saved definitions do not cover is refused.

## 6. The wizard

A new step, **API Definitions**, follows the connection step: load a template (or paste definitions), add or remove entity types, edit the request (method, path, constant query / headers / body), the entity-type, page-size, paging and change-time parameters, and where the answer holds the records, ids, parents, change times and fields; every change is previewed by the API (`Generated request`), and the sample field names of a sync contract validation are offered while typing a path. **Field Mapping & Ownership** gains the **Field rules** editor. Saving a source saves its definitions; a source that is edited without touching its definitions is never converted.

## 7. Configuring the current client with data

`docs/examples/current-client-api-definitions.json` is the client's API written as definitions — master data through `?entityType=communities|properties|units` (cursor paging, `{ records, nextCursor, hasMore }`), the meter inventory at `/master_meters` and `/sub_meters` (direct JSON arrays, limit / offset) — numeric ids throughout. It is **configuration, not code**: paste it into the editor (*Import definitions*), or `PUT` it. Starting from the **Custom API Contract** template gives the same definitions. Nothing in the engine knows this client.

## 8. Limits

* JSON answers only; fields are read from the record (or its `fieldsPath` object).
* Authentication is the four methods above: an API key travels in a **header** (named per source), never in the query string; there is no OAuth flow.
* Pagination kinds: none, cursor, page number, offset. A scheme that needs more (a link header, a time window) cannot be described yet.
* A run never reads without end: the engine's ceilings (10 000 pages and 1 000 000 records of one entity type per run) apply to every source; a definition may only lower them.
* One request per page; a request whose parameters depend on an earlier answer (a join) is not supported.
* Field rules write CCB fields a source may own or report; a rule cannot reach beyond them.
* A synchronization run still reads an *unrecognised stored* API-style identifier as the default pattern (an existing source is never broken by a value a later release no longer accepts); a source with saved definitions does not depend on a style at all.
