# CCB Platform — Source Registry Foundation (Phase 1)

Record of **Phase 1 — Source/Status Foundation** of the "Scalable, Source-Agnostic Master Data & Cooling
Service Architecture" the user approved on 2026-11-15 (plan saved at
`~/.claude/plans/quirky-whistling-patterson.md`). Read this file first before touching anything described here,
or before starting Phase 2 — it says exactly what is live, what is schema-only placeholder, and what Phase 2
still has to build.

**Scope boundary, stated by the user and preserved here verbatim:** *"You have approval to implement Phase 1
only. Do not proceed beyond its scope without my approval."* Nothing in this document authorizes Phase 2 work —
its own section below is a design note for a future, separately-approved pass, not a description of anything
built. No billing logic, no Cooling Service Lifecycle, and no destructive migration were touched in Phase 1.

**Later addition, same day:** the user separately asked for a "provider catalog" / "Add Integration" redesign
of the Source Registry's own admin UI (two requests, the second superseding the first's details) — see §8
below. This is UI/UX on top of the same Phase 1 entities, not a Phase 2 start: no adapter, OAuth flow, or sync
job was built for any provider.

---

## What Phase 1 actually is

Before this phase, CCB had no record-provenance tracking at all (no `sourceSystem`/`externalId`/`lastSyncedAt`
anywhere) and a single flat Active/Inactive status per hierarchy entity. Phase 1 adds the schema, services and
admin UI that make a record's *origin* and *status ownership* visible and overridable — without changing what
any existing record looks like or how any existing caller behaves. Every new column is nullable and every new
table is additive; nothing here currently gates billing, sync, or any other business decision.

## 1. Source Registry (live)

A SUPER_ADMIN-only catalog of the systems Community/Development/Phase/Property/Unit master data may come from.

- **Backend:** `src/modules/integration/` — `IntegrationSource` entity (`integration-source.entity.ts`),
  `IntegrationSourceService`, `IntegrationSourceController` (`@Roles(...ADMINISTRATOR_ROLES)`, same class of
  guard as `EmailTemplateController`/`AuditLogController` — this entity can hold a third-party credential, so
  it is never a delegable `@Permission`). `authConfigEncrypted` uses the existing AES-256-GCM
  `encryptSecret`/`decryptSecret` (`src/common/utils/encryption.util.ts`) — the exact recipe
  `SmtpConfig.passwordEncrypted` already uses. No read ever returns the secret; every response carries
  `authConfigured: boolean` instead.
- **Seeding:** `IntegrationSourceService.onModuleInit()` creates exactly one row if missing —
  `code: 'INTERNAL_MANUAL'` (`INTERNAL_MANUAL_SOURCE_CODE`), `isSystem: true`. This is the implicit source of
  every record that has no row in `entity_source_mappings` (§2) — i.e. every record in this database today.
  It can never be disabled or deleted (`ConflictException` in `update()`/`remove()`).
- **Frontend:** `app/(protected)/platform/settings/integrations/` (list, `new`, `[id]`, `[id]/edit`), API client
  `api/integration-source.api.ts`, hooks `hooks/queries/integrationSources.ts` /
  `hooks/mutations/integrationSources.ts`, form `components/integration-sources/IntegrationSourceForm.tsx`.
  Registered in the admin console nav (`lib/navigation/admin-console-nav.ts`, id `integrationSources`, under
  Platform Settings' Core section) — gated by the `/platform` layout's own
  `RequireAccess rule={ACCESS_RULES.SUPER_ADMIN_ONLY}`, the same mechanism every other console page uses; no
  separate permission check was needed or added.
- **`sourceType` values today:** `INTERNAL_MANUAL` (real, seeded), `CLIENT`/`EPMS`/`PMS`/`ERP`/`CRM`/
  `OTHER_EXTERNAL` (registerable placeholders — an admin can create one, but nothing syncs through it yet; see
  §6).

## 2. External source mapping — one generic table (schema live, unused)

`entity_source_mappings` (`EntitySourceMapping`,
`src/modules/integration/entities/entity-source-mapping.entity.ts`): `(entityType, entityId, source)` →
`(externalId, externalUpdatedAt, lastSyncedAt, syncHash)`. One shared table keyed by a string `entityType`
enum (`MappedEntityType`: `communities`/`developments`/`phases`/`properties`/`units`, matching `AUDIT_MODULE`'s
own spelling) rather than `external_id`/`source_id` columns duplicated across all five entities — avoids five
near-identical migrations now and a sixth whenever a future entity needs this.

Two unique indexes already enforce real guarantees Phase 2 will depend on:
- `UQ_esm_entity_source (entityType, entityId, source)` — at most one mapping per record per source.
- `UQ_esm_source_external (source, externalId, entityType)` — two local rows can never claim the same external
  id from the same source (a DB-level duplicate guard this codebase's own natural keys, e.g.
  `Unit.unitNumber`, still don't have).

**Nothing writes a row here yet.** Absence of a row for a given `(entityType, entityId)` means "created
manually, local" — the state of every record in this database today. `syncHash` is present but unused —
Phase 2's idempotency check is the first real reader.

## 3. Master status enum extension — `ARCHIVED` (live, inert)

Additive `ARCHIVED` value added to all five status enums (`community_status`, `development_status`,
`phase_status`, `property_status`, `unit_status`) via `MODIFY COLUMN ... ENUM(...)` — existing rows are
completely unaffected, the value is simply now selectable. Mirrored in each entity's TypeScript enum (e.g.
`CommunityStatus.ARCHIVED`). Community's pre-existing third value, `PENDING`, was preserved as-is (missed by
the earlier investigation pass's summary, caught by re-reading the entity directly before touching the
migration).

`ARCHIVED` is reachable today through each entity's own existing `PATCH /:id/status` endpoint — no new route,
no new business meaning wired in (nothing currently gates on status for Development/Phase/Property anyway).
It is the hook a future external-archival sync needs, built now so Phase 2 requires no further migration.

## 4. Field-level status ownership — `statusSource` (live)

Nullable `status_source` enum column (`StatusSource.MANUAL | StatusSource.EXTERNAL`,
`src/common/entities/status-source.enum.ts`, one shared file, not duplicated per entity) added to all five
hierarchy entities.

- **Community/Development/Phase/Property** (each has a dedicated status endpoint): `updateStatus()` now sets
  `statusSource = MANUAL` on every call, and records `AUDIT_ACTION.ACTIVATE`/`DEACTIVATE` (previously the
  generic `UPDATE` — these two verbs existed in `audit.constants.ts` already, used only by the Meter module
  until now) instead of the generic update action.
- **Unit — deliberately different.** Verified directly from `unit.service.ts`/`unit.controller.ts`: Unit has
  **no dedicated status endpoint**. Status only ever changes through the general `PATCH /:id`
  (`EDIT_UNIT`-gated). So for Unit: `statusSource` is set only when the caller's payload actually includes
  `status` (most Unit edits touch floor/rent/etc. and never mention status), and the audit action stays the
  generic `UPDATE` (this endpoint can change many fields in one call; a binary activate/deactivate verb would
  misrepresent a call that, say, also changed the monthly rent). See `unit-status-source.spec.ts`'s own
  doc comment for the full reasoning.
- **DTO-gap fix (flagged in the plan, now closed) — Community/Development/Phase/Property only, NOT Unit:**
  `Update*Dto` previously still inherited an optional `status` field from `PartialType(Create*Dto)`, reachable
  through the general `EDIT_*`-gated `PATCH /:id` and bypassing the dedicated `*_STATUS` permission. Each of
  the four DTOs now uses `PartialType(OmitType(Create*Dto, ['status'] as const))` — the global
  `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true })` in `main.ts` turns a `status` field in that
  request body into an explicit 400, not silent stripping. **Unit's `UpdateUnitDto` was deliberately left
  unchanged** — stripping `status` there would remove the only way to ever change a Unit's status, a real
  regression, not a fix (see `update-dto-status-gap.spec.ts`'s own comment for the parameterized test that
  covers exactly this asymmetry).
- **Frontend consequence, caught before it could ship broken:** `DevelopmentForm.tsx`/`PhaseForm.tsx` always
  submitted `status` as part of their general edit payload — grepped and fixed (payload now conditional on
  `mode === FORM_MODE.CREATE`, Status field conditionally rendered) before the backend DTO change went live,
  confirmed via `tsc --noEmit` (unchanged baseline) and the CCB_WEB verification run below.

## 5. Audit system-actor improvements (live)

- `audit_logs.actor_type` (nullable enum, `'user' | 'system'`) — `AuditLog` entity, response DTO
  (`AuditLogListItem.actorType`), and `AuditLogQueryService` (`RawAuditRow`/`withListColumns`/`toListItem`) all
  updated to carry it through.
- `AuditService.record()` gained an optional third parameter, `actor?: Actor` (the existing discriminated union
  from `src/common/security/actor.ts` — `{kind:'user', id, roleNames} | {kind:'system'}`, already used
  elsewhere for boot-time seeding). When passed, both `performedBy` (via the existing `actorUserId()` helper)
  and `actorType` are derived from it.
- **Every pre-existing call site is untouched** — none of them pass `actor`, so `actorType` stays `NULL` on
  every row they write, which is its honest, pre-existing meaning ("not recorded"). This is a purely additive
  capability for new callers (e.g. a future Phase 2 sync job that wants to record `{kind:'system'}` instead of
  a human actor); nothing in Phase 1 itself calls `record()` with an `actor` yet outside the new
  `IntegrationSourceService`'s own human-actor calls.

## Migrations

| Migration | Adds |
|---|---|
| `1798000000000-AddIntegrationSourceRegistry.ts` | `integration_sources`, `entity_source_mappings` + FK |
| `1798100000000-AddArchivedStatusAndSourceTracking.ts` | `ARCHIVED` enum value (5 tables) + `status_source` column (5 tables) + `actor_type` column (`audit_logs`) |

Both are idempotent (`hasTable`/`hasColumn`/a custom `hasForeignKey()` guard before every `CREATE`/`ALTER`), and
`down()` refuses to drop/revert anything that still holds data. **Already applied to the local dev database**
(`localhost:3306/ccb`) — not via a separate `migration:run` invocation, but as a side effect of
`BootstrapService.onApplicationBootstrap()` running on the dev server's hot-reload restart while these files
were being edited. Verified directly against the database afterward: schema matches exactly, zero existing
rows altered, the seeded `INTERNAL_MANUAL` row is correct. An operator applying this to any OTHER environment
should still run `npm run migration:run` explicitly rather than rely on a hot-reload side effect.

## Verification performed

- **Backend:** full `npm test` — **124 suites / 1882 tests, all pass.** New test files:
  `community-status-source.spec.ts`, `development-status-source.spec.ts`, `phase-status-source.spec.ts`,
  `property-status-source.spec.ts`, `unit-status-source.spec.ts`, `update-dto-status-gap.spec.ts` (parameterized
  across all four affected DTOs), `integration-source.service.spec.ts`, `integration-source-controller-
  permission.spec.ts` (mirrors `email-template-controller-permission.spec.ts`'s `Reflect.getMetadata` style
  exactly). Two pre-existing audit specs updated for the new `actorType` field (expected, not a regression).
  `tsc --noEmit`: clean.
- **Frontend:** `tsc --noEmit` — unchanged 17-error baseline (all pre-existing, in unrelated `recharts`/
  `communityService.ts` code; zero errors in any Source Registry file). `npm run lint` — 0 errors (193
  pre-existing warnings, unrelated). `npx vitest run` — **23 suites / 291 tests, all pass**, including
  `admin-console-nav.test.ts`'s own check that every registered route resolves to a real page. `npm run
  build` — compiles successfully; all four new routes
  (`/platform/settings/integrations`, `.../new`, `.../[id]`, `.../[id]/edit`) present in the route manifest.
- **Not done — flagged, not silently skipped:** an interactive, authenticated browser pass of the Source
  Registry CRUD screens and a regression click-through of the fixed Development/Phase edit pages. This needs
  either SUPER_ADMIN test credentials (the session's known QA accounts are `qa-admin-test@ccb.local`, role
  ADMIN — correctly denied by `RequireAccess` when pointed at `/platform/settings/integrations`, which is
  itself a valid negative-path check, but cannot reach the actual CRUD flows) or permission to install
  `playwright-core` as a dev dependency (both blocked by the auto-mode permission classifier this session;
  per the tool's own guidance, not worked around). See the session's own final report for how to unblock this.

## What's dormant placeholder, not yet live (by design)

These columns exist now so Phase 2 needs no further migration on these tables, but nothing reads or writes them
yet:

- `IntegrationSource.syncDirection`, `.syncFrequency`, `.fieldMapping`, `.ownershipRules`, `.conflictPolicy` —
  always `null` until Phase 2 builds the sync framework.
- `EntitySourceMapping` as a whole — the table exists, the two unique indexes are real and enforced, but no
  service creates, reads, or updates a row in it. `syncHash` specifically is for Phase 2's idempotency check.
- `StatusSource.EXTERNAL` — the enum value exists and is assignable, but nothing in Phase 1 ever sets it (only
  `MANUAL` is written, since nothing external writes a status yet).
- `AuditLog.actorType = 'system'` — reachable through `AuditService.record()`'s new `actor` parameter, but no
  Phase 1 caller passes `{kind: 'system'}` yet.

## 8. "Add Integration" provider catalog (live, same-day addition)

Redesigned the Source Registry's own admin UI into two paths, reusing the same `IntegrationSource` entity,
services, encryption, RBAC and persistence throughout — no second entity, no duplicate provider registry.

- **Landing page** (`/platform/settings/integrations/new`): two options, "Add Source Manually" (the original
  generic form, relocated to `.../new/manual`, unchanged capability) and "Connect Third-Party Integration"
  (the catalog, `.../catalog`).
- **Provider catalog — SUPERSEDED (2026-11-28) by the backend Provider Profile Registry, see `PROVIDER_PROFILES.md`.**
  The first version of the catalog lived only in CCB_WEB (`lib/constants/integration-providers.ts`): eight cards
  that looked like connectors but were five labels over ONE engine and three vendors with nothing behind them,
  and the server could neither describe nor enforce any of it. Today the catalog is `GET /integration/provider-profiles`
  (defined by the backend, drawn by the web) and every provider has an honest status:
  - **Implemented** — Generic REST API: the one REST connector CCB runs (the CCB Generic REST contract).
  - **Template** — Custom PMS, Custom EPMS, Other ERP, Other CRM: a starting point for that kind of system on the
    SAME engine and the SAME contract (not a connector for any vendor's own API). Structured credentials
    (API Key/Bearer/Basic/None — the only auth methods implemented; OAuth 2.0 is never offered), a strict
    connection test, and a separate sync-contract validation.
  - **Planned** — Salesforce, SAP, Oracle: no connector exists, none is invented. They cannot be configured,
    enabled or synchronized — enforced by the API on create, enable, manual sync, scheduled sync, retry and webhook.
- **`IntegrationSource.providerKey`** (nullable; was an ENUM of eight keys until migration
  `1799800000000-ProviderProfileKeyAndVersion`, now a VARCHAR(50) validated against the registry) with
  **`profile_version`** (NULL = the source predates profiles and runs on version 1, the original contract):
  which provider profile a source is bound to, or `null` for the plain manual form (the default profile). The server
  branches on it: the registry decides whether the source may be enabled and synchronized, and what request the one
  REST engine sends for each entity.
- **Connection test** (`POST /integration-sources/test-connection`) — **reworked; see `INTEGRATION_CONNECTION_TEST.md`.**
  The first version did one GET of the Base URL and called any 2xx "reachable" (a web page, or a public address
  that ignores credentials, passed). It now tests a configurable endpoint below the Base URL and succeeds only
  when the provider answered as expected, reporting separately whether the credentials were verified. Still a
  genuine network call, never simulated, SSRF-guarded (`resolveSafeTarget` in
  `src/common/utils/connection-test.util.ts`: public http(s) addresses only, pinned to the validated IP, no
  redirects followed), and stateless — it tests connection details directly, so the configure flow can test
  before Save.
- **Field ownership** (`ownershipRules`, now wired through Create/Update DTOs): `OWNABLE_FIELDS_BY_ENTITY`
  (`src/modules/integration/integration.constants.ts`) is the real, server-enforced allow-list — plain
  master-data identity fields per entity, explicitly excluding on every entity `status`/`statusSource`/
  `businessCode` (**superseded**: a source's own business code is ownable and stored exactly as sent — see SOURCE_DATA_PRESERVATION.md), and on Unit specifically `monthlyRent` (billing), `occupancyStatus`/`handoverDate`
  (operational), `subMeter` (meter configuration), `ownerId`/`tenantId`. `IntegrationSourceService.create()`/
  `update()` reject any entry outside this list (`BadRequestException`) — this is what makes "CCB-owned
  operational fields, cooling service information, meter configuration and billing data must not be
  overwritten" true today, not just a UI suggestion. CCB_WEB's `lib/constants/ownable-fields.ts` mirrors the
  same list for the picker UI; the server is the actual boundary.
- **Sync direction/schedule** (`syncDirection`, `syncFrequency` — now wired through the DTOs): captured, not
  enforced — no job reads these yet.
- **Manual form parity**: `IntegrationSourceForm.tsx` gained the same structured auth (primary) + raw-JSON
  "Advanced" override (secondary, collapsible) + field mapping + ownership + sync sections, so both
  registration paths offer the same underlying capability, per the user's own requirement.

**Verification (same methodology as Phase 1 itself):** backend — 125 suites / 1908 tests pass (new:
`connection-test.util.spec.ts` covering the SSRF guard and auth-header construction with mocked DNS/fetch, no
real network calls; ownership allow-list rejection tests); `tsc --noEmit` clean. Frontend — `tsc --noEmit`
unchanged 17-error baseline (zero in any new file), `npm run lint` 0 errors, `npx vitest run` 291/291, `npm run
build` compiles with all 4 new routes in the manifest. Live browser pass (Playwright + system Chrome,
installed with explicit user approval this session): confirmed every new route correctly redirects an
unauthenticated session to `/login`; confirmed an authenticated delegated ADMIN session (not SUPER_ADMIN) is
shown the "Only a Super Admin can open this page" panel at `/platform/settings/integrations`; confirmed the
Development and Phase Edit pages (whose DTO-gap fix this same session made) both load and **save successfully
with a real toast and no validation error** end-to-end. **Not done**: an authenticated SUPER_ADMIN click-
through of the catalog/wizard screens themselves — blocked on not having SUPER_ADMIN test credentials, and the
session did not attempt to discover or guess any (see the session's own final report).

## Phase 2 — not started, design note only

Per the user's own instruction, Phase 2 implementation details (the common sync framework, field-level
ownership enforcement, idempotency via `syncHash`, conflict handling, retry) are to be prepared as a **separate
document for approval**, not built against this foundation yet. Cooling Service Lifecycle and billing
eligibility stay explicitly out of scope until the outstanding commercial decisions the user named are defined
elsewhere. Do not begin Phase 2 implementation from this file alone — it records what Phase 1 shipped, not an
approval to continue.
