# Canonical navigation URLs — migration package

> **Status: NOT APPLIED.** Nothing in this folder has been run against the `ccb` database. It waits for review and explicit approval (see "Apply" below).

One canonical address per page, in three places that must say the same thing:

| Layer | Where | Status |
|---|---|---|
| Frontend routes | `CCB_Web/app/(protected)/system/**` (System Administration), `.../business/**` (Business Administration) | done |
| Database navigation catalogue | tables `modules`, `sub_modules`, `screens` — column `url` | **this package — not applied** |
| Seed data | `CCB API/src/bootstrap/seed-data.ts` | done (seeds the same addresses; the seeder only creates missing rows, so it never changes an existing database) |

## Files

| File | What it is |
|---|---|
| `canonical-navigation-urls.up.sql` | the migration as plain SQL: 74 explicit `UPDATE`s, before/after checks, left inside an open transaction for you to `COMMIT` |
| `canonical-navigation-urls.down.sql` | the rollback: the exact inverse of every statement |
| `../../src/migrations-pending/1799500000000-CanonicalNavigationUrls.ts` | the same migration for TypeORM, **staged outside `src/migrations`** (the data source only discovers `src/migrations`, so the API will not run it at start) |
| `../../src/bootstrap/canonical-navigation-urls.migration.spec.ts` | keeps the migration, the two SQL files and `seed-data.ts` in step |

## What it does — and does not do

* **Data only, URL only.** It updates `url` on 74 rows (1 module, 35 sub-modules, 38 screens, of which 2 are *fills* of a missing address). No row is deleted or created; ids, parents, display order, names, `isActive`, soft delete, actions, role permissions and policies are not touched.
* **Explicit, never a pattern.** Every row is named by table + code and is changed only while it still holds the expected old value (`url <=> 'old'`). A row that was edited by hand, a row that is missing, and a second run are simply skipped (idempotent).
* `updated_at` of the changed rows moves (MySQL maintains it); nothing else about them does.

### How the rows were classified (74 updated)

| Class | Rows | Rule |
|---|---|---|
| SYSTEM → `/system/**` | 21 | the platform pages and the pages System Administration shares with Business Administration |
| BUSINESS → `/business/**` | 40 | the business pages (including Business Administration's entries that sit under the `SYSTEM_ADMIN` module: e-mail templates, business audit, integrations, invitations); the `DASHBOARD` module becomes the business dashboard |
| RESERVED → the address the page will have | 13 | rows kept for a page that is not built or was decommissioned (Billing Dashboard, Generate Bills, Bill Register, Payments, Service Requests & Tickets, Import Center, Resource Catalog, Document Set Definition, User Overview). They get the canonical address; the web keeps hiding them by code (`HIDDEN_FROM_SIDEBAR`) |

**Reserved rows and their old addresses** (checked against the running production build, 2026-11-26): no page exists behind a reserved address, and the web gives these rows no link at all (`resolveRoute` answers `#` — tested), so nobody is offered one. The old address still redirects (HTTP 307, one hop):
* for Bill Register, Billing Dashboard, Payments, Resource Catalog / Resource, Document Set Definition and User Overview it goes **to the reserved address stored here**, which answers 404 until a page is built (`/business/billing/register`, `/business/billing`, `/business/billing/payments`, `/system/resources`, `/system/document-set-definition`, `/system/users/overview`);
* **Generate Bills is the one difference**: its row stores the reserved `/business/billing/generate`, but the old `/billing/generate` redirects to `/business/billing/bill-runs` — the page that took over its job (a bill run is started from Billing Readiness; this redirect pre-dates this migration and is tested in `billing-generation.test.ts`). Nothing reads the stored address as a link, so the two never meet.

**Left exactly as they are (39 rows):** structural rows with no address of their own (15 — a module header or a sub-module whose *screen* carries the page), the personal `/settings/**` pages (16 — neither administration namespace), and the retired / inactive rows the seed no longer defines (7) plus the soft-deleted `LOV_MASTER` module (1). The full list with the reason for each is at the end of this file.

### Two design decisions for the reviewer

1. **Users, Roles and Policies are one page with two canonical addresses** (`/system/users` and `/business/users`, same for roles and policies). A catalogue row can store one address, so the shared rows store the **System** one and Business Administration's sidebar and in-page links project it (`lib/navigation/shared-pages.ts`). This is the only translation that remains by design.
2. **`/` is no longer a dashboard.** System Administration's dashboard is `/system/dashboard` and Business Administration's is `/business/dashboard`; `/` only leads to the dashboard of the session's context. Consequently the `DASHBOARD` module (the business application's dashboard) now stores `/business/dashboard`.

Analysis note: four structural sub-modules (`BILLING_CYCLE_CONFIG`, `WORKFLOW`, `TARIFF_APPROVAL`, `BILLING_CYCLE_APPROVAL`) keep no address; their screens carry it and the sidebar takes it from there (checked: nothing in the web reads those four as a navigation key).

## Apply (only after approval)

**Take a backup first** (at least these three tables):

```powershell
mysqldump -u root -p ccb modules sub_modules screens > "D:\saran\backup-nav-tables-before-canonical-urls.sql"
```

**Option A — plain SQL** (the script ends inside an open transaction; this commits it):

```powershell
& { Get-Content -Raw "D:\saran\CCB parent\CCB API\docs\navigation-urls\canonical-navigation-urls.up.sql"; "COMMIT;" } | mysql -u root -p ccb
```

or open the file in MySQL Workbench / DBeaver with auto-commit **off**, run it, look at the three result sets (expected: `before` = 74 × `old (not migrated yet)`, `after` = 74 × `canonical`, no rows from the old-address check), then run `COMMIT;`.

**Option B — TypeORM** (moves the file into the folder the data source reads, then runs it):

```powershell
Move-Item "D:\saran\CCB parent\CCB API\src\migrations-pending\1799500000000-CanonicalNavigationUrls.ts" "D:\saran\CCB parent\CCB API\src\migrations\"
cd "D:\saran\CCB parent\CCB API"
npm run migration:run
```

(With `DB_MIGRATIONS_RUN` unset the API also applies it itself at its next start.) Use A **or** B, not both — they do the same thing, and a second run changes nothing.

## Verify afterwards

```sql
-- every active row must hold a canonical address (expected: only the 7 retired rows listed below)
SELECT 'modules' AS t, code, url FROM modules WHERE deleted_at IS NULL AND url IS NOT NULL AND url NOT REGEXP '^/(system|business|settings|profile|administration)(/|$)' AND url <> '/'
UNION ALL SELECT 'sub_modules', code, url FROM sub_modules WHERE deleted_at IS NULL AND url IS NOT NULL AND url NOT REGEXP '^/(system|business|settings|profile|administration)(/|$)'
UNION ALL SELECT 'screens', code, url FROM screens WHERE deleted_at IS NULL AND url IS NOT NULL AND url NOT REGEXP '^/(system|business|settings|profile|administration)(/|$)';
```

## Roll back

```powershell
& { Get-Content -Raw "D:\saran\CCB parent\CCB API\docs\navigation-urls\canonical-navigation-urls.down.sql"; "COMMIT;" } | mysql -u root -p ccb
```

or, if Option B was used, `npm run migration:revert` (reverts the most recent migration — this one, if nothing was applied after it). A rolled-back database works with the current web: it still translates old addresses (next section).

## After the migration: remove the web's transitional translation

`CCB_Web/lib/constants/route-map.ts` keeps ONE clearly marked block (`TRANSITIONAL`) that translates the old addresses a not-yet-migrated database stores. A migrated database never reaches it (`resolveCanonicalRoute` answers first), so once **every** database has been migrated it can be deleted:

1. in `lib/constants/route-map.ts`: the `TRANSITIONAL` section (`ROUTE_CODE_MAP`, `BUSINESS_ROUTE_BY_CODE`, `rewriteShapedRoute`, `rewriteLegacyRoute`, `resolveLegacyCatalogueUrl`) and the imports of the two redirect tables; `resolveRoute` becomes `resolveCanonicalRoute(...) ?? "#"`;
2. the legacy-catalogue tests in `lib/navigation/business-menu.test.ts` ("resolving the legacy URLs the database still stores") and `lib/navigation/navigation-catalogue.fixture.json`;
3. keep `lib/navigation/business-redirects.mjs` and `system-redirects.mjs` — they are the HTTP redirects for old bookmarks and external links.

## Records

### Updated (74)

| Table | ID | Code | Parent | Class | Active | Old URL | New canonical URL |
|---|---|---|---|---|---|---|---|
| modules | 5 | DASHBOARD |  | BUSINESS | yes | `/` | `/business/dashboard` |
| sub_modules | 39 | BILL_RUN_REGISTER | BILLING_MANAGEMENT | BUSINESS | yes | `/billing/bill-run-register` | `/business/billing/bill-runs` |
| sub_modules | 13 | BILLING_READINESS | METER_MANAGEMENT | BUSINESS | yes | `/meters/billing-readiness` | `/business/meter-readings/billing-readiness` |
| sub_modules | 59 | BUSINESS_AUDIT | SYSTEM_ADMIN | BUSINESS | yes | `/system-admin/business-audit` | `/business/audit-log` |
| sub_modules | 52 | COMMUNITY | COMMUNITY_MANAGEMENT | BUSINESS | yes | `/communities` | `/business/communities` |
| sub_modules | 31 | CUSTOMER_LIST | CUSTOMER_MANAGEMENT | BUSINESS | yes | `/customers` | `/business/customers` |
| sub_modules | 11 | DAILY_METER_READINGS | METER_MANAGEMENT | BUSINESS | yes | `/meters/daily-meter-readings` | `/business/meter-readings/daily` |
| sub_modules | 58 | EMAIL_TEMPLATES | SYSTEM_ADMIN | BUSINESS | yes | `/system-admin/email-templates` | `/business/email-templates` |
| sub_modules | 66 | INTEGRATION_SOURCES | SYSTEM_ADMIN | BUSINESS | yes | `/platform/integrations` | `/business/integrations/sources` |
| sub_modules | 23 | MANAGE_INVOICES | BILLING_MANAGEMENT | BUSINESS | yes | `/billing/invoices` | `/business/billing/invoices` |
| sub_modules | 30 | METER_INVENTORY | METER_MANAGEMENT | BUSINESS | yes | `/meters/inventory` | `/business/meters/inventory` |
| sub_modules | 8 | METER_LIST | METER_MANAGEMENT | BUSINESS | yes | `/meters` | `/business/meters` |
| sub_modules | 53 | PROPERTY | COMMUNITY_MANAGEMENT | BUSINESS | yes | `/properties` | `/business/properties` |
| sub_modules | 57 | READING_SOURCES | SYSTEM_ADMIN | BUSINESS | yes | `/platform/integrations/reading-sources` | `/business/integrations/meter-reading-sources` |
| sub_modules | 38 | REGISTRATION_APPROVAL | CUSTOMER_MANAGEMENT | BUSINESS | yes | `/customers/registration-approval` | `/business/customers/registration-approvals` |
| sub_modules | 32 | REGISTRATION_REQUESTS | CUSTOMER_MANAGEMENT | BUSINESS | yes | `/customers/registration-requests` | `/business/customers/registration-requests` |
| sub_modules | 9 | SFTP_MONITOR | METER_MANAGEMENT | BUSINESS | yes | `/meters/sftp-monitor` | `/business/meter-readings` |
| sub_modules | 7 | TARIFF_CONFIG | BUSINESS_ADMIN | BUSINESS | yes | `/admin/business/tariff-config` | `/business/billing-configuration/tariffs` |
| sub_modules | 54 | UNIT | COMMUNITY_MANAGEMENT | BUSINESS | yes | `/units` | `/business/units` |
| sub_modules | 20 | BILL_REGISTER | BILLING_MANAGEMENT | RESERVED | yes | `/billing/register` | `/business/billing/register` |
| sub_modules | 15 | BILLING_DASHBOARD | BILLING_MANAGEMENT | RESERVED | yes | `/billing` | `/business/billing` |
| sub_modules | 17 | GENERATE_BILLS | BILLING_MANAGEMENT | RESERVED | yes | `/billing/generate` | `/business/billing/generate` |
| sub_modules | 29 | IMPORT_CENTER | METER_MANAGEMENT | RESERVED | no | `/meters/import-center` | `/business/meters/import-center` |
| sub_modules | 26 | PAYMENTS | BILLING_MANAGEMENT | RESERVED | yes | `/billing/payments` | `/business/billing/payments` |
| sub_modules | 43 | RESOURCE_CATALOG | SYSTEM_ADMIN | RESERVED | yes | `/system-admin/resources` | `/system/resources` |
| sub_modules | 33 | SERVICE_REQUESTS_TICKETS | CUSTOMER_MANAGEMENT | RESERVED | yes | `/customers/tickets` | `/business/customers/tickets` |
| sub_modules | 6 | ATTRIBUTES | SYSTEM_ADMIN | SYSTEM | yes | `/system-admin/attributes` | `/system/business-parameters` |
| sub_modules | 5 | LFM | SYSTEM_ADMIN | SYSTEM | yes | `/system-admin/lov-master` | `/system/lookup-values` |
| sub_modules | 60 | PLATFORM_ADMINISTRATORS | SYSTEM_ADMIN | SYSTEM | yes | `/system-admin/users` | `/system/users` |
| sub_modules | 63 | PLATFORM_AUDIT | SYSTEM_ADMIN | SYSTEM | yes | `/platform/audit/logs` | `/system/audit-log` |
| sub_modules | 64 | PLATFORM_CONFIGURATION | SYSTEM_ADMIN | SYSTEM | yes | `/platform/settings/smtp` | `/system/settings/smtp` |
| sub_modules | 65 | PLATFORM_OPERATIONS | SYSTEM_ADMIN | SYSTEM | yes | `/platform/system-health` | `/system/operations/health` |
| sub_modules | 62 | PLATFORM_POLICIES | SYSTEM_ADMIN | SYSTEM | yes | `/system-admin/policies` | `/system/policies` |
| sub_modules | 61 | PLATFORM_ROLES | SYSTEM_ADMIN | SYSTEM | yes | `/system-admin/roles` | `/system/roles` |
| sub_modules | 42 | POLICY_MANAGEMENT | SYSTEM_ADMIN | SYSTEM | yes | `/system-admin/policies` | `/system/policies` |
| sub_modules | 3 | ROLE_MANAGEMENT | SYSTEM_ADMIN | SYSTEM | yes | `/system-admin/roles` | `/system/roles` |
| screens | 13 | BILLING_CYCLE | BILLING_CYCLE_CONFIG | BUSINESS | yes | `/admin/business/billing-cycle` | `/business/billing-configuration/cycles` |
| screens | 38 | BILLING_CYCLE_APPROVAL | BILLING_CYCLE_APPROVAL | BUSINESS | yes | `/finance/billing-cycle-approval` | `/business/finance/billing-cycle-approvals` |
| screens | 32 | BILLING_READINESS | BILLING_READINESS | BUSINESS | yes | `/meters/billing-readiness` | `/business/meter-readings/billing-readiness` |
| screens | 35 | BILLING_READINESS_BILL_RUN | BILL_RUN_REGISTER | BUSINESS | yes | `/billing/bill-run-register` | `/business/billing/bill-runs` |
| screens | 57 | BUSINESS_AUDIT | BUSINESS_AUDIT | BUSINESS | yes | `/system-admin/business-audit` | `/business/audit-log` |
| screens | 9 | COMMUNITY | COMMUNITY_MANAGEMENT | BUSINESS | yes | `/communities` | `/business/communities` |
| screens | 23 | CUSTOMER | CUSTOMER_MANAGEMENT | BUSINESS | yes | `/customers` | `/business/customers` |
| screens | 42 | DAILY_METER_READINGS | DAILY_METER_READINGS | BUSINESS | yes | `/meters/daily-meter-readings` | `/business/meter-readings/daily` |
| screens | 56 | EMAIL_TEMPLATES | EMAIL_TEMPLATES | BUSINESS | yes | `/system-admin/email-templates` | `/business/email-templates` |
| screens | 64 | INTEGRATION_SOURCES | INTEGRATION_SOURCES | BUSINESS | yes | `/platform/integrations` | `/business/integrations/sources` |
| screens | 22 | METER_INVENTORY | METER_INVENTORY | BUSINESS | yes | `/meters/inventory` | `/business/meters/inventory` |
| screens | 20 | METER_LIST | METER_LIST | BUSINESS | yes | `/meters` | `/business/meters` |
| screens | 10 | PROPERTY | COMMUNITY_MANAGEMENT | BUSINESS (fill) | yes | *(null)* | `/business/properties` |
| screens | 55 | READING_SOURCES | READING_SOURCES | BUSINESS | yes | `/platform/integrations/reading-sources` | `/business/integrations/meter-reading-sources` |
| screens | 30 | REGISTRATION_APPROVAL | REGISTRATION_APPROVAL | BUSINESS | yes | `/customers/registration-approval` | `/business/customers/registration-approvals` |
| screens | 24 | REGISTRATION_REQUESTS | REGISTRATION_REQUESTS | BUSINESS | yes | `/customers/registration-requests` | `/business/customers/registration-requests` |
| screens | 31 | SFTP_MONITOR | SFTP_MONITOR | BUSINESS | yes | `/meters/sftp-monitor` | `/business/meter-readings` |
| screens | 27 | TARIFF_APPROVAL | TARIFF_APPROVAL | BUSINESS | yes | `/finance/tariff-approval` | `/business/finance/tariff-approvals` |
| screens | 17 | TARIFF_CONFIG | TARIFF_CONFIG | BUSINESS | yes | `/admin/business/tariff-config` | `/business/billing-configuration/tariffs` |
| screens | 11 | UNIT | COMMUNITY_MANAGEMENT | BUSINESS (fill) | yes | *(null)* | `/business/units` |
| screens | 39 | WORKFLOW | WORKFLOW | BUSINESS | yes | `/admin/business/workflow` | `/business/billing-configuration/workflows` |
| screens | 37 | BILL_REGISTER_SCREEN | BILL_REGISTER | RESERVED | yes | `/billing/register` | `/business/billing/register` |
| screens | 26 | DOCUMENT_SET_DEFINITION | DOCUMENT_SET_DEFINITION | RESERVED | yes | `/system-admin/document-set-definition` | `/system/document-set-definition` |
| screens | 21 | IMPORT_CENTER | IMPORT_CENTER | RESERVED | no | `/meters/import-center` | `/business/meters/import-center` |
| screens | 41 | RESOURCE | RESOURCE_CATALOG | RESERVED | yes | `/system-admin/resources` | `/system/resources` |
| screens | 25 | SERVICE_REQUESTS_TICKETS | SERVICE_REQUESTS_TICKETS | RESERVED | yes | `/customers/tickets` | `/business/customers/tickets` |
| screens | 2 | USER_OVERVIEW | USER_MANAGEMENT | RESERVED | yes | `/system-admin/users/overview` | `/system/users/overview` |
| screens | 18 | ATTRIBUTES | ATTRIBUTES | SYSTEM | yes | `/system-admin/attributes` | `/system/business-parameters` |
| screens | 19 | LFM | LFM | SYSTEM | yes | `/system-admin/lov-master` | `/system/lookup-values` |
| screens | 58 | PLATFORM_ADMINISTRATORS | PLATFORM_ADMINISTRATORS | SYSTEM | yes | `/system-admin/users` | `/system/users` |
| screens | 61 | PLATFORM_AUDIT | PLATFORM_AUDIT | SYSTEM | yes | `/platform/audit/logs` | `/system/audit-log` |
| screens | 62 | PLATFORM_CONFIGURATION | PLATFORM_CONFIGURATION | SYSTEM | yes | `/platform/settings/smtp` | `/system/settings/smtp` |
| screens | 63 | PLATFORM_OPERATIONS | PLATFORM_OPERATIONS | SYSTEM | yes | `/platform/system-health` | `/system/operations/health` |
| screens | 60 | PLATFORM_POLICIES | PLATFORM_POLICIES | SYSTEM | yes | `/system-admin/policies` | `/system/policies` |
| screens | 59 | PLATFORM_ROLES | PLATFORM_ROLES | SYSTEM | yes | `/system-admin/roles` | `/system/roles` |
| screens | 40 | POLICY | POLICY_MANAGEMENT | SYSTEM | yes | `/system-admin/policies` | `/system/policies` |
| screens | 12 | ROLE | ROLE_MANAGEMENT | SYSTEM | yes | `/system-admin/roles` | `/system/roles` |
| screens | 4 | USER_LIST | USER_MANAGEMENT | SYSTEM | yes | `/system-admin/users` | `/system/users` |

### Left unchanged

| Table | ID | Code | Url | Active | Why |
|---|---|---|---|---|---|
| modules | 7 | COMMUNITY_MANAGEMENT | *(null)* | yes | structural (no url of its own) |
| modules | 11 | LOV_MASTER | `/lov-master` | yes (soft-deleted) | soft-deleted: preserved |
| modules | 12 | METER_MANAGEMENT | *(null)* | yes | structural (no url of its own) |
| modules | 14 | CUSTOMER_MANAGEMENT | *(null)* | yes | structural (no url of its own) |
| modules | 13 | BILLING_MANAGEMENT | *(null)* | yes | structural (no url of its own) |
| modules | 6 | SYSTEM_ADMIN | *(null)* | yes | structural (no url of its own) |
| modules | 10 | BUSINESS_ADMIN | *(null)* | yes | structural (no url of its own) |
| modules | 18 | PROVIDER_MANAGEMENT | `/providers` | no | inactive/retired and no longer seeded: preserved |
| modules | 15 | FINANCE | *(null)* | yes | structural (no url of its own) |
| modules | 16 | PERSONAL_SETTINGS | *(null)* | yes | structural (no url of its own) |
| modules | 17 | SECURITY_SETTINGS | *(null)* | yes | structural (no url of its own) |
| sub_modules | 2 | USER_MANAGEMENT | *(null)* | yes | structural (no url of its own) |
| sub_modules | 34 | DOCUMENT_SET_DEFINITION | *(null)* | yes | structural (no url of its own) |
| sub_modules | 55 | DEVELOPMENT | `/developments` | no | inactive/retired and no longer seeded: preserved |
| sub_modules | 56 | PHASE | `/phases` | no | inactive/retired and no longer seeded: preserved |
| sub_modules | 4 | BILLING_CYCLE_CONFIG | `` | yes | structural (no url of its own) |
| sub_modules | 41 | WORKFLOW | *(null)* | yes | structural (no url of its own) |
| sub_modules | 35 | TARIFF_APPROVAL | *(null)* | yes | structural (no url of its own) |
| sub_modules | 40 | BILLING_CYCLE_APPROVAL | *(null)* | yes | structural (no url of its own) |
| sub_modules | 44 | SETTINGS_PROFILE | `/settings/profile` | yes | personal settings (/settings/** is neither administration namespace) |
| sub_modules | 45 | SETTINGS_APPEARANCE | `/settings/appearance` | yes | personal settings (/settings/** is neither administration namespace) |
| sub_modules | 46 | SETTINGS_REGIONAL | `/settings/regional` | yes | personal settings (/settings/** is neither administration namespace) |
| sub_modules | 47 | SETTINGS_DISPLAY | `/settings/display` | yes | personal settings (/settings/** is neither administration namespace) |
| sub_modules | 48 | SETTINGS_NOTIFICATIONS | `/settings/notifications` | yes | personal settings (/settings/** is neither administration namespace) |
| sub_modules | 49 | SETTINGS_PASSWORD | `/settings/security/password` | yes | personal settings (/settings/** is neither administration namespace) |
| sub_modules | 50 | SETTINGS_SESSIONS | `/settings/security/sessions` | yes | personal settings (/settings/** is neither administration namespace) |
| sub_modules | 51 | SETTINGS_LOGIN_HISTORY | `/settings/security/history` | yes | personal settings (/settings/** is neither administration namespace) |
| screens | 43 | SETTINGS_PROFILE | `/settings/profile` | yes | personal settings (/settings/** is neither administration namespace) |
| screens | 44 | SETTINGS_APPEARANCE | `/settings/appearance` | yes | personal settings (/settings/** is neither administration namespace) |
| screens | 45 | SETTINGS_REGIONAL | `/settings/regional` | yes | personal settings (/settings/** is neither administration namespace) |
| screens | 46 | SETTINGS_DISPLAY | `/settings/display` | yes | personal settings (/settings/** is neither administration namespace) |
| screens | 47 | SETTINGS_NOTIFICATIONS | `/settings/notifications` | yes | personal settings (/settings/** is neither administration namespace) |
| screens | 48 | SETTINGS_PASSWORD | `/settings/security/password` | yes | personal settings (/settings/** is neither administration namespace) |
| screens | 49 | SETTINGS_SESSIONS | `/settings/security/sessions` | yes | personal settings (/settings/** is neither administration namespace) |
| screens | 50 | SETTINGS_LOGIN_HISTORY | `/settings/security/history` | yes | personal settings (/settings/** is neither administration namespace) |
| screens | 51 | DEVELOPMENT | `/developments` | no | inactive/retired and no longer seeded: preserved |
| screens | 52 | PHASE | `/phases` | no | inactive/retired and no longer seeded: preserved |
| screens | 53 | PROVIDER | `/providers` | no | inactive/retired and no longer seeded: preserved |
| screens | 54 | PROVIDER_ASSIGNMENT | `/providers/assignments` | no | inactive/retired and no longer seeded: preserved |
