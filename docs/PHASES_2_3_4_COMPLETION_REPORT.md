# CCB Platform — Completion Report: Phases 2, 3 and 4

**Date:** 2026-11-16 · **Repos:** `CCB API` (HEAD `7ec76255` + this session's changes), `CCB_Web` (HEAD `5920ae6` + one line)
**Roadmap phases covered:** 2 Integration Sync Engine · 3 Cooling Service Lifecycle & Billing Eligibility · 4 Client Data Management & Actual Third-Party Integrations (Phase 1, the Source Registry, appears only as context — see `SOURCE_REGISTRY_FOUNDATION.md`).

## 0. Basis and limits of this report

- Every fact below comes from the code in the two repositories or from a check actually run on 2026-11-16 (section 8). Where something rests only on the earlier hand-off notes — the adversarial reviews of Phases 2 and 3 — the text says so; those reviews were not re-run.
- **Nothing was staged or committed** (no `git add` / `git commit`). Database work used only the local MySQL (`localhost:3306`): `ccb` was **read only** (only `SELECT` / `SHOW` statements ran against it; the five entity row counts and the role count were identical before and after). Four scratch databases were created on the same server for testing and **all were dropped**.
- **Concurrent work by another session.** At 10:32 on 2026-11-16 another session began changing the Phase 3 cooling-service entities and added migration `1798600000000-RegisterCoolingServiceGeneratedColumn` and a spec (all uncommitted). None of that is part of this report's changes, and I did not review or run it; the checks in section 8 were taken before it, and section 8 notes what a type-check of the combined tree shows.
- **Not verified:** the Import dialog was never opened in a browser (type-checked, linted and built only); no sync has ever run against a real external system, because none exists; the output of the review workflow that was running on the other machine was not available, so Phase 4 was reviewed again from scratch (by me, inline — not by independent reviewers).

## 1. Summary

| Phase | What it delivers | State |
|---|---|---|
| 2 — Integration Sync Engine | Pull Community/Development/Phase/Property/Unit data from a registered source on demand, on a schedule, or by webhook, with field ownership, conflict handling, retry and history | Built; its 11 test suites (176 `it()` cases) pass in the full run. Not exercised against any real external system. |
| 3 — Cooling Service Lifecycle & Billing Eligibility | A first-class cooling-service agreement per unit (pending → active ⇄ suspended → terminated) and ONE definition of "billing-eligible" used by billing readiness and billing management | Built; applied locally with 1,828 agreements backfilled; 22 dedicated `it()` cases + the billing specs pass. |
| 4 — Client Data Management | Bulk Excel import for all five hierarchy entities (API + Import dialog on each list page); "client" = a restricted role inside the existing staff RBAC | Built, reviewed, **5 findings fixed this session** (4 in the importers, 1 in the dialog text), verified end to end. |
| 4 — Actual third-party integrations | **None exist.** No Salesforce, SAP, Oracle, PMS, ERP or CRM adapter was built, because no credentials or API specifications were ever available. | Honestly documented in `PHASE4_PROVIDER_ADAPTER_STATUS.md`. |

**Three things the reader should not miss**

1. **No named provider works today.** The only real, tested data paths are the generic REST contract (`GenericRestAdapter`) and manual entry; the mock adapter is test-only.
2. **New units are not billable until someone creates and activates a cooling-service agreement for each one** — including units created by the new bulk import. Nothing creates agreements automatically and there is no bulk create/activate (section 6, decision D1).
3. **Bulk import has no row cap** and the 10 MB file limit would admit roughly 400,000–500,000 rows (section 7.6, decision D3).

## 2. Database and migrations

All additive and idempotent (guarded by `hasTable` / `hasColumn` / `hasForeignKey`); nothing destructive. All are applied on this machine's local `ccb` (latest applied: `1798500000000`).

| Phase | Migration | Change |
|---|---|---|
| 1 (context) | `1798000000000-AddIntegrationSourceRegistry` | `integration_sources`, `entity_source_mappings` |
| 1 (context) | `1798100000000-AddArchivedStatusAndSourceTracking` | `'archived'` added to the five hierarchy status enums; nullable `status_source` (`manual`/`external`) on the same five tables; nullable `actor_type` (`user`/`system`) on `audit_logs` |
| 1 (context) | `1798200000000-AddIntegrationSourceProviderKeyAndFieldMapping` | `integration_sources` gains provider key + field mapping |
| 2 | `1798300000000-AddSyncEngineTables` | `integration_sources` + `last_synced_at`, `next_scheduled_sync_at`, `webhook_secret_encrypted`; new `sync_executions`, `sync_record_results`, `webhook_events` |
| 2 | `1798400000000-AddSyncSourceLocks` | new `sync_source_locks` (one running sync per source; a lock older than 1 h is treated as abandoned) |
| 3 | `1798500000000-CreateCoolingServiceAgreements` | new `cooling_service_agreements` and `cooling_service_agreement_history`; a generated column + unique index so a unit can hold **at most one non-terminated agreement**; **backfills one ACTIVE agreement (and one history row) per unit that is ACTIVE** so nothing that bills today stops billing. `down()` refuses to drop a non-empty table. |
| 4 | none | No schema change. Five new action codes are seeded idempotently at API start (below). |

**In progress elsewhere (not reviewed or run by me):** `1798600000000-RegisterCoolingServiceGeneratedColumn`, with matching entity changes. Its own comments describe a Phase 3 start-up problem on developer machines: TypeORM's schema sync (on by default there) cannot load a table whose generated column no entity maps ("Table 'typeorm_metadata' doesn't exist"), and would also drop that column and its unique index, silently removing the one-agreement-per-unit guard. The change maps the column and registers its expression. It is uncommitted work from another session.

**Phase 4 action codes:** `IMPORT_COMMUNITY`, `IMPORT_DEVELOPMENT`, `IMPORT_PHASE`, `IMPORT_PROPERTY`, `IMPORT_UNIT` are registered in `action-codes.constants.ts`, `resource-catalog.ts` (under each entity's resource, so they appear in the policy editor) and `seed-data.ts`. Seeding happens when the API starts. On this machine `ccb` held **0 of the 5** until the API on port 4000 started at 10:32 on 2026-11-16; it now holds **all 5**. On a throw-away clone the first start also granted all five to `SUPER_ADMIN` (checked through `GET /auth/me/actions`); that grant was not separately inspected in `ccb` itself. Until a user's role holds an `IMPORT_*` code, the Import buttons stay hidden for them.

## 3. Backend API

**Phase 2** (`/api/v1/integration-sources…`)
`GET /` · `POST /test-connection` · `GET /:id` · `POST /` · `PATCH /:id` · `DELETE /:id` · `POST /:id/webhook-secret` · `POST /:id/sync` · `GET /:id/sync-executions` · `GET /sync-executions/:executionId` · `GET /sync-executions/:executionId/records` · `POST /sync-executions/:executionId/retry-failed` · `POST /sync-records/:recordId/resolve-conflict` · `POST /:id/webhook/:entityType`.
A scheduler runs every minute and starts a sync for every enabled source whose next scheduled time has passed. Records are always processed parents-first (Community → Development → Phase → Property → Unit). Page fetches retry at 0.5 s, 1.5 s, 4.5 s. A record whose parent has not synced yet is marked retryable (sync the parent, then "retry failed").

**Phase 3** (`/api/v1/cooling-service-agreements…`)
`POST /` · `GET /` · `GET /mismatches` · `GET /:id` · `GET /:id/history` · `PATCH /:id/activate` · `/suspend` · `/resume` · `/terminate`.

**Phase 4** (all `POST`, multipart field `file`, `.xlsx` only)
`/communities/import` · `/developments/import` · `/phases/import` · `/properties/import` · `/units/import` — each guarded by `@Permission(IMPORT_<ENTITY>, CREATE_<ENTITY>)`.

## 4. Frontend (CCB_Web)

- **Phases 1–2:** Platform → Settings → Integrations: list, catalog, provider detail, add (catalog and manual), edit, detail; sync actions panel, sync history table, per-sync record results, ownership editor.
- **Phase 3:** the full agreement lifecycle on the unit detail page (create, activate, suspend, resume, terminate, history); a permission-gated "Cooling Service Mismatches" button on the units list; and the `/units/cooling-service-mismatches` page.
- **Phase 4:** an **Import** button (visible only with the entity's `IMPORT_*` permission) and the shared `EntityImportDialog` on the Communities, Developments, Phases, Properties and Units list pages. The dialog lists required/optional columns, takes one `.xlsx`, shows totals and a per-row error table (row, reason, type). The column lists on all five pages were checked against the backend's real headers and match exactly.

## 5. Integration providers — what works today

| Path | Status |
|---|---|
| `GenericRestAdapter` | **Real and tested.** Speaks ONE CCB-defined contract: `GET {baseUrl}?entityType=&pageSize=&cursor=&updatedSince=` returning `{records:[{id,updatedAt?,parentId?,fields}],nextCursor,hasMore}`. Any system that exposes (or is fronted by a small translation layer exposing) exactly this shape can be registered and synced for real. Connection tests go through the SSRF-hardened `safeFetch`. |
| Manual entry | Works. |
| `MockAdapter` | Development/test only; never shown in the catalog; makes no network call. |
| Salesforce, SAP, Oracle, any PMS / ERP / CRM | **Not built. Do not claim.** The provider catalog's vendor names are configuration targets for the generic framework, not tested connectors. |

A real adapter needs, per provider and before any code: the provider's API documentation; sandbox credentials (and the provider's actual auth flow); one verified live request with its response captured; and the field mapping for the entities it will supply. Details: `PHASE4_PROVIDER_ADAPTER_STATUS.md`.

## 6. Cooling service and billing behaviour

**States:** `pending_activation` (where a new agreement starts, not billable) · `active` (the **only** billable state) · `suspended` (reversible pause) · `terminated` (dead end).

| Action | Allowed from | Result |
|---|---|---|
| activate | pending_activation | active |
| suspend | active | suspended |
| resume | suspended | active |
| terminate | pending_activation, active, suspended | terminated |

- A terminated unit that needs service again gets a **new** agreement; the old one is never revived. History keeps every event (including the original activation vs. a later resume).
- The database itself enforces "at most one non-terminated agreement per unit"; a racing second insert fails and is reported as a conflict. Concurrent transitions are detected and reported as a conflict.
- **Billing eligibility** is one function, `whereHasActiveCoolingServiceAgreement`, used by `billing-readiness` (twice) and `billing-management` (once) — replacing three separate `Unit.status = active` checks. A unit is eligible only if it has an ACTIVE agreement.
- `GET /cooling-service-agreements/mismatches` lists units whose agreement is ACTIVE but whose master `Unit.status` is not — the one situation the old and new rules would disagree on.
- **Decision D1 — new units.** `UnitService.create()` never creates an agreement, the sync engine does not create one, and `POST /cooling-service-agreements` takes a single unit. So a unit created after the backfill — by the form, by sync, or by the new bulk import — is **not billing-eligible** until an agreement is created *and* activated for it, one at a time. Whether agreements should be created automatically (pending or active) or in bulk is a business rule not evidenced anywhere in the code; it was not invented.

## 7. Phase 4 in detail

### 7.1 What "client" means
A **restricted role inside the existing staff RBAC** (users → roles → policies → action codes). It is not multi-tenancy; the earlier organization/SaaS design was reverted on 2026-11-10. The role used for testing, "Client Data Manager" (role 26) with policy "Client Data Management — Hierarchy CRUD" (policy 21), is recorded in the hand-off as created in a development database; **it is not present in this machine's `ccb` and is not seeded** (only `SUPER_ADMIN` is predefined, by decision). Appendix A lists how to recreate it.

### 7.2 What can be imported

| Entity | Required columns | Optional columns |
|---|---|---|
| Community | Name, Code | Status, Description, Location, Address, City, State, Zip Code, Country, Contact Person, Contact Email, Contact Phone |
| Development | Community, Name, Code | Status, Description, Location, Contact Person, Contact Email, Contact Phone |
| Phase | Development, Name, Code | Status, Description |
| Property | Community, Name, Code | Phase, Property Type, Number Of Floors, Status, Description, Location, Address, City, State, Zip Code, Country, Contact Person, Contact Email, Contact Phone |
| Unit | Property, Unit Number, Floor Number, Unit Type | Unit Size, Occupancy Status, Status, Bedrooms, Bathrooms, Balcony, Parking Spaces, Monthly Rent, Handover Date, Owner Id, Tenant Id, Amenities (comma-separated), Description |

### 7.3 How a file is processed
- `.xlsx` only, 10 MB maximum. The first row must hold the headers: matched case-insensitively, in any order; an unknown header or a missing required header rejects the **whole** file.
- Each row is validated and created through that entity's **existing** `create()` — the same validation, duplicate-code check, business-code generation and audit entry as the single-record form. One audit entry is written per imported row.
- **One bad row never blocks the others** (partial success). Rows whose cells are all empty or whitespace are skipped. Re-uploading the same file is safe: rows that already exist come back as `duplicate`.
- The response lists totals and, for each failed row, its row number, a reason and a type: `missing_required`, `not_found`, `mismatch`, `duplicate` or `other`.
- Tolerated cell types: text, numbers, Excel dates (→ `YYYY-MM-DD`), rich text, hyperlinks (the displayed text), formula results. Enum values (status, type…) are case-sensitive, as in the form.

### 7.4 How a parent reference is resolved (changed this session)
The Community / Development / Property / Phase column holds a **code or a name**. Only codes are unique — names repeat (every Development can have a "Phase 1", every Community a "Tower A") — so:
1. A matching **code** wins.
2. Otherwise a **name** is accepted only if exactly one record carries it.
3. A name shared by several records **fails the row**: `Property "Tower A" matches more than one record — use its code instead`.
4. A Property row's **Phase name** is searched only among the Phases of that row's own Community; a Phase *code* belonging to another Community still fails as `mismatch`.
5. A blank required parent is `missing_required` ("Community is required"). Soft-deleted parents are never matched.

The Meter importer (`meter.service.ts`) still takes the first name match; it was not changed (decision D6).

### 7.5 Who can import
`IMPORT_<ENTITY>` **or** `CREATE_<ENTITY>` is enough (any-of, the same rule as the Meter importer). Consequence: `IMPORT_*` can *grant* import to a role that cannot create, but cannot *withhold* it from a role that can (decision D4). The Import button itself is shown only to holders of `IMPORT_*`. Verified over HTTP: no token → 401; a user with none of the codes → 403 on all five endpoints, creating nothing.

### 7.6 Review of the Phase 4 work — what was found and fixed

Findings 1–4 were reproduced on the **pre-fix code** and re-checked after the fix with the same 50-check HTTP harness on a throw-away clone of `ccb` (pre-fix **30 / 50**, after **50 / 50**). Finding 5 is a wording defect found by reading the dialog; no harness covers it.

| # | Finding (pre-fix behaviour, observed) | Fix |
|---|---|---|
| 1 | A name shared by several parents attached the row to an **arbitrary** one (e.g. a Phase created under a guessed Development; a Unit under a guessed Property) and falsely rejected valid Properties as a Phase/Community mismatch | Resolution rules 7.4 (`createImportParentResolver`, `codeNameLookup` in `bulk-import.util.ts`) |
| 2 | A hyperlinked e-mail cell was **stored as the text `[object Object]`**; an Excel date cell became "Mon Jan 15 2024 …" and the row was rejected | `importCellToString` |
| 3 | A whitespace-only row was **counted as a row and imported** (5 communities created where 4 were expected; the clone held one more community than the reported successes explain) | Skipped as blank |
| 4 | A blank parent cell produced "communityId must be an integer…" / "Development "" not found" / NOT_FOUND-typed "Community is required" | `missing_required` with a clear message |
| 5 | Dialog promised "or drag it here" with no drop handler | Copy now reads "Click to choose a file" |

Reviewed and found acceptable: SQL is parameterised; rows are built field-by-field from the sheet (no mass assignment); file type and size are enforced; permissions behave as described in 7.5; the frontend contract (envelope, summary shape, failure types) matches the API.

**Measured, not fixed (decision D3).** On this machine a Unit import runs at **17.3 ms per row (~58 rows/s)**: 5,000 rows ≈ 86 s, 20,000 ≈ 5.8 min. The API stayed responsive while rows were being created (another request answered in 25 ms). But parsing a 100,000-row sheet takes 3.2 s **on the main thread** (the event loop stalled up to 1.3 s) and ~283 MB of heap, and the 10 MB size limit admits roughly 400,000–500,000 rows of this shape — so the size limit is not an effective row cap. Only an authenticated user holding an import or create permission can trigger it; the Meter importer has the same exposure.

## 8. Verification (run 2026-11-16)

| Check | Result |
|---|---|
| API `tsc --noEmit` | 0 errors after my last edit (10:30); **0 errors again at 10:39 on the combined tree**, which by then also held the other session's cooling-service edits (type-check only — those edits' own tests were not run by me) |
| API full jest | **141 suites / 2,160 tests — all pass** (440 s; run before the other session's 10:32 edits, so it does not cover them) |
| Phase 4 import suites (shared util + 5 entities) | 75 tests, all pass (new: `bulk-import.util.spec.ts`; regression tests added to the four entity specs) |
| HTTP end-to-end on a clone of `ccb` (second API, real multipart uploads, DB assertions) | **50 / 50** after the fix; **30 / 50** on the pre-fix code (same harness) |
| Throughput probe (1,000-row Unit import) | 1,000 created in 17.3 s; re-import → 1,000 `duplicate`; clone dropped |
| Web `vitest` (isolated, lockfile-exact copy) | 23 files / 291 tests, all pass |
| Web `next build` (same copy) | exit 0 |
| Web ESLint — Phase 4 files | exit 0, no findings |
| Web ESLint — whole project | exit 0: 881 files linted, **0 errors**, 194 warnings in 93 files (mostly `react-hooks/*` and unused-vars rules); none in the 13 Phase 4 files |
| Web `tsc --noEmit` | **17 errors, none in Phase 4 files** — the same 17 recorded as the baseline on 2026-11-13: 15 recharts `activeBar` typings in 8 chart files, `communities/new/page.tsx` (form `onSubmit` typing), and the template-era mock `lib/services/communityService.ts`. They were **not** fixed (unrelated to this work); `next.config` has `ignoreBuildErrors: true`, so the build does not type-check. |
| Column lists, dialog vs backend | all 5 identical |
| `ccb` untouched | only `SELECT` / `SHOW` run against it; communities 8 · developments 0 · phases 0 · properties 68 · units 1,828 · roles 41, before and after; no scratch database left |

**Environment note.** The live `CCB_Web/node_modules` is behind `package.json` (missing `qrcode`, `@types/qrcode`, `eslint`, `@eslint/eslintrc`, `eslint-config-next`, `playwright-core`), so a type-check there shows 20 errors instead of 17 (the extra three are the missing `qrcode` and two stale `.next` type stubs). I did not run `npm install` there because a dev server is running on port 3000; the web checks above ran in an isolated copy installed with `npm ci`. **Run `npm install` in `CCB_Web`** before relying on the MFA pages or ESLint locally.

The API now running on port 4000 (`node dist\src\main`, started 10:32) runs a build compiled at 10:08–10:09, after the fixes in 7.4/7.6 were made; the compiled files contain them, so no rebuild is needed to get them.

## 9. Decisions and external dependencies still open

| # | Item | Why it is open |
|---|---|---|
| D1 | Cooling-service agreements for new, synced and imported units | No rule exists in the code; today none is created automatically and activation is one unit at a time. Needs a business decision: auto-create (pending/active) or a bulk create/activate tool. |
| D2 | Real provider adapters (Salesforce, SAP, Oracle, PMS, ERP, CRM) | External dependency: provider API documentation and sandbox credentials. Nothing can be built honestly without them. |
| D3 | Import row cap | The number is a product call. Measured basis: ~58 rows/s; ~90 s ≈ 5,000 rows. One constant plus a clear "split the file" message would implement it. |
| D4 | Should `IMPORT_*` be strict (not satisfied by `CREATE_*`)? | Today either code suffices (same as Meter). Stricter would change who can import. |
| D5 | Template download and a failed-rows report for the five imports | Not built (Meter has both). Users currently rely on the column list in the dialog. |
| D6 | Meter importer's first-name-match resolution | Same ambiguity as the one fixed here; out of scope, unchanged. |
| D7 | Arabic text for the import UI | The dialog, like the older Meter import dialog, is English-only; Arabic is a shipped language. |
| D8 | "Client Data Manager" role | Not present in this machine's DB (the hand-off says it was created in a development database). Decide whether to document the recipe (Appendix A) or seed it (conflicts with "only `SUPER_ADMIN` is predefined"). |
| D9 | Frontend `tsc` baseline (17 errors) | Unrelated to Phases 2–4; fixable on request. |

## Appendix A — Recreating the "Client Data Manager" role

Roles and policies can only be created by `SUPER_ADMIN`. Create a role (for example "Client Data Manager") and attach a policy that grants exactly these 20 action codes, nothing else:

`VIEW_`, `CREATE_`, `EDIT_` and `IMPORT_` × `COMMUNITY`, `DEVELOPMENT`, `PHASE`, `PROPERTY`, `UNIT`.

It deliberately omits `DELETE_*`, the status/occupancy actions, cooling-service actions and every user-management action. (Reminder: because `CREATE_*` also satisfies the import routes, dropping `IMPORT_*` from this policy would not stop the role importing.)
