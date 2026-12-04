# Parent resolution — inside ONE source

A record that is synchronized or imported names its parent by an **external id** — what its own source calls the parent. `ParentResolutionService` (`src/modules/integration/parent-resolution/`) turns that into the CCB record it means. It is the one place a parent is found: preview, create, update, retry, the held-meter path and the file import all come through it, so they cannot decide differently.

## The rule

A parent is looked up **only among the running source's own identity records** (`entity_source_mappings`). Nothing else is consulted — no other source, no administrator-made link, no scope to configure.

| Entity | Parent (same source) | CCB field |
|---|---|---|
| Community | none (root) | — |
| Property | Community | `communityId` |
| Unit | Property | `propertyId` |
| Master meter | **none** | — |
| Sub meter | Master meter | `masterMeterId` |

Company A (communities, properties, units) and Company B (master and sub meters) are independent sources. Company B's sync never asks where a master meter stands or which unit a sub meter serves: those are CCB's own decisions, made afterwards by **Meter Asset Mapping** (`METER_ASSET_MAPPING.md`).

## How a reference is matched

1. the record of **this source** whose external id the reference is, and the record whose **alias** (`external_alias`, the record's second identifier at the same source — its primary key, say) it is;
2. the CCB record the mapping points at must still exist (not soft-deleted);
3. a reference is never matched against a CCB primary key, a name or a code CCB happens to hold.

## What it answers

| Answer | Meaning | Retry helps? |
|---|---|---|
| found | the CCB parent, written into the child's foreign key | — |
| `missing_reference` | the record names no parent at all | no — the data must change |
| `parent_not_synced` | this source has not sent that parent (yet) | yes — when it does |
| `parent_ambiguous` | two different records of this source answer to the id (one record's id is another's alias) | after the ids are made unique |
| `parent_gone` | the mapping exists but the CCB record was deleted | after the parent is synced again |

A failed record is kept in the retry queue (`sync_failed_records`) with the reason; a later run or import of the same source offers it again. Entity types are processed in hierarchy order within a run, so a parent that the same source sends is created before its children.

## What was removed

The earlier relationship scopes (self / selected / automatic), administrator reference links, the cross-connection report, the dependency plan and the plan runs are gone — code, endpoints, screens and tables (migration `1800060000000-IntegrationDirectSync` archives and drops them; see `INTEGRATION_DIRECT_SYNC.md`).
