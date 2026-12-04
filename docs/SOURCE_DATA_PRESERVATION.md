# Third-party source data: preservation and synchronization rules

Scope: the five entities a source can supply — **Community, Property, Unit, Master Meter, Sub Meter** — through every way a record can arrive (initial, subsequent, scheduled and manual sync, retry, file import, webhook).

## The rule

CCB keeps what a source sent **exactly as received**. It does not generate, trim, re-case, truncate, round (beyond a column's own precision), rename, default or "tidy" a source value, and it does not derive one source field from another. Where CCB cannot represent a value exactly, it **says so** (in the history of the record) and keeps the original beside the CCB record. It never guesses.

## Source fields versus CCB's own fields

| Source data (kept as received) | CCB's own data (never taken from a source) |
|---|---|
| source business code (`businessCode`, or the text id the source gives the record → the record's `business_code`), code / unit number, the external id on the mapping (the source's own primary key, kept as text) | primary keys; CCB's generated business code `COM-` / `PRP-` / `UNT-` / `MMT-` / `SMT-` — **only for a record whose source sent none** |
| names, descriptions, address, contact fields | audit timestamps and users |
| categories, statuses, dates, numbers | CCB operational status, installation date |
| meter serial number, DTU id, M-Bus address, make, model, technical details | sub-meter → unit **assignment**, master meter → property **placement** |
| parent references (`parentExternalId`) | sync status, review state, `last_seen_at`, hash |

The two sets are separate columns / tables. A source record can never write a CCB-only field (the allowed-field filter and the source's ownership rules decide what a source may write).

## Where the source's data lives

1. **The CCB record** — the source-owned columns, in the shape the column can hold.
2. **`entity_source_mappings`** — the identity registry (source, external id, `external_alias`, `external_parent_id`, hash, status) **and, since migration `1800070000000`, `source_record`: the record exactly as the source last sent it** (every attribute, under the source's own names, including those CCB has no column for; when the source nests the attributes under a `fields` object — the Generic REST contract — the WHOLE record: its own `id`, `updatedAt` and `parentId` beside the original `fields`). It is never applied to a CCB record, never edited by CCB and never part of the sync hash.
3. **`sync_record_results`** — one row per record per run; its message carries the notes below.

Identity is the stable external id plus the source (`UNIQUE (source, external_id, entity_type)` and `UNIQUE (entity_type, entity_id, source)`). A record is **never matched on a name or description alone**; an ambiguous or missing identifier is reported, not guessed.

> **Superseded (2026-12-04) — the generic business code is gone.** Wherever this page says `businessCode` / `business_code` for a community, property, unit, master meter or sub meter, read the entity's OWN code instead: `communityCode`, `propertyCode`, `unitCode`, `masterMeterCode`, `subMeterCode`, stored exactly as sent and found ONLY in `fields.<thatName>` — never in the record id, a business-code attribute under another spelling or a generic code. The implicit ownership described under *Business code* no longer exists: a code is an ordinary ownable field. See [ENTITY_CODES.md](ENTITY_CODES.md).

## The source's primary key, its code and its parent (the numeric-id contract)

A provider that answers with `{ "id": 1, "updatedAt": "2026-11-30T10:35:04.702942Z", "parentId": 10, "fields": { "masterMeterCode": "MM-RIV-001", "serialNumber": "MASTER-RIV-2026-001", "dtuId": "DTU-RIV-001", "status": "ACTIVE" } }` is read like this, for **all five entities** — one parser (`readRecord`) serves a run, a webhook delivery, a retry, a preview and the contract validation:

| The record says | CCB does |
|---|---|
| `id` — the provider's own primary key | It is the record's **external identity**: kept as text (`String(id)`) in `entity_source_mappings.external_id` — the column and the `UNIQUE (source, external_id, entity_type)` key CCB already uses — so `7` and `"7"` are one identity. It is never the business code and never a CCB key; CCB's primary keys are not touched. |
| `fields.masterMeterCode` (an entity's own code field) | The record's own code, stored exactly as sent (see *Business code* below — superseded: the entity's own code). A whole-number `id` is never taken for a code. |
| `parentId` — the **parent's** primary key at the provider | Kept as text in `external_parent_id`, then resolved through the **same source's** identity rows of the parent's type (Property → Community, Unit → Property, Sub meter → Master meter): `external_id = String(parentId)`. The mapped CCB record's own id is what is written to the foreign key (`community_id` / `property_id` / `master_meter_id`); the provider's number is never written to a CCB key. A parent that is not synchronized yet, or whose CCB record was deleted, is reported on the child (never guessed, never another parent); a property found by its natural key under a different community is refused (the same-community rule). A master meter's `parentId` is kept but never applied: a sync does not place a meter. |
| `updatedAt` | `external_updated_at` (milliseconds — the precision of a date value) and the base of the incremental window. The text as sent, microseconds included, is in `source_record`. |
| the whole record | `source_record`, as sent: `id`, `updatedAt`, `parentId` and the original `fields`. |

Parents are synchronized before their children (Community → Property → Unit → Master meter → Sub meter), and an id is only ever compared as text, so cursor paging and incremental runs cannot mix a provider's id with a CCB id.

**Changing the identity of a source that was already synchronized is a decision, not something a sync does.** A source that was synchronized under business-code identities (`external_id = 'MM-RIV-001'`) and then starts to send numeric ids sends records the engine cannot match to those rows — it never rewrites an external id. Each numeric record is refused with a named reason (the record it matches by its natural key is already linked to this source under another id) or, for a meter, held for review; the old rows become `missing` only after a complete listing, and the lifecycle safety limit stops a mass archive. Moving such a source to numeric ids (a re-key of its identity rows, or a new source) has to be done on purpose.

## What the write path does

* **Text** is stored as sent: spaces, case, `""` and whitespace-only text are kept. A number that arrives for a text field is the text of that number.
* **NULL / "" / 0 / false / missing** stay different. A blank cell of a non-text field (number, category, yes/no) is "no value" (NULL); text keeps `""`.
* **A field the source did not send** is not given a value: a new community is written with `country = NULL` (not the database default `'UAE'`). Where the column is NOT NULL (property type and floors, unit balcony and parking) CCB's default has to stand in — the history of the created record names the fields.
* **Business code** (`business_code`, on all five entities): the source's own code, stored exactly as sent — `MM-RIV-001` stays `MM-RIV-001`, never `MMT-000122` or `MMT-000126` — on create and on every later change. It is found in ONE place (`sync/source-business-code.ts`), used alike by a run, a webhook delivery, a retry and a preview, in this order: (1) a `businessCode` the field mapping or a field rule produced; (2) the record's own business-code attribute under any spelling (`businessCode`, `business_code`, `BusinessCode`, `business-code` …), even when a mapping keeps only the fields it names; (3) the record's **text id** — a source that identifies its records by a code sends that code as the id (`MM-RIV-001`, `AZR`). A whole-number id is a database key and is never taken for a code, and neither is the id of an uploaded file row (a file has a `business_code` column of its own; blank there means none). CCB's generated code (`COM-` / `PRP-` / `UNT-` / `MMT-` / `SMT-`) only fills a record for which none of the three gives a code. The source owns the code **implicitly** for every entity it writes: a saved ownership list never has to name it (the editor cannot offer it) and cannot leave it out; an empty list still owns nothing. A code already held by another record is refused with a named conflict (deleted records keep theirs). The column holds 20 characters, so a longer code is refused with the field named, never cut; a text *id* longer than that is not cut either — CCB's own code stands in and the history of the record says so (a UUID or an ObjectId, which was never meant as a code, is not worth a note). Records synchronized earlier get the source's code on the next **full** sync (an incremental run only re-reads what changed at the source). Only the sync can set it — the HTTP request DTOs do not declare it.
* **Code of a community or property** (`code`, required and unique, beside the business code): a provider that identifies its records by ONE business code and sends no `code` (`fields: { name, businessCode: "PRP-000024" }`) used to have every such record refused with "Missing required field(s) for properties: code" — so no identity row was ever made for the property, and its units reported *"Parent properties (external id "24") was not found among the properties of …"* although the unit's `parentId` and the property's `id` matched. Now a community or property that carries a business code and **no** code (absent, `null` or blank — the same test as the required-field check) is **created** with that business code, exactly as sent, as its `code`, and the history of the record says so (*"The source sent no code for this property: its business code "PRP-000024" is used as the property code, because the code cannot be empty."*). A `code` the source sends is never replaced; a record with neither value is still refused with the field named (and its units still wait for it, retryable); an update never writes the stand-in; units and meters have no `code` and are untouched. It is decided in ONE place (`codeFromBusinessCode`, `sync/source-business-code.ts`), called by both the write path and the preview, so they agree. A source that wants a different code sends `code`, or points a field of its own at it in the mapping editor / a field rule.
* **A missing field never clears a value**; a field sent as `null` does (where the column allows it).
* **Unknown attributes** are not discarded: they stay in `source_record`.
* **Second identifier** (`aliasExternalId`) is kept exactly as sent (no trimming).
* **Meters**: serial number, DTU id, M-Bus address, make and model are stored as sent. A whitespace-only identifier is "no value" (it cannot be an identifier and would collide on its unique index). Two serial numbers that differ only by case or whitespace are still the *same meter* for duplicate detection (the database computes the comparison key), so what is stored is the display value.
* **Parents**: a record whose parent is missing is reported (failed with the reason) and is never attached to another parent. A sub-meter's unit assignment is separate and is never made by a sync.
* **Re-sync**: identify by external identity → compare → write only the supplied, source-owned fields that changed → keep CCB-only fields → record failures. An unchanged record writes nothing, but its `source_record` is refreshed when the source changed something CCB does not store (an attribute CCB has no column for, the record's `updatedAt` to the microsecond, its `parentId`).

## Stale links: a CCB record that was deleted (repaired automatically)

An identity row (`entity_source_mappings`) says "this external record is CCB record N". If N is later deleted (every business table soft-deletes: a record counts as existing only while `deleted_at IS NULL`), the row is **stale**. A link is verified **before it is used**:

1. The engine checks that the linked CCB record exists (community, property, unit: `ParentResolutionService.liveRecordExists`; master / sub meter: the meter handler's `exists`). A valid link is used exactly as before — nothing about it changes.
2. A stale link is **never** skipped as "unchanged", never updated (there is nothing to update) and never failed on. The record is treated as not yet in CCB and goes through the **ordinary create workflow**: its parent is resolved first (Community → Property → Unit, Master meter → Sub meter, so a stale parent is repaired before its children), a record CCB already holds is linked (adoption), a meter that looks like another meter is held for review, and the source's values are written exactly as sent.
3. **The same mapping row** is then pointed at the new CCB record (`entity_id` updated; same id, same source, same external id, alias kept; `missing_since` / `review_reason` cleared). No second mapping row is inserted and no second CCB record is made. The history of the record says: *"The link to CCB record #N was stale (that record no longer exists): the record was created again and the link now points at it."*
4. A record the source says is deleted / inactive is not created again (it is skipped as "Not created"), and the mapping is left as it is.
5. **Retry** is the same path: a record that failed while waiting for its stale parent (`parent_gone`, retryable) works on the next run, once the parent has been repaired.
6. **Incremental runs**: while a source holds a stale link that is still marked present, that entity type is read **in full** (`ParentResolutionService.hasStaleLinks`; an incremental window would never offer a record the source has not changed). Once repaired, the window applies again.
7. **Records the source no longer offers** (`reconcileMissing`): a stale link to a record the source no longer lists is only marked `missing` (quietly; the row is kept) and is left out of the safety-limit arithmetic, so phantom links can neither suppress the archiving of real records nor be counted again by every run.
8. **Preview** plans such a record as *create* with the reason "no longer exists: it would be created again and the link repaired", and writes nothing.

Never done: the whole mapping table (or any valid row) is never deleted or reset; external ids are never changed; no business code is generated for a record that carried one (a source's code is stored as sent).

Limits: a soft-deleted record still **holds** its unique codes (community / property code, unit number within a property, business code). Creating the record again with the same code is refused with a named *natural key conflict* (reported on the record; a person has to restore the deleted record or free the code) — it is not worked around. And while a stale link is permanently unrepairable, that entity type is read in full on every incremental run.

## Representation limits (reported, never hidden)

A value that cannot be stored exactly is **stored as the nearest representation CCB's column can hold, a note is written to the record's history, and the original is in `source_record`**:

| Case | What CCB does |
|---|---|
| a decimal with more places than the column (`unitSize` keeps 2) | rounded to the column's places; note `"unitSize 12.345 is stored as 12.35 (the column keeps 2 decimal places); the value sent is kept in the source record."` |
| a category word in another case (`Residential`) | stored as CCB's category code `residential` (CCB's lists are lower case); note names both |
| a value longer than the column, an out-of-range number, a wrong type, a bad e-mail | **refused** with the field named — never cut off, never replaced |
| NOT NULL column the source did not supply | CCB's default stands in; note names the field(s) |
| `code` of a community / property the source did not send, but whose business code it did | the business code, as sent, stands in as the `code`; note names both; with neither value the record is refused |

Known limits that remain:

* **Numeric precision beyond IEEE double**: JSON is parsed by `JSON.parse`; a number with more than ~15–17 significant digits cannot be recovered exactly by any consumer of the response. Send such values as strings.
* **Case / whitespace on unique columns**: the MySQL collation treats some values as equal (case); two source codes differing only by case cannot both be stored in a unique column.
* **Meter master import (`meter-master-import`)** is a protected, separate feature with its own serial comparison (`canonicalSerial`); it was not changed. It does not store serials differently from the sync, but it *matches* on the canonical form.
* **Manual registration forms** still store a serial in canonical form (they are CCB-authored, not source data).
* **Business code taken from the id**: a text id that fits the 20-character column is stored as the business code, so a source whose text ids are opaque keys rather than codes has them stored as business codes. Send the real code as `businessCode` (or `business_code`) to override it — an attribute always wins over the id. The ownership editor does not list `businessCode` and does not need to (see above); a source that sends its code under a name of its own points that field at `businessCode` in the mapping editor, which offers it (the API accepts it as a mapping or a field-rule target).
* **Records synchronized before migration `1800070000000`** have no `source_record` until the source next answers for them.
* **A `source_record` kept while only the `fields` were stored** has the attributes at its top level; the source's next answer for the record keeps it as the whole record (`id`, `updatedAt`, `parentId` and `fields`) — bookkeeping only, the CCB record is not touched.
* **An id beyond 2^53** in a JSON number loses precision when the response is parsed (see above): a provider whose primary keys can grow that large sends them as text.

## Verifying a CCB record against its source

`node scripts/ops/verify-source-data-integrity.cjs` (read-only: `SELECT` only on a read-only session, local database only, never calls a source, prints no credential, corrects nothing) reports, per source and entity type: identity rows whose CCB record is gone (stale links — the next sync of that source repairs them, see above), source-created meters with no identity row, duplicate external ids / aliases, children whose parent identity exists in no source, children standing under a different parent than the one the source names, meters without a serial number, identity rows with no kept source record yet, kept records whose own `id` or `parentId` is not the identity row's external id or external parent id (to *review*), and name / code / unit number text that the source sent and CCB stores differently (to *review* — a field or value mapping may change it on purpose). Comparing against the live source itself requires running a sync (a **preview** run reports what *would* change without writing).
