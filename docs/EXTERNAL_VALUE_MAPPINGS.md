# External value mappings (meter list values)

A meter's **type, size, communication type and unit of measure** are values of CCB's managed lists (Settings > Lists: `METER_TYPE`, `METER_SIZE`, `METER_COMMUNICATION_TYPE`, `METER_UNIT_OF_MEASURE`) and a meter stores the list value's **code**. A provider speaks its own vocabulary (Supabase sends `BTU`, `DN20`, `M-BUS`, `kWh`). This module lets an administrator state, per integration source, what each provider word means — so CCB never guesses a meaning and never adds a list value on its own.

## The root cause this removes

`MeterMasterDataService.normalise` (used by the manual forms and by the sync handlers) accepts a value only if it equals an **active** list value's code or label (any case). `DN20`, `M-BUS` and `kWh` match the seeded labels / codes; `BTU` matches nothing (the seeded Meter type list is `thermal-energy`, `electricity`, `water`, `other`), so the meter's validation threw and the record failed — non-retryably, as a "bad request" — on every sync, with no way for an administrator to say what `BTU` means.

## The rule (`ExternalValueMappingService.resolve`)

For every list field a source sent **and owns** (a source's ownership rules apply first):

1. an **active mapping** for the word wins → the word becomes the mapping's CCB code, which must still be an **active** value of the list (otherwise: `invalid_code`);
2. otherwise a word that already **is** an active list value (code or label, any case) resolves to it — what every integration did before, so existing sources need **no** mapping;
3. anything else is **unresolved**: `unmapped`, or `inactive_mapping` when a mapping exists but is switched off. Nothing is guessed (`BTU` is **not** assumed to be `thermal-energy`), nothing is created, nothing is stored.

An unresolved word fails the **record** with a sentence naming the word (`Meter type "BTU" has no mapping for this source … then retry.`). It is filed in the retry queue as **retryable** (the data is not wrong; a mapping fixes it) and in the administrator's list of unmapped words. Blank values clear the field as before; values that are not text are left to the meter handler.

Applied identically to **master and sub meters** — in a real run (`createNew`, `updateExisting`), in the **preview** (writes nothing), and when an administrator decides a **held meter review** (create / preview).

The original words are preserved: `entity_source_mappings.external_values` keeps what the source last sent (`{"meterType":"BTU","meterSize":"DN20",…}`) beside the canonical codes the meter stores. The change hash is still computed over the words as sent, so a sync that sees no change does no work and no existing integration is re-processed by this change.

## Database

| table / column | purpose |
|---|---|
| `external_value_mappings` | one row per (source, entity type, field, word): `lov_category`, `lov_code`, `is_active`, author. `UNIQUE (source_id, entity_type, field_name, external_value)` — compared by the database, case-insensitive like every CCB lookup. FK → `integration_sources` ON DELETE CASCADE. |
| `external_value_issues` | the administrator's to-do list: one row per unresolved word with a count, the last meter that sent it and the reason. Information only; a row leaves the list when the word becomes resolvable (a mapping is saved, the list gains the value) or is dismissed. |
| `entity_source_mappings.external_values` (json, NULL) | the words as the source sent them. |

Migration: `src/migrations-pending/1799960000000-ExternalValueMappings.ts` — additive, idempotent, `down()` refuses once any of it holds data. (The development schema sync builds the same tables from the entities; the migration is for every database that does not synchronize.)

## API (business scope, `integration-sources/:id/…`)

| route | permission |
|---|---|
| `GET value-mappings` (filters: `entityType`, `fieldName`, `isActive`) | `INTEGRATION_SOURCE_VIEW` |
| `POST value-mappings` `{entityType, fieldName, externalValue, lovCode, lovCategory?, isActive?}` | `INTEGRATION_SOURCE_MANAGE` |
| `PATCH value-mappings/:mappingId` `{lovCode?, isActive?}` | `INTEGRATION_SOURCE_MANAGE` |
| `DELETE value-mappings/:mappingId` | `INTEGRATION_SOURCE_MANAGE` |
| `GET unmapped-values` (filters: `entityType`, `fieldName`) | `INTEGRATION_SOURCE_VIEW` |
| `DELETE unmapped-values/:issueId` (dismiss) | `INTEGRATION_SOURCE_MANAGE` |

Creating or changing a mapping requires the CCB code to be an **existing, active** value of the field's list (a mapping never creates a list value); the word, field and entity type are the mapping's identity and never change. Every change is audited under the integration source. **Retry** is the existing *Retry failed records* (`POST :id/failed-records/retry`, `INTEGRATION_SOURCE_SYNC`) or *Retry one record* (`POST :id/records/retry`); a scheduled incremental sync also steps back to the failed records, so they come in on their own once the mapping exists.

## Example (Supabase `BTU`)

1. A sync fails `mm-1` with `Meter type "BTU" has no mapping …`; `GET unmapped-values` lists `BTU` (Meter type, 1 time).
2. An administrator confirms `BTU` means thermal energy and `POST value-mappings {entityType:"master_meters", fieldName:"meterType", externalValue:"BTU", lovCode:"thermal-energy"}` (repeat for `sub_meters`).
3. *Retry failed records* → the meter is created with `meter_type = thermal-energy`, `external_values.meterType = "BTU"`.
