# Development and Phase removed — CCB's hierarchy is Community → Property → Unit

Date: 2026-11-23. Scope: `CCB API` and `CCB_Web`. No database record, column, table or foreign key was deleted.

## 1. What was removed

### API (`CCB API`)
- `src/modules/development/` and `src/modules/phase/`: controllers, services, DTOs, bulk-import code and their specs (`/developments*`, `/phases*`,
  `/developments/import`, `/phases/import` no longer exist and answer 404).
- `PropertyService` / `PropertyModule` / property DTOs: no `phaseId` on create / update / list / detail, no phase filter, no `Phase` import column,
  no phase-vs-community consistency check (`resolvePhase`, `PHASE_COMMUNITY_MISMATCH`). `GET /properties?phaseId=` and a `phaseId` in a body are now
  refused by the global whitelist validation (400) instead of being silently ignored.
- Integration / sync: `MappedEntityType` is `communities | properties | units`; the orchestrator's hierarchy order, parent-field map, hierarchy-service
  map and Property parent resolution (it no longer looks for a synced Phase) are Community → Property → Unit; `PARENT_ENTITY_TYPE`,
  `OWNABLE_FIELDS_BY_ENTITY`, `REQUIRED_FIELDS_BY_ENTITY` lost the two types; the manual conflict-resolution switch lost its two cases.
- Catalogue and permissions code: 12 action codes (`VIEW/CREATE/EDIT/DELETE/IMPORT_DEVELOPMENT|PHASE`, `DEVELOPMENT_STATUS`, `PHASE_STATUS`), the
  two sub-module seed rows and 12 action seed rows, the two IAM resources, 5 error messages, 2 audit module names.
- Specs removed or rewritten: `property-phase-assignment.spec.ts` (deleted), `property-import.spec.ts`, `update-dto-status-gap.spec.ts`,
  `source-only-master-data.guard.spec.ts`, `mock.adapter.spec.ts`, `sync-orchestrator.service.spec.ts` (Development cases became Property cases).

### Web (`CCB_Web`)
- Pages `app/(protected)/developments/**` and `phases/**`; `components/developments/*`; `api/development.api.ts`, `api/phase.api.ts`; the
  query / mutation hooks, endpoint groups, query keys, `PERMISSIONS.DEVELOPMENT|PHASE`, nav code / label / permission-map entries, route rules,
  breadcrumb rows, `REACHED_FROM_COMMUNITY` / `sidebarActivePath` (the sidebar helpers that existed only for these two levels), the unused
  `useCommunityHierarchyPickers` hook, and the i18n keys that only they used.
- Community detail: the Developments tab (tabs are Overview / Properties / Units; a stale `?tab=developments` falls back to Overview).
- Properties list: the Phase filter and Phase column. Property detail: the Phase row and link. Breadcrumbs (`useHierarchyBreadcrumb`) and the master
  meter location (`useMasterMeterLocation`) are `Community > Property`.
- Integration source form / ownership editor / sync records: Developments and Phases are no longer offered as entity types.

## 2. What was kept, and why (nothing is dropped)
- Tables `developments`, `phases` and the nullable `properties.phase_id` column with its foreign key, and every row in them.
- The two entity classes (`modules/development/entities`, `modules/phase/entities`) registered by `HierarchyArchiveModule` (no controllers, no
  providers), and the `Property.phase` mapping, so TypeORM's metadata equals the database. This matters because **`synchronize` is ON by default in
  development** (`resolveDatabaseBehaviour`): removing the mapping would make a dev start drop `properties.phase_id` and its FK.
- The two `entity_type` ENUM columns (`entity_source_mappings`, `sync_record_results`) keep `developments` and `phases` in their original order
  (`PERSISTED_ENTITY_TYPES`); shrinking the ENUM would fail on, or rewrite, rows written while the levels could be synced. The application type
  `MappedEntityType` no longer has them. The web `ENTITY_LABEL` map keeps the two names so old sync history still reads.
- Historical `audit_logs` rows, legacy `role_permissions` rows, and the catalogue rows themselves (made inactive, below).

## 3. Catalogue and permission retirement — migration `1799000000000-RetireDevelopmentAndPhase`
Non-destructive, idempotent, self-verifying (no DELETE / DROP / TRUNCATE / ALTER; every rewritten statement is re-read and compared):
1. `isActive = 0` for the `DEVELOPMENT` / `PHASE` sub-modules and screens (children of COMMUNITY_MANAGEMENT, which stays) and the 12 actions — the
   sidebar, the role permission tree and the Policy editor read only active rows.
2. The 12 codes are stripped from every statement in `policy_statements`, `role_inline_policy_statements`, `user_inline_policy_statements`; a statement
   left empty is soft-deleted (`deleted_at`). On a standard database that is the two statements of the system administrator policy.
3. The `DEVELOPMENT` and `PHASE` IAM resources are soft-deleted, only when no live statement still points at them.

`down()` restores the flags and un-deletes the resources (it cannot restore which statement held which code). The migration runs on the next API start
wherever `DB_MIGRATIONS_RUN` is on (development: yes by default). It has **not** been run against the real local `ccb` database by this change.

## 4. Dependencies checked before removing
- Billing, meter reading, SFTP ingestion, cooling-service agreements, bills and bill runs never read Development or Phase (grep of both code bases;
  the only readers were the two modules, `PropertyService`, the sync orchestrator / controller, the breadcrumb and master-meter-location hooks,
  and the Community / Property pages — all updated).
- Local `ccb` profile (read-only counts, 2026-11-23): `developments` 0 rows, `phases` 0 rows, `properties.phase_id` set on 0 of 68 properties. Other
  environments may differ — which is why the tables and the column stay.
- Real provider contract: `GenericRestAdapter` multiplexes `entityType=<communities|properties|units>` only; a provider that still sends
  `developments` / `phases` records is no longer asked for them (a source's stored `supportedEntities` list may still contain the two names — the
  orchestrator ignores any type outside `HIERARCHY_ORDER`; edit the source to clean the list).

## 5. Dropping the data later (a separate, approved step)
Export `developments`, `phases` and `properties.phase_id` first; then a migration drops `properties.phase_id` (FK first), `phases`, `developments`, and
narrows the two ENUMs; then delete the two entity files, `HierarchyArchiveModule` and `Property.phase`. Re-introducing the levels: run `down()` of the
retirement migration first (the soft-deleted `resources` rows keep their unique `code`).

## 6. How it was verified (2026-11-23)
- API: `tsc` clean; full jest 198 suites / 3,117 tests pass (incl. `development-phase-retirement.spec.ts`, which fails if anything offers the levels
  again, pins the archive mapping and the ENUMs, and tests the migration against an in-memory stand-in).
- Web: vitest 54 files / 651 tests pass; `tsc` shows no new error in source files.
- Throw-away clone of `ccb` (dropped afterwards), API booted in development mode (schema sync ON, migrations ON) with one legacy Development, one Phase,
  one property linked to it and two sync mappings added first: the migration ran, **every legacy row, `properties.phase_id`, its FK and both ENUMs were
  unchanged**, the catalogue flags / statements / resources were retired as described, `/developments*` and `/phases*` answered 404, the property API
  carried no phase, the navigation and IAM resource catalogues offered neither level.
- Browser (Playwright against a throw-away `next dev` and the clone API): Community detail tabs, Properties list (no Phase filter / column), Property
  detail of a property that still has a legacy `phase_id` (no Phase row, no `/phases` request), 404 on the four removed routes, sidebar, and the Policy
  "Choose a resource" list.
