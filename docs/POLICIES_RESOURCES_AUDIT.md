# Admin Console — Policies & Resources audit (2026-11-23)

Scope: the whole IAM catalogue — modules → sub-modules → screens → actions, the 23 IAM resources, the three access levels, policies, role/user
inline policies and the role ↔ policy attachments — compared with what the API enforces (`@Permission`, `@SourceOnlyMasterData`, service checks)
and what the web gates on. Read-only first; one soft migration afterwards (`1799010000000-RetirePermissionCodesWithoutEnforcement`).

## 1. What was reviewed (local `ccb`)

| Item | Count |
|---|---|
| Modules | 12 (10 active) |
| Sub-modules | 42 (39 active) |
| Screens | 41 (36 active) |
| Actions (permission codes) | 159 rows — 118 active before, 109 after; 104 offered by the catalogue |
| IAM resources | 23 (27 rows, 4 soft-deleted earlier) |
| Access levels | 3, presentation-only (`action-presentation.ts`): Read 32 · Write 80 → 71 · Manage access 1 |
| Policies | 17 (14 live, 1 system-managed); statements: 51 policy + 17 role-inline + 8 user-inline |
| Roles / role–policy attachments | 24 / 30 |
| Legacy `role_permissions` | 204 rows (inert — authorization is policy-only) |

Access Level is not a stored value: `getAccessLevel(code)` derives it from the code (`VIEW_*` / `*_VIEW` → Read; `MANAGE_APPROVERS`, `ATTACH_POLICY`,
`DETACH_POLICY`, `MANAGE_PERMISSIONS` → Manage access; everything else → Write). No access level was changed and none was invented.

## 2. Duplicates

Compared by function, not name. No two actions gate the same capability (earlier consolidations `1792800000000`, `1793100000000` already
folded those). Remaining structural pairs, **not changed** (the navigation and permission tree depend on them; the Policy picker already hides the
repeat): screen `COMMUNITY` / `PROPERTY` / `UNIT` (module-level) vs sub-module of the same name under Community Management.

## 3. Corrected

**Nine permission codes that nothing checks any more** were grantable as "Write" access, so a policy author who ticked *Edit / Delete / Change status*
for Community, Property or Unit believed they had granted it while the server ignored the grant (those entities are synced, read-only master data;
their update / delete / status routes are gone and the web has no screen for them):

`EDIT_COMMUNITY`, `DELETE_COMMUNITY`, `COMMUNITY_STATUS`, `EDIT_PROPERTY`, `DELETE_PROPERTY`, `PROPERTY_STATUS`, `EDIT_UNIT`, `DELETE_UNIT`, `UNIT_OCCUPANCY`.

Evidence: grep of every controller / service / web file — each appears only in the seed, the catalogue, `ACTION_CODES`, the web `PERMISSIONS`
constants and comments. Community / Property / Unit now offer View, Create, Import (+ the two cooling-service codes for Unit).

Migration `1799010000000` (soft, idempotent, self-verifying; only SELECT / UPDATE):
1. `actions.isActive = 0` for the nine (rows kept; the seed never re-activates an existing row).
2. The nine codes are removed from every statement in `policy_statements`, `role_inline_policy_statements`, `user_inline_policy_statements`
   (a statement left empty is soft-deleted; none was emptied).
3. Live `policy_statements` under an already soft-deleted policy are soft-deleted (`removePolicy` already removes statements with the policy; these
   pre-date that rule): #103 (policy 73), #110, #111 (policy 76) — all test residue from October.
4. Sub-module `USER_MANAGEMENT` renamed "User Mangement" → "User Management" (seed fixed too).

Pre-state recorded for a manual restore (local `ccb`, before the migration): the nine codes were held by `policy_statements` 66 (community trio),
67 (property trio), 68 (unit trio), 108, 110 (community), 111 (property); `role_inline_policy_statements` 1–6, 8–13, 15, 16 (community trio);
`user_inline_policy_statements` 92, 93 (community trio). 66 / 67 / 68 are the system administrator policy, so no role lost a real capability.

Code removed with them: `ACTION_CODES`, seed `ACTIONS`, `resource-catalog.ts`, web `PERMISSIONS` (nine entries); stale comments in the three
controllers. `permission-codes-retirement.spec.ts` pins all of it, **and** pins the set of catalogue codes still not referenced by any runtime code,
so a new unenforced code cannot be added silently.

## 4. Deliberately not changed (decisions, not defects)

- `CREATE_` / `IMPORT_` for Community / Property / Unit: routes exist, decorated, but `@SourceOnlyMasterData` always answers 403.
- `METER_INVENTORY_DELETE`, `BILL_RUN_HISTORICAL_SUBMIT`, `BILL_RUN_HISTORICAL_APPROVE`, `VIEW_SERVICE_REQUESTS_TICKETS`: documented as reserved
  in `SECURITY_HARDENING.md` §6. `BILL_RUN_HISTORICAL_*` exist in the database with real grants but not in the seed (a fresh install lacks them);
  `HISTORICAL_APPROVE` is also in the SUPER_ADMIN-never-approves set, which has specs of its own.
- `SETTINGS_PROFILE_VIEW`, `SETTINGS_APPEARANCE_VIEW`, `SETTINGS_PASSWORD_VIEW`: catalogued, referenced by no route.
- Export actions (`METER_EXPORT`, `METER_INVENTORY_EXPORT`, …) are Write by design (documented in `action-presentation.ts`).

## 5. Findings left for a business answer

See the report: resource `METER_READING` (one Write action, no Read action, granted by no policy); policy 72 "RENAME ME (original name lost)" with the
repair-marker statement #101 attached to the Admin role (the original grant is unrecoverable); user-inline statement #88 granting the
SUPER_ADMIN-only `USER` resource; naming typos in data ("Tarrif", "Cheif_Officer", E2E residue policies / roles / users); LOV naming across
Attributes / Lookup Field Master / List of Values; empty-by-design sub-modules and screens; 40 inert legacy `role_permissions` rows.

## 6. Verification

- The migration file was picked up by the running dev API (hot reload, `DB_MIGRATIONS_RUN` on) and **applied to the real local `ccb` within minutes**,
  before any clone test (migrations table id 101; `1799000000000` was applied the same way, id 100). Read-only check of the real database
  afterwards: the nine action rows inactive and none deleted; no statement in the three tables holds a retired code; the 22 touched statements
  (6 policy, 14 role-inline, 2 user-inline) each lost exactly the three codes and are still live; #103 / #110 / #111 soft-deleted with content
  unchanged; #101 (live repair marker), #77 / #114 (`METER_INVENTORY_DELETE`) untouched; sub-module renamed; roles 24, attachments 30, legacy
  `role_permissions` 204, action rows 159 — unchanged.
- Replay on a throw-away clone of `ccb` (pre-state rebuilt from the recorded pre-check, migration row forgotten, API booted dev-like, clone dropped
  afterwards): effective permission codes of all 28 roles and 3 users with inline policies = before minus the retired codes only; 22 statements
  rewritten, none emptied, 3 orphans soft-deleted; no row deleted or added; second-run idempotence is covered by the spec.
- Clone API (29 checks, all pass): the Policy catalogue offers View / Create / Import (+ cooling for Unit) and none of the nine; a policy that
  grants `EDIT_COMMUNITY` / `UNIT_OCCUPANCY` / `DELETE_PROPERTY` is refused (400), one with the remaining actions is created; the OPERATIONS
  role keeps `VIEW_COMMUNITY` (200) while a user without it gets 403 on communities, properties and units; create answers 403, update / delete
  answer 404; Bill Run view and SUPER_ADMIN-only policy administration authorize as before; the navigation catalogue reads "User Management".
- Browser (Playwright, `:3000` web + clone API): Policy editor — Community, Property, Unit cards offer Read (1) / Write (2), Read (1) / Write (2),
  Read (2) / Write (3) and none of the nine; no page error.
- API: `tsc` clean; full jest 199 suites / 3,128 tests pass (incl. `permission-codes-retirement.spec.ts`, 11 tests). Web: vitest 55 files / 659
  tests pass; `tsc` shows no error caused by this change (the remaining ones are the stale `.next/types` validator for deleted pages, the chart
  typings and `lib/services/communityService.ts(184)` — none touches a permission constant or a file this change edited).
