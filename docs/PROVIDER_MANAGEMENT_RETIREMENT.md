# Provider Management (CSP / BSP) removed

> **Status (2026-11-16):** removed from the code, the menu and the permission catalogue. CCB manages meter readings and billing **without a CSP, a BSP or any provider module**. The data model (four tables) is **kept on purpose** — see §3. Nothing was committed to git. How it was checked: §6.

## 1. What was removed

### API (`CCB API`)

| Removed | Notes |
|---|---|
| `src/modules/provider/` controllers, services, DTOs and specs | `provider.controller.ts`, `provider-assignment.controller.ts`, `provider.service.ts`, `provider-assignment.service.ts`, `csp-assignment-settings.service.ts`, five DTOs, four specs. Nothing outside the folder ever imported them (only `AppModule` imported the module). |
| Endpoints | `/providers`, `/providers/:id`, `/providers/:id/status`, `/providers/csp-assignment-settings`, `/provider-assignments`, `/provider-assignments/:id`, `/provider-assignments/:id/status`, `/provider-assignments/resolve/property/:propertyId`. They now answer **404** (a missing route), not 401/403. |
| Action codes (9) | `VIEW_PROVIDER`, `CREATE_PROVIDER`, `EDIT_PROVIDER`, `DELETE_PROVIDER`, `PROVIDER_STATUS`, `MANAGE_CSP_ASSIGNMENT_POLICY`, `VIEW_PROVIDER_ASSIGNMENT`, `CREATE_PROVIDER_ASSIGNMENT`, `EDIT_PROVIDER_ASSIGNMENT` — from `ACTION_CODES`, from the seed (`ACTIONS`) and from the IAM resource catalogue. |
| Seed rows | module `PROVIDER_MANAGEMENT` ("Provider Management", `/providers`), screens `PROVIDER` and `PROVIDER_ASSIGNMENT`. A fresh installation never creates them. |
| IAM resources | `PROVIDER` ("Providers") and `PROVIDER_ASSIGNMENT` ("Provider Assignments"). |
| Constants | the seven `PROVIDER_*` error messages and `PROPERTY_ASSIGNMENT_COMMUNITY_MISMATCH` (used only by assignments); `AUDIT_MODULE.PROVIDERS`. |

### Web (`CCB_Web`)

| Removed | Notes |
|---|---|
| Pages (6) | `/providers`, `/providers/new`, `/providers/[id]`, `/providers/[id]/edit`, `/providers/assignments`, `/providers/assignments/new` — the whole `app/(protected)/providers/` folder. The URLs now fall through to the app's not-found page. |
| UI / plumbing | `components/providers/ProviderForm.tsx`, `components/validation/provider-form.validation.ts`, `api/provider.api.ts`, `api/provider-assignment.api.ts`, `interfaces/provider.interface.ts`; 14 React Query hooks (6 queries, 8 mutations); the `PROVIDERS` / `PROVIDER_ASSIGNMENTS` endpoint groups; five query keys; `PERMISSIONS.PROVIDER` and `PERMISSIONS.PROVIDER_ASSIGNMENT`; the `PROVIDER_MANAGEMENT` rule of `NAV_PERMISSION_MAP`; the five breadcrumb rows of `route-metadata.ts`. |
| Kept in that folder | `components/providers/query-provider.tsx` — it is the **React Query provider** of the whole app, not part of this module. |

### Database catalogue (migration `1798700000000-RetireProviderManagement`)

The business menu, the Policy editor and every user's permission list are **driven by database rows**, so removing the code alone would have left a dead sidebar entry. The migration, which is non-destructive and idempotent:

1. marks the module `PROVIDER_MANAGEMENT`, its two screens and the nine actions `isActive = false` (every read of the navigation tree, the role permission tree and the Policy editor filters on it);
2. removes the nine codes from every policy statement — in `policy_statements`, `role_inline_policy_statements` and `user_inline_policy_statements` — and soft-deletes (`deleted_at`) a statement that is left holding nothing;
3. soft-deletes the two IAM `resources` rows once no live statement points at them (`resourceId` is a RESTRICT foreign key).

It issues no `DELETE`, `DROP`, `TRUNCATE`, `ALTER` or `INSERT`. Every statement it rewrites is re-read and compared; a mismatch aborts and rolls everything back. In the local development database it changed exactly two statements — both in the system `GLOBAL_ADMIN Policy` (`SUPER_ADMIN`'s policy), which held nothing but Provider codes for those two resources.

## 2. Why nothing else needed to change — dependencies checked first

| Checked | Result |
|---|---|
| Backend code that imports `ProviderService`, `ProviderAssignmentService`, `CspAssignmentSettingsService` or the entities | none outside the provider module (only `AppModule` imported the module) |
| Billing, bill runs, billing readiness, meter readings, SFTP ingestion, cooling service agreements, tariffs, integration framework | none reads `providers`, `provider_roles`, `provider_assignments` or `csp_assignment_settings`; no CSP/BSP value feeds a meter-reading or a bill. "Provider" in the integration framework means an **external system** (Salesforce, SAP, …) and is unrelated — untouched. |
| Web screens | no billing, customer, meter or community component used any provider hook. `/provider-assignments/resolve/property/:id` had been opened to billing roles in the API but no screen or service ever called it. |
| Data | `providers`, `provider_roles`, `provider_assignments` hold **0 rows** in the local database; `csp_assignment_settings` holds its single default row (`SINGLE`). |

## 3. What was kept, and why

| Kept | Why |
|---|---|
| Tables `providers`, `provider_roles`, `provider_assignments`, `csp_assignment_settings`, with every row, column, index and foreign key | they are the historical record of what was configured while the module existed; dropping a table, column or foreign key needs a separate, explicit data-retention decision. `provider_assignments` has foreign keys to `communities`, `properties` and `providers`; `provider_roles` to `providers`. |
| The four entity classes, registered by `ProviderArchiveModule` (`src/modules/provider/provider-archive.module.ts`) | keeps TypeORM's metadata identical to the database, so neither development `synchronize` nor `migration:generate` ever proposes dropping those tables. The module has **no controllers and no providers**; it is not a way back in. |
| Migration `1797800000000-AddProviderManagement` | applied history; never edited. |
| Historical `audit_logs` rows with `module_name = 'providers'` | the audit trail is append-only. |
| Legacy `role_permissions` rows that point at the retired module / screens / actions | that table is historical (authorization ignores it, see `RolePermissionsService.roleHasAction`); the navigation tree skips inactive catalogue rows, so they are inert. |
| The `Handshake` icon in the business sidebar's icon registry | a generic icon name an administrator may still pick in the Module Catalog; not Provider-specific. |

## 4. Navigation and permission changes (what a user notices)

* **Sidebar:** the "Provider Management" entry (with its Provider and Provider Assignment pages) disappears for every role. No empty group is left behind: it was a top-level page module, not a group.
* **Policy editor:** the resources "Providers" and "Provider Assignments" and their nine actions are no longer offered.
* **Existing policies:** the nine codes are removed from every statement (see §1). A custom policy that held only Provider access ends up with no statement for them; nothing else in any policy changes (checked byte-for-byte on a copy of the real database — §6).
* **SUPER_ADMIN:** loses the nine Provider codes from `GET /auth/me/actions`; every other code is unchanged.
* **Breadcrumbs / links:** the five Provider breadcrumb rows are gone; no button, link or card anywhere else pointed at `/providers`.

## 5. Recovery, and dropping the data later

* **Code:** every removed file was tracked in git and unmodified (`git status` clean for those paths before the removal), so the previous version is in each repository's history (`git log -- src/modules/provider`, `git log -- "app/(protected)/providers"`). Nothing was archived outside the repositories.
* **Catalogue:** `down()` of `1798700000000` marks the module, screens and actions active again and un-deletes the two resources. It does **not** put the nine codes back into policies (which statement held which code cannot be reconstructed once other writes have happened); `SUPER_ADMIN`'s system policy re-acquires its grants on the next start once the catalogue entries are back in the code. If the module is ever re-introduced, run `down()` first — the soft-deleted `resources` rows keep their unique `code`.
* **Dropping the tables** (not done, needs approval): export `providers`, `provider_roles`, `provider_assignments` and `csp_assignment_settings` first; then a new migration drops `provider_assignments`, `provider_roles`, `csp_assignment_settings`, `providers` (in that order — the original `down()` refuses to drop a non-empty table) and `ProviderArchiveModule` plus the four entities are deleted in the same change.

## 6. How it was verified

Everything ran in isolated copies of both repositories first, then the same files were applied to the live trees.

| Check | Result |
|---|---|
| API `tsc --noEmit` | 0 errors (baseline 0) |
| API jest, full suite | 139 suites / 2156 tests pass (baseline 142 / 2169: the four provider specs went with the services, one retirement spec was added) |
| API `nest build` | succeeds |
| API ESLint on the changed files | clean |
| Web `tsc --noEmit` | 17 errors — the same 17 as before the removal (chart typings, `communities/new`, `communityService`); none mentions providers |
| Web vitest | 26 files / 329 tests pass |
| Web ESLint on the edited files | clean |
| Web `next build` | succeeds (Next 16.4.6, Turbopack, 96 pages); no `/providers` route in the route table |
| Migration on a throw-away clone of the local `ccb` | applied by TypeORM's own runner on boot together with the development schema sync and the bootstrap: the catalogue, statements and resources match an independent oracle row by row; every other statement is byte-identical; **no table in the database changed shape, no non-log table changed its row count**; a second boot re-activates nothing; `up` → `up` → `down` → `up` in real transactions ends where it started |
| Clone, API live checks | `/providers*` and `/provider-assignments*` → 404 (also when signed in as `SUPER_ADMIN`); `/auth/me/actions` has no Provider code; `/auth/me/nav-catalog` has no Provider Management; `/iam/resources` has no Provider resource; the system administrator policy still opens; meter, bill-run, billing, tariff, SFTP, cooling-agreement and dashboard routes answer 200 |
| Fresh installation (empty database) | migrations + schema sync + seed + default administrator complete; the catalogue has no Provider rows; sign-in and the same routes work |

Tests that keep it removed: `src/modules/provider/provider-management-retirement.spec.ts` (nothing in the seed, the IAM catalogue or `ACTION_CODES` offers the module; no controller serves `/providers*`; nothing but `AppModule` imports the archive module; the migration is non-destructive, idempotent, self-verifying and reversible, against an in-memory stand-in for the database).
