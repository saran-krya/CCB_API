# Meter asset mapping

A provider's **installation / asset mapping file** (or the same rows posted by its system) says which meter belongs where. CCB resolves those references to its own records, makes the mappings that resolve **uniquely**, and routes everything else to an exception queue for an authorized person. Nothing is guessed.

Screens: **Business Administration → Meter Management → Meter Mapping** (`/business/meters/mapping`; tabs Overview · Mapping Records · Exceptions; the "Import Asset Register" button in its header opens the import page, `/business/meters/mapping/import`). API: `/api/v1/meter-asset-mapping/*`. Code: `src/modules/meter-asset-mapping`.

## What it is built on (nothing duplicated)

| Need | Reused |
|---|---|
| Resolving a register code | the entity's **own code column** (`master_meters.master_meter_code`, `properties.property_code`, `sub_meters.sub_meter_code`, `units.unit_code`), scoped by `entity_source_mappings` — is this record one the provider currently sends? (`MeterAssetResolverService`) |
| Write 1: master meter → property (only when it stands nowhere yet) | `MeterPlacementService.placeMasterMeterWithin`: locks the master meter, refuses a second master meter on a property and a move of a placed one, gives the master meter's sub meters the property, audits it |
| Write 2: sub meter → unit | `MeterAssignmentService.assignWithin` (the former `assign` body, now callable in the caller's transaction): same locks, same rules, same history as mapping a meter by hand — and it refuses a sub meter whose master meter is unplaced |
| Meter replacement | `MeterAssignmentService.replace` (Meter Lifecycle) — history preserved |
| Audit | `audit_logs` via `AuditService`, module `MeterAssetMapping` (business trail) |
| CSV / Excel reading | `reading-ingestion/mapping/payload-parser` (`parseCsv`, `parseXlsx`) |
| Permissions | `METER_VIEW` / `METER_INVENTORY_VIEW` read; `METER_MAPPING` / `METER_INVENTORY_EDIT` change — the codes that map a meter by hand. **No new RBAC code, no seed, no policy migration.** |
| UI | `DataTable`, `KpiTileSection`, `TabBar`, `FormCard`, dialogs, `StatusBadge`, `InlineAlert` |

New: two tables, the matching engine, the services and the screens.

Not reused, on purpose: `meter_master_imports` / `meter_master_records` (the **protected** External Meter Import: it identifies a *device* by serial for reading ingestion — a different question, and it was not touched); `meter_assignment_reviews` (retired, the automatic-assignment history); `sync_failed_records` / `meter_sync_reviews` (they hold *sync* failures, not mapping rows).

## The codes a register is matched against

Both providers send an **entity-specific code** with every record, under `fields`: `communityCode`, `propertyCode`, `unitCode`, `masterMeterCode`, `subMeterCode`. The synchronization stores each exactly as sent (never trimmed, never made of the provider's numeric `records[].id`, which stays the external id in `entity_source_mappings`) and updates it when the provider changes it. A record that carries none gets none: a unit number or a serial number is never a code. A source always owns these codes (no ownership list can leave them out); a source that owns nothing of an entity writes nothing of it.

| Entity | Provider field | CCB column |
|---|---|---|
| Community | `communityCode` | `communities.code` (existing) |
| Property | `propertyCode` | `properties.property_code` (existing; entity field `code`) |
| Unit | `unitCode` | `units.unit_code` (new) |
| Master meter | `masterMeterCode` | `master_meters.master_meter_code` (new) |
| Sub meter | `subMeterCode` | `sub_meters.sub_meter_code` (new) |

The three new columns are `varchar(50) NULL` with a unique index (migration `1800080000000-EntitySpecificCodes`, kept in `src/migrations-pending`: idempotent, fills the code from `business_code` only where it is still empty and unique, drops nothing). A register code is matched against exactly these columns, among the records the provider of that kind currently sends; the CCB id, unit number, serial number, `business_code` and the provider's record id are never compared. A meter registered in CCB itself, or synced from a provider that sends no code, gets CCB's own `MMT-` / `SMT-` number in its own code field at creation, so every meter can be named in a register. (The generic `business_code` column was removed afterwards — [ENTITY_CODES.md](ENTITY_CODES.md); the register has only ever matched the four entity codes.)

## Where this sits in the direct-sync architecture

The meter provider (Company B) and the master-data provider (Company A) are independent sources (`INTEGRATION_DIRECT_SYNC.md`). A synced master meter has **no property** (`master_meters.property_id` is nullable; unique: one master meter per property) and a synced sub meter has no property and no unit — a sync never reads or writes where a meter stands. This workflow is where CCB decides it:

- **Master meter → property** is *written* (`MeterPlacementService`), but only for a master meter that stands nowhere yet. A row that names the property it already stands at **confirms** it (`ALREADY_MAPPED`, verified); a row that names another property is **INVALID** — an import never moves a master meter (Meter Lifecycle does). A property that already has another master meter is a `DUPLICATE` (`property_has_other_master_meter`). Placing a master meter gives its sub meters the property.
- **Sub meter → unit** is *written* (an `meter_assignments` row), and needs the sub meter's master meter to be placed — at the unit's property. Every asset-register row names the master meter and its property as well, so a row places (or confirms) the master meter itself; the engine keeps the `master_meter_not_placed` safeguard, which a complete row cannot reach.
- **Sub meter → master meter** is the meter provider's own relationship (same source). A row has to **agree** with it (`INVALID` otherwise); it is never rewritten.

The rows of a file may come in any order and none depends on another: every row is one complete mapping, so it carries the placement its sub meter needs. One mapping can place a master meter **and** map its sub meter in one transaction (one record, one audit entry); the repeated master-meter + property of its sibling rows are idempotent (the master meter is placed once, the later rows confirm it). The engine's second pass (`withPlacements`, which judged a sub-meter-only row against the placements other rows were about to make) is kept but no longer reached.

## The asset register file (Excel, CSV or posted records)

Exactly **four columns**, and one row is one **complete** mapping:

| Master Meter Code | Property Code | Sub Meter Code | Unit Code |
|---|---|---|---|
| MM-018 | PROP-010 | SM-005 | UNIT-100 |
| MM-018 | PROP-010 | SM-006 | UNIT-101 |
| MM-018 | PROP-010 | SM-009 | UNIT-104 |
| MM-018 | PROP-010 | SM-003 | UNIT-106 |

- Every row carries all four values. The repeated master meter and property are intentional — each row is one mapping record. There are no master-meter rows and sub-meter rows with empty cells, and **no `Parent Master Meter ID` column**: the sub meter → master meter relationship is the meter provider's own, read from the synchronized records and only **validated** against the master meter on the row.
- The codes are the providers' own entity codes, never CCB ids. A code is looked up in the code column of its own table (see above) — master meter and sub meter among the records the meter provider currently sends, property and unit among the master-data provider's — without regard to case. Nothing else is consulted: not a CCB primary key, a meter's business code or serial number, a unit number, a name, or the id the provider gives the record.
- Validation is per row, with a message that names the column; the other rows still import, and an invalid row becomes an open exception exactly as before:
  - a missing value → `INVALID` (`INCOMPLETE_ROW`: "Property Code is missing. Every row needs all four: Master Meter Code, Property Code, Sub Meter Code, Unit Code."); a malformed code → `INVALID` (`INVALID_IDENTIFIER`, naming the column);
  - a code that matches no synchronized record → `UNMATCHED`; one that matches more than one → `AMBIGUOUS`;
  - a sub meter whose provider-assigned master meter is not the one on the row → `INVALID` (`SUB_MASTER_MISMATCH`);
  - the same master meter on two properties, or a sub meter on two units, or a unit with two sub meters → `DUPLICATE` (conflicting rows; every row of the conflict is flagged); an identical repeated row is **one** mapping, reported as a repeat ("also row N");
  - an existing mapping is never overwritten: identical → `ALREADY_MAPPED`; a sub meter already on another unit or a unit already measured by another meter → `DUPLICATE`; a master meter already at another property → `INVALID` (Meter Lifecycle moves meters).
- The file needs a column for each of the four (matched by name, case and spacing aside; the web page asks the person to choose the column when a name is not recognised, and an API upload that states no `fieldMapping` is read by the template's names or the logical field names). A file that lacks one is refused as a whole with a message that names it. A row stored by an earlier import that lacks a value is judged by the same rule when it is retried.
- The template (Download Template) is an Excel workbook with **one sheet**, "Asset Register": the four column names (bold, frozen so they stay in view, with a filter over the table) and the four sample rows above, in columns sized to fit and formatted as text so a code such as `00123` stays as typed. The sample codes are illustrations, not identifiers of real records — replace them (a code resolves only when a provider's synchronized record carries it). Excel files are read from their first sheet, which here is the only one.

## Outcomes (one vocabulary, one place: `meter-asset-mapping.rules.ts`)

`MATCHED` · `UNMATCHED` · `AMBIGUOUS` · `INVALID` · `DUPLICATE` · `ALREADY_MAPPED` · `REVIEW_REQUIRED`. Order of the checks: references that do not resolve (ambiguity first) → hierarchy → conflicts → what is left to write.

- A reference matches by the entity's own code only — never serial number, unit number, floor, address, make/model, any generic code, the provider's record id or text similarity — and a CCB primary key is never read as a reference.
- `DUPLICATE`: the row repeats/contradicts another row of the file (a sub meter with two units, a unit with two sub meters, a master meter with two properties …, judged on the **resolved records**, so one property named by its code in one row and its alias in another is not a conflict), or contradicts a mapping CCB already holds (sub meter on another unit; unit measured by another meter — both point at Meter Lifecycle). It is never moved.
- `REVIEW_REQUIRED`: valid, but waits for a person — the import was run with *Hold the matched mappings for approval*, or a person resolved a reference by hand.
- An identical repeated row is **one** mapping (counted, never a second record).

## Flow

1. **Import** (CSV/XLSX multipart, or JSON records): providers (meter / master data), the provider's column names for the five logical fields (`masterMeterReference`, `propertyReference`, `subMeterReference`, `unitReference`, `mappingReference` — configured, never assumed; the last mapping used is remembered), apply mode.
2. **Preview** (`dryRun`): reads, matches, reports every row's reason, writes nothing. The screen offers the import only after a preview of exactly these inputs.
3. **Import**: each mapping that matched is made **in its own transaction** — the assignment, the mapping record and its audit entry commit together or not at all. A refusal under the assignment service's lock, or a failure, leaves nothing behind and the row becomes an open exception that says why. Per-row isolation is what makes a partly invalid file safe.
4. **Exceptions** (record dialog): *Resolve a reference* (choose the existing record from the API's own search; the mapping then waits for approval), *Retry matching* (after master data was corrected; a mapping that now fits is made automatically unless a person's choice, a conflict inside the file, or review mode says it needs approval), *Approve* (re-evaluated first), *Reject* (reason required; stands while the row is unchanged). A mapping that holds cannot be rejected here — Meter Lifecycle's controlled workflow does that.

Idempotent by construction: `meter_mapping_records` is the **current state** of (meter provider, record key); the key is the provider's mapping id, else the four references. Unchanged rows that were made (or refused by a person) are left alone; open rows are re-evaluated; changed rows are re-evaluated and a person's earlier decision/choice, which was about the old row, is dropped.

Provider sync cannot overwrite a mapping: `SubMeterSyncHandler.update` writes only the provider-owned fields (proved with the real handler against a real database).

Decisions that cross each other cannot overwrite one another: every write to an existing record is a **compare-and-set on the status the writer read** (`saveRecordIfStatus`) — a new record is inserted (its unique key is the guard), an existing one is updated only while its status is still what the writer loaded. A person who approves a mapping while an import is working on the same record, or two people deciding at once, never have a stale copy saved over the decision made first: the later writer gets a 409 ("changed by someone else"), and an assignment it had already made for the record is rolled back with the refused write (the assignment is written first, the record second, in one transaction). An import that meets such a record leaves it as the person left it and counts it under "could not be saved".

### The Import Asset Register screen (web)

The screen asks for nothing but the file. The API still takes a meter provider and a master-data provider on every import (they are part of an import's identity, its records and its audit entry, and a reference is only ever looked up inside its own source), so the **web works the pair out** and never asks for it:

- the candidates are the meter providers and master-data providers that are switched on (every one there is when none is); each pair is previewed with the existing dry run, which resolves the file's identifiers against the records already synchronized from that pair (`entity_source_mappings`), and the pair whose records name the most of the file's mappings is kept (a tie goes to the pair the last import used, then to the order of the list). The usual case — one provider of each kind — is one request, and the search stops at the first pair that finds a record for every mapping;
- the import then runs against exactly the pair that was previewed. Nothing in the API, the matching rules, the validation, the source isolation or the audit changed; a file whose identifiers belong to several providers is still one import against one pair, the rest coming back Unmatched;
- **Download Template** sits in the header of the Asset register card, next to the upload. It gives an Excel workbook (built in the browser, `lib/utils/xlsx-workbook.util.ts`) with one sheet: the four columns the file must contain — `Master Meter Code`, `Property Code`, `Sub Meter Code`, `Unit Code`, in that order — then four sample rows (one master meter with its sub meters). The header row is bold, frozen and filtered; the columns are sized to fit and formatted as text. The page tells the person to replace the sample rows before uploading. There is no `Parent Master Meter ID` column (see "The asset register file");
- **Preview** is offered as soon as a file has been read and all four columns were found (it does not wait for the providers); its table shows the four columns and each row's validation outcome and reason, and the result cards count Matched · Unmatched · Invalid · Duplicate · Ambiguous. **Import and map** stays off until a successful preview of exactly what is on screen that named at least one mapping.

## Tables (migration `1800050000000-MeterAssetMapping`, staged in `src/migrations-pending`)

- `meter_mapping_imports` — one row per real run: providers, channel, file name + SHA-256, field mapping used, apply mode, summary, who, when. A preview writes nothing.
- `meter_mapping_records` — one row per mapping and the **exception queue** (an open record *is* an exception): references as sent, resolved CCB ids (real foreign keys), outcome, status (`pending_review` / `mapped` / `rejected`), method (`provider_import` / `api` / `manual_resolution`), findings (stable code + sentence), a person's choices, verification, the last decision (who / when / why), a pointer to the assignment. `UNIQUE (meter_source_id, record_key)`.

Constraint names are `FK_mapr_*` / `FK_mapi_*`: MySQL keeps FK names unique per **database** and the shorter `FK_mmr_*` / `FK_mmi_*` belong to External Meter Import (the first draft collided and the dev schema sync silently skipped two keys — found by reading the real database back).

The migration is additive, idempotent (a database where the entities already built the tables ends identical) and `down()` refuses while any row exists. It is **not** in `src/migrations`: promote it before another environment (`Move-Item … src\migrations`). The developer database already has both tables from the dev schema sync.

## Files

Nothing about a provider's export format is assumed, and nothing about the file is trusted (the guard is `src/common/files/tabular-file.guard.ts`, shared with the integration **File import** — `meter-asset-mapping.file-guard.ts` only re-exports it — and `…parser.ts`):

- **CSV**: the encoding (UTF-8; UTF-16 with a byte-order mark, which is what Excel's "Unicode Text" writes; else Windows-1252) and the delimiter (comma, semicolon, tab or pipe — the one the header line uses most outside quotes) are detected. The column names are the first row.
- **Excel**: the first worksheet, column names in its first row. The workbook is a zip archive the reader inflates in memory, so before the reader sees it **every part is inflated under a 50 MB cumulative cap** — the sizes an archive declares are not believed, only the bytes that really come out (a bomb that lies about its size, or parts that all point at the same bytes, is refused like an honest one). Damaged, password-protected, zip64 and over-500-part archives are refused with a reason. The existing Community / Property / Unit and External Meter imports do not have this guard.
- A file whose extension and content disagree (a zip under a `.csv` name, a text file named `.xlsx`), an unknown extension, an empty file and a header without rows are refused, each with its own sentence.

## Limits

5,000 rows and 5 MB per import (a larger file is refused, never cut); identifiers ≤ 150 characters, no control characters (a longer one is an `INVALID` row, stored clipped with its reason). Measured on the developer machine: **about 25–45 ms per mapping made** (2,000 rows: 51 s in the last run, 60–94 s in earlier ones while other work shared the machine; each mapping in its own transaction), so a 5,000-row file of new mappings takes two to four minutes; an unchanged re-import of 2,000 rows: 0.25–0.7 s. The previews list at most 1,000 rows (problems first); the counts cover every row. One import per meter provider at a time (per process).

## Verification (all against throwaway databases, dropped afterwards)

- `meter-asset-mapping.rules.spec.ts` — the matching engine (pure).
- `meter-asset-mapping.field-mapping.spec.ts` — the field mapping, the file and the posted records (parser).
- `meter-asset-mapping.controller-permission.spec.ts` — every route, real `@Permission` metadata and the real guard (a route added without being classified fails it).
- `meter-asset-mapping.db.spec.ts` — real MySQL, real services, the real assignment service and sync handler: the 20 mandatory scenarios, the exception workflow, the reads, and the migration (built from scratch, schema compared with what the entities build, idempotent, `down()` refusal) — skipped unless `ASSETMAP_E2E_DATABASE` names a `ccb_e2e_*` database; run through `D:\saran\ccb-meter-asset-mapping-2026-12-03\run-db-spec.cjs` (clone the schema, run, drop).
- `D:\saran\ccb-meter-asset-mapping-2026-12-03\run-http-e2e.cjs` — the real API process (`src/main.ts`) on a clone with rows, real logins (a BUSINESS_ADMIN and a person who may not map meters): module wiring, 401/403 on every route, multipart upload, DTO validation, the whole import → exception → approve flow, the existing assignment history, the audit trail.
- Web (vitest): `lib/utils/meter-asset-mapping.util.test.ts`, `components/meters/mapping/MappingRecordDialog.test.ts` and `MappingImport.test.ts` (jsdom renders of the real components), the navigation tests.

## External dependencies / not built

- **Pulling the mapping file from a provider's REST endpoint** is not wired: there is no "mapping" entity in the provider profiles. The engine takes rows from any source — the posted-records channel (`POST /imports/records`) uses it today.
- A master meter no longer waits for its property: it is created unplaced by the meter provider's sync and placed here (see above). A sub meter waits only for its master meter **of the same source**.
- Commissioning (opening reading) is not part of the file: a mapped meter is *not commissioned* until someone records it in Meter Lifecycle. The assignment starts today.
- Integration Monitoring's unified exception queue does not list mapping exceptions (they have their own tab).
