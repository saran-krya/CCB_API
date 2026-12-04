# Entity codes — one code per entity, no generic business code

**Status (2026-12-04):** code changed and unit-tested; the schema migration is **staged, not applied** (`src/migrations-pending/1800090000000-RemoveGenericBusinessCode.ts`).

Community, Property, Unit, Master Meter and Sub Meter each have exactly one code, in a column and a field of their own. There is no generic `businessCode` / `business_code` on any of the five. (Customers, bill runs, billing cycles, tariffs, invoices, registration requests and inspections are other modules and keep theirs.)

| Entity | Column | Entity / API field | Provider field (`fields.…`) |
|---|---|---|---|
| Community | `communities.code` (column name unchanged) | `communityCode` | `communityCode` |
| Property | `properties.property_code` | `propertyCode` | `propertyCode` |
| Unit | `units.unit_code` | `unitCode` | `unitCode` |
| Master Meter | `master_meters.master_meter_code` | `masterMeterCode` | `masterMeterCode` |
| Sub Meter | `sub_meters.sub_meter_code` | `subMeterCode` | `subMeterCode` |

## What each code is

* **Stored exactly as sent** — case, spaces and punctuation are kept, on create and on every later sync. A sync never substitutes the provider's record id, a serial number, a unit number or another entity's code.
* **Required** for a community and a property (the sync refuses a record without it, naming the field). Optional for a unit (no code is made up; `NULL` when none is sent). A meter whose source sends none gets CCB's own `MMT-…` / `SMT-…` number **in its own code field** — never in a generic one.
* **Unique** per entity (a deleted record keeps its code).

## What reads them

* **Sync / import** — `source-entity-code.ts` (`ENTITY_CODE_SLOT`) names the slot of each entity; `master-data-validation.ts` requires/validates them; `meter-sync.handlers.ts` stores them. A code is an ordinary ownable field (`OWNABLE_FIELDS_BY_ENTITY`): a source writes it only when it is ticked in the ownership rules — nothing is written implicitly.
* **Meter Asset Register** (Master Meter Code, Property Code, Sub Meter Code, Unit Code) — resolved only against `master_meters.master_meter_code`, `properties.property_code`, `sub_meters.sub_meter_code`, `units.unit_code`. No fallback to ids, external ids, unit numbers, serials, aliases or any generic code. An unmatched row is a row-level exception.
* **Reading ingestion** — the meter-key strategy is `sub_meter_code` (was `business_code`); `serial_number`, `m_bus_address` and `alias` are unchanged. A saved `business_code` strategy is read as `sub_meter_code`.
* **External meter master import** — `propertyKey` is `property_code | property_name`, `unitKey` is `unit_number | unit_code`, `additionalIdentifier` is `sub_meter_code | m_bus_address`. A saved `business_code` is read as the entity's own code.
* **Search, sort, lists, forms** — all use the entity's own code (`communityCode`, `propertyCode`, `unitCode`, `masterMeterCode`, `subMeterCode`).

## Field mapping and field ownership (UI → payload → DTO → persistence → reload → sync)

* **Mapping**: provider field on the left, CCB entity field on the right; the only code on the right of an entity is its own. A target of `businessCode` is refused by the API, and so is a bare `code` in a per-entity map (it is not a field the entity may own); a legacy flat or `default` map that says `code` is still read as the community's / property's own code.
* **Ownership**: three states are kept apart end to end — *not set* (no entry for the entity: every ownable field), *none selected* (`[]`: the source writes nothing of that entity) and *selected fields* (exactly those). The web sends `[]`, never a missing entry, for "none".
* **Saved configuration from before** is read through `sync/legacy-field-names.ts`: community/property `code` → `communityCode` / `propertyCode`, `businessCode` dropped, an empty list stays empty. A read never rewrites the row; the staged migration rewrites the stored JSON (and appends the entity's own code to non-empty unit / meter lists, which used to own it implicitly).

## The staged migration — `1800090000000-RemoveGenericBusinessCode`

Requires `1800080000000-EntitySpecificCodes` first. Order:

1. **verify** — refuses the whole migration (listing every problem) if a code column is missing, if a record has a `business_code` but no own code (a duplicate the back-fill skipped), or if a view / trigger / generated column / FK depends on `business_code`.
2. **archive** — creates `retired_business_codes` (unique on table + entity id) and `INSERT IGNORE`s every non-empty `business_code` beside the entity's own code. *This adds a table: it needs approval before it is run.*
3. **re-key readings** — `meter_readings.meter_id` is re-keyed from the sub meter's old `business_code` to its `sub_meter_code` where they differ (each change is logged).
4. **rewrite saved configuration** — `integration_sources.field_mapping` / `ownership_rules`, `reading_sources.mapping_json`, `meter_master_imports.mapping_json`, `meter_master_records.candidates_json` (each rewritten row is logged).
5. **drop** the unique index and the `business_code` column on the five tables.

`down()` re-adds the columns and unique indexes and restores the values from the archive (the archive table is kept); it cannot restore the renamed JSON.

A durable export of every generic code taken before this work: `d:\saran\ccb-business-code-backup-2026-12-04.json`.

## What is deliberately unchanged

* `meterBusinessCode` in the bill-run eligibility response — the name is kept (it is part of the bill-run interface); it now carries the sub meter code.
* Export row keys and labels such as "Master Meter ID".
* The `code` of an integration source, a role, a policy, a LOV entry (different meaning of "code").
