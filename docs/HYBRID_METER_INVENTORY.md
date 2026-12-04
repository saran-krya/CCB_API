# Hybrid Meter Inventory and external meter master-data sync

One inventory (`master_meters`, `sub_meters`) holds meters from two origins, and the existing integration framework (`integration_sources`, `entity_source_mappings`, `sync_*`) supplies the external ones. Migration `1799700000000-HybridMeterInventoryAndSync`.

## What an origin means

| Origin | Created by | Notes |
|---|---|---|
| `CCB` | The Register meter form, or a bulk file import | Every meter that existed before this feature. The default. |
| `EXTERNAL` | An integration source's meter sync (`origin_source_id` names the source) | Created in stock. |

Origin says who **created the record**. It never changes who runs the meter: installation, assignment, replacement, readings and billing are the same for both. A CCB meter can be *linked* to a source (a mapping row) and stays `CCB`.

## Tables

```
integration_sources 1─* entity_source_mappings (entity_type: communities | properties | units | master_meters | sub_meters)
                    1─* meter_sync_reviews      (held external meters)
                    1─* master_meters / sub_meters (origin_source_id, EXTERNAL only)
master_meters 1─* sub_meters 1─* meter_assignments (unchanged: the only installation history)
```

- `master_meters` / `sub_meters`: `origin`, `origin_source_id`, `meter_type`, `meter_size`, `communication_type`, `unit_of_measure` (list codes), `technical_details` (JSON). Serial, master / sub meter code, M-Bus, DTU and unit uniqueness are unchanged.
- `entity_source_mappings.external_context`: what a source *reported* about where a meter is. Kept, never applied.
- `sync_record_results`: action `review`, `review_id`.
- `meter_sync_reviews`: one row per external meter held for review; keeps the payload, the candidate CCB meters and the decision.

List values (meter type, size, communication type, unit of measure) are LOV categories `METER_TYPE`, `METER_SIZE`, `METER_COMMUNICATION_TYPE`, `METER_UNIT_OF_MEASURE`, seeded at start and edited under Settings > Lists. The API stores the code and refuses a value that is not on the active list. Manufacturer and model stay free text.

## Sync

Entity types: `master_meters` and `sub_meters`, processed after Community, Property and Unit (`SYNC_ORDER`). A master meter's parent is its property, a sub meter's parent is its master meter (resolved through the source's own mappings; an unsynced parent fails the record as retryable).

Owned fields (what a source may create and update; `OWNABLE_FIELDS_BY_ENTITY`): the meter's own code (`masterMeterCode` / `subMeterCode`: the source's own, stored exactly as sent — CCB's `MMT-` / `SMT-` number only fills a meter whose source sent none; see [ENTITY_CODES.md](ENTITY_CODES.md)), serial number, DTU id (master only), M-Bus address, make, model, meter type, size, communication type, unit of measure, technical details. Everything else is CCB's and the API refuses ownership of it: status, origin, property, master meter, unit, installation date.

Reported fields (kept in `external_context`): `propertyRef`, `unitRef`, `floor`, `installationDate`, `location`. Map them in the source's field mapping to keep them; they are shown on the meter and on the review, never applied.

Full, incremental and selected-entity runs, the webhook, the fingerprint (`sync_hash`, over owned fields plus reported ones), field-ownership conflicts, history and retry all work as for Community, Property and Unit.

### What a sync never does

Install, assign, move, remove or replace a meter, set a status, change a reading or a bill, or delete a meter a source stopped sending. The meter handlers (`meter-sync.handlers.ts`) only create in stock and update owned fields. `MeterAssignmentService` stays the only writer of installations.

### Duplicate detection and review

Before an external meter with no mapping is created, `MeterDuplicateService` looks for CCB meters in both tables: same serial number (compared trimmed, any case), same serial on the other kind of meter, same DTU id, a property that already has a master meter, same M-Bus address (within the property or the master meter). Any match holds the record in `meter_sync_reviews` instead of creating it (`action = review`); the matched meter is not touched.

An administrator then decides (`POST integration-sources/meter-reviews/:id/resolve`, `INTEGRATION_SOURCE_SYNC`):

- `link` maps the source's meter id to a listed CCB meter of the same kind. Nothing on that meter is written by the decision; later syncs update owned fields under the usual rules.
- `create` creates a separate EXTERNAL meter. Refused while a unique identifier is shared (the database would refuse it too).
- `reject` keeps it out; later syncs skip it.

Every decision is audited. Reads (`GET integration-sources/:id/meter-reviews`, `GET integration-sources/meter-reviews/:id`) need `INTEGRATION_SOURCE_VIEW`.

## Inventory API

List filters on `GET meters/master-meters` and `GET meters/sub-meters` (and their exports): `origin`, `meterType`, `manufacturer`, `sourceId`. Responses carry origin, source name, the list values and, on the single-meter read, `sourceMappings`. `GET meters/duplicate-check` is the read-only probe the register form uses. `GET meters/inventory/summary` adds counts by origin. There is no meter delete route.

## One thing to know about real data

The schema allows **one master meter per property** (`UQ_master_meters_property_id`). In the local database every property already has one, so an external master meter for an existing property is always held for review (`property_master`); the usual decision is `link`.

## Applying the migration

It is idempotent and additive; `down()` refuses once any new data exists. It runs with the others when the API starts with `DB_MIGRATIONS_RUN` on, or `npm run migration:run`.
