# Integration direct sync

Every integration source is **independent**. Records reach CCB in one of two ways, and neither looks at another source:

| | Company A — master data | Company B — meter data |
|---|---|---|
| Entities | Communities, Properties, Units | Master meters, Sub meters |
| Inside the source | Property → Community, Unit → Property | Sub meter → Master meter |
| Never read from the source | — | a master meter's property, a sub meter's unit or property |

Where a meter **stands** (master meter → property) and what it **serves** (sub meter → unit) are CCB's own decisions, made by **Meter Asset Mapping** (`METER_ASSET_MAPPING.md`) and protected from every sync.

## Ingestion methods

`integration_sources.ingestion_method` — fixed when the source is registered.

- **`api`** (default; every source that existed before): CCB reads the system's REST API, on demand (full / incremental / selected entities), on a schedule, or by webhook. It has a connection, a provider profile, API definitions and a sync contract.
- **`file`**: a person uploads a **CSV or Excel** file of one entity type. No connection, no provider, no schedule; a sync, a preview-sync, a retry-sync and a webhook are all refused for it (409).

Both end in the same engine (`SyncOrchestratorService.processRecord`): source-scoped identity (`entity_source_mappings`), the source's field mapping and ownership rules, required-field and master-data validation, same-source parent resolution, the duplicate probe for meters, the idempotent payload hash, the history (`sync_executions`, `sync_record_results`) and the retry queue (`sync_failed_records`). Repeating a sync or an import never duplicates a record.

## File import

`src/modules/integration/file-import/`

| Route | Permission | |
|---|---|---|
| `GET integration-sources/:id/import/guide/:entityType` | `INTEGRATION_SOURCE_VIEW` | the columns the file is read with, what a new record needs, the limits |
| `POST integration-sources/:id/import/preview` (multipart `file`, `entityType`) | `INTEGRATION_SOURCE_SYNC` | what every row would do; the problem rows by number; **writes nothing** (at most 2,000 rows are evaluated) |
| `POST integration-sources/:id/import` (multipart) | `INTEGRATION_SOURCE_SYNC` | starts the import in the background (202); the run is `sync_executions.trigger_type = 'file_import'` and its progress |

- **The file**: `.csv` (UTF-8 / UTF-16 / Windows-1252, comma / semicolon / tab / pipe detected) or `.xlsx` (first worksheet; inflated under a cap before it is read). 10 MB and 20,000 rows at most; a larger file is refused, never cut. The guard is shared with Meter Asset Mapping (`src/common/files/tabular-file.guard.ts`).
- **Columns**: the first row names them; case, spaces and punctuation do not matter. Conventional names apply where the source states nothing: `id`, `updated_at`, `community_id`, `property_id`, `master_meter_id`. A source names its own in `connector_settings.entities.<type>` (`idField`, `parentIdField`, `aliasField`, `updatedAtField`, `statusField`, `inactiveValues`, `deletedAtField`) — names only. Every other column is a field of the record, under the source's field mapping, exactly as an API's fields are (`snake_case` is also offered as `camelCase`).
- **Rows**: a row is read by the same function a REST answer is (`readRecord`). A row that cannot be applied is a **failed row with its row number** (`Row 14: …`), never dropped, and never stops the rows after it; one that has no id is reported in the run's results; one id twice with different data applies neither row; the same row twice is applied once.
- **A file is a batch, not a full listing**: what it does not contain is never archived.
- **Safe**: one run per source at a time (the sync lock); the audit trail records the file's name and row counts, never a row's content.

## What a sync never writes (CCB-owned)

A sync or an import creates and updates only the fields its source **owns** (`OWNABLE_FIELDS_BY_ENTITY`) — which include the entity's own code (`communityCode`, `propertyCode`, `unitCode`, `masterMeterCode`, `subMeterCode`) as an ordinary ownable field, stored exactly as sent — there is no generic business code ([ENTITY_CODES.md](ENTITY_CODES.md), [SOURCE_DATA_PRESERVATION.md](SOURCE_DATA_PRESERVATION.md)). It never writes a meter's status, property, master meter, unit, installation date, assignments or readings, and never a mapping's approval or verification status. A master meter synced from Company B is created **unplaced** (`property_id` NULL); its sub meters have no property until their master meter is placed.

## Placing a master meter (CCB-owned)

`MeterPlacementService.placeMasterMeterWithin` — used by Meter Asset Mapping inside the transaction that records the mapping:

- only an **unplaced** master meter is placed; one that stands at a property is never moved (Meter Lifecycle does that);
- a property has **one** master meter;
- the master meter's sub meters that have no property stand where it stands from then on;
- the master meter row is locked first (two imports, or two people, queue up); the change is audited with the old and the new property.

`MeterAssignmentService` refuses to put a sub meter whose master meter is unplaced on a unit (or to replace it), so an unplaced meter can never be installed by accident.

## Persisted configuration (migration `1800060000000-IntegrationDirectSync`, staged)

Schema: `integration_sources.ingestion_method`; `sync_executions.trigger_type` + `file_import`; `master_meters.property_id` and `sub_meters.property_id` become nullable.

Obsolete configuration is **archived first** (`integration_direct_sync_archive`), then removed: the tables `integration_source_relationships`, `integration_reference_links`, `integration_plan_runs` (rows and DDL archived); a sub meter's `unitIdPath` / `propertyIdPath` and a master meter's `parentIdPath` in saved definitions; the legacy `parentSourceId` / `parentReference` and a master meter's `parentIdField` in connector settings; field mappings that targeted `propertyRef` / `unitRef`; the reported `propertyRef` / `unitRef` / `propertyMatch` / `unitMatch` kept beside meters and held meters. Provider records, meters, `entity_source_mappings` rows, assignments, mapping history and sync history are **never** touched; valid same-source relationships are untouched.

`down()` restores every archived piece and recreates the dropped tables from the archived DDL; it refuses while a file-fed source, a file-import run or an unplaced meter exists (the older schema cannot represent them). Rehearsed on a throwaway clone: up → verify → up again (no-op) → down (every restored table equal to the original) → up.

The code does not need the migration to run: a definition saved with a retired key still loads (the key is ignored), and the entity changes are applied by the development schema sync. Promote the migration (`Move-Item src\migrations-pending\1800060000000-IntegrationDirectSync.ts src\migrations`) before another environment.
