# RBAC staged migrations — real-database verification plan

**Status: nothing in this plan has been run.** No migration was executed, no database was connected to, and nothing here may touch the real `ccb` database without an explicit approval at the gates in §6.
Applies to the two RBAC migrations staged in `src/migrations-pending/` (a file there is never auto-run): `1799200000000-AddRbacScopes` and `1799300000000-RetirePlatformRolePolicyPermissions`.
(`1799100000000-AddEmailEventBindings` is independent — see EMAIL_ARCHITECTURE.md; the order below is simply timestamp order.) Background: [PLATFORM_RBAC.md](PLATFORM_RBAC.md) §8, §8.1, §8.2.

## 1. What each migration does

| Migration | Effect on the database |
|---|---|
| `1799200000000-AddRbacScopes` | `CREATE TABLE IF NOT EXISTS rbac_scopes`; **rewrites any legacy `scope='PLATFORM'` row to `'SYSTEM'`**; backfills `SYSTEM` rows for the roles `SUPER_ADMIN`, `SYSTEM_ADMIN` and the policies `SUPER_ADMIN Policy`, `SYSTEM_ADMIN Policy` (exact, case-sensitive names; policies must be `is_system=1`; live rows only). Touches no other table. |
| `1799300000000-RetirePlatformRolePolicyPermissions` | Carries the 8 retired `PLATFORM_ROLE_*` / `PLATFORM_POLICY_*` grants over to `VIEW/CREATE/EDIT/DELETE_ROLE|POLICY` **only in System-scope managed policies**; only strips them everywhere else; marks the 8 `actions`, 2 `screens`, 2 `sub_modules` inactive; soft-deletes the 2 `resources`. Reads `rbac_scopes` (both `SYSTEM` and legacy `PLATFORM`) if the table exists. |

## 2. Review findings

| # | Risk | Status |
|---|---|---|
| R1 | `rbac_scopes` may already exist with **legacy `PLATFORM` rows** (TypeORM `synchronize` on a development machine creates it from the entity, and boot writes rows). After the scope was renamed to `SYSTEM`, those rows must still classify roles/policies as System, or System roles would look like business roles. | Fixed in code: every read accepts `SYSTEM` + legacy `PLATFORM` (`SYSTEM_SCOPE_STORED_VALUES`: scope service, audit-trail SQL, retirement migration, maintenance script). The app writes `SYSTEM` only and never rewrites legacy rows by itself. Migration `1799200000000` normalises them. |
| R2 | `1799200000000` is **already recorded in `migrations`** (applied earlier) with legacy rows: editing the file will not re-run it. | Read-compat keeps behaviour correct; normalise with the one statement in §5 (needs approval). Detect with Q1. |
| R3 | MySQL DDL (`CREATE TABLE`) is auto-committed and cannot be rolled back. | Safe to re-run (`IF NOT EXISTS`, idempotent backfill and rewrite, primary key `(entity_kind, entity_id)` rules out collisions). A failure after the CREATE leaves an empty table; re-running completes it. |
| R4 | Name matching must be exact: the column collation is case-/accent-insensitive. | Backfill uses `BINARY` matching; look-alikes (`super_admin`) and soft-deleted rows are excluded (covered by `add-rbac-scopes.migration.spec`). Verify with Q4/Q5. |
| R5 | **Auto-apply hazard**: a file moved into `src/migrations/` runs at the next start of *any* API process (`DB_MIGRATIONS_RUN` defaults true), `nest start --watch` included; a stale `dist/src/migrations/*.js` keeps running after its source is removed. | Procedure in §6 (stop the watcher, clean stale `dist`, one controlled start). |
| R6 | `1799300000000` translates a grant only where it was effective (System-scope managed policy). Mis-classifying a business policy as System would **widen** a business role. | Classification = the two system policies by exact name + `rbac_scopes` rows. Verify with Q6/Q8 and the before/after comparison in §4.5. |
| R7 | `down()` is partial by design: `1799200000000` refuses once a custom System role/policy is recorded; `1799300000000` restores catalogue rows only, **not** statements. | Rollback of data = restore the backup (§6). |
| R8 | `policy_statements.actions` is a JSON column; drivers return an array or a string. | Both handled (`parseActions`); confirm on the real MySQL version during the rehearsal. |
| R9 | Soft-deleting `resources` keeps the unique `code` index occupied. | Intended: the retired codes are never re-created. |

## 3. Read-only pre-flight on the real database (after approval G1)

Run in a `START TRANSACTION READ ONLY` session, SELECT only; host must be localhost/DEV as per project deployment rules. Save every result.

* **Q1** `SELECT name, timestamp FROM migrations WHERE name LIKE '%RbacScopes%' OR name LIKE '%RetirePlatform%' OR name LIKE '%EmailEventBindings%';` — expected: no rows (not applied). Any row → R2.
* **Q2** `SELECT table_name, create_time FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'rbac_scopes';` — exists? (created by `synchronize`?)
* **Q3** `SELECT entity_kind, scope, COUNT(*) FROM rbac_scopes GROUP BY entity_kind, scope;` (if Q2) — expect `PLATFORM` and/or `SYSTEM` only; any `BUSINESS`/other value is unexpected.
* **Q4** `SELECT id, role_name, deleted_at FROM roles WHERE role_name IN ('SUPER_ADMIN','SYSTEM_ADMIN','BUSINESS_ADMIN');` and the look-alike check `… WHERE role_name IN ('SUPER_ADMIN','SYSTEM_ADMIN') AND BINARY role_name NOT IN ('SUPER_ADMIN','SYSTEM_ADMIN');` — expect no look-alike.
* **Q5** `SELECT id, name, is_system, deleted_at FROM policies WHERE name IN ('SUPER_ADMIN Policy','SYSTEM_ADMIN Policy','BUSINESS_ADMIN Policy');`
* **Q6** retired codes still granted: `SELECT ps.id, ps.policyId, p.name, p.is_system, r.code AS resource, ps.actions FROM policy_statements ps JOIN policies p ON p.id=ps.policyId LEFT JOIN resources r ON r.id=ps.resourceId WHERE ps.deleted_at IS NULL AND (JSON_SEARCH(ps.actions,'one','PLATFORM\\_ROLE\\_%') IS NOT NULL OR JSON_SEARCH(ps.actions,'one','PLATFORM\\_POLICY\\_%') IS NOT NULL);` — repeat on `role_inline_policy_statements` and `user_inline_policy_statements`. Classify each row: system policy / custom System / business / inline.
* **Q7** retired catalogue rows: `actions` (`code LIKE 'PLATFORM\\_ROLE\\_%' OR code LIKE 'PLATFORM\\_POLICY\\_%'`), `screens`/`sub_modules` (`code IN ('PLATFORM_ROLES','PLATFORM_POLICIES')`), `resources` (`code IN ('PLATFORM_ROLE','PLATFORM_POLICY')`) with `isActive` / `deleted_at`.
* **Q8** custom System policies/roles (if Q2): `SELECT s.entity_kind, s.entity_id, s.scope FROM rbac_scopes s;` joined to names.
* **Q9** mixed-scope accounts: `scripts/maintenance/audit-iam-rbac.ts` (read-only) section 5 must read "clean" (PLATFORM_RBAC.md §16).
* **Q10** baseline snapshot to files: counts of `roles`, `policies`, `role_policies`, `user_roles`, live `policy_statements`; the full `policy_statements` and `rbac_scopes` rows; and, per role, the set of granted action codes (union of its policies' statements) — the "before" side of §4.5.

## 4. Rehearsal on a throw-away clone — never on the real database

Use the recipe in the project notes (`reference-ccb-throwaway-db-e2e`): clone `ccb` into `ccb_rbac_verify_<ts>` with `mysql2` (`FOREIGN_KEY_CHECKS=0`, skip `refresh_tokens`, `user_devices`, `user_login_history`, `audit_logs`, `customer_activation_tokens`, copy only non-generated columns; in the clone set `integration_sources.enabled=0`, delete `account_invitations`, boot with `SMTP_HOST=127.0.0.1 SMTP_PORT=1`), give a SUPER_ADMIN, a SYSTEM_ADMIN and a BUSINESS_ADMIN user throw-away passwords **in the clone only**, `DROP DATABASE` in `finally`.

**4.1 Three starting states** (build each from a fresh clone): **S0** the clone as it is; **S1** S0 + `rbac_scopes` created the way `synchronize` does, holding legacy `PLATFORM` rows for the two roles, the two system policies and one custom System role + policy; **S2** S1 + a custom System policy listing `PLATFORM_ROLE_VIEW/EDIT`, a business policy listing `PLATFORM_ROLE_VIEW`, and a role inline policy listing `PLATFORM_POLICY_VIEW`.

**4.2 Run** from a *copy* of the API tree (scratch folder, never the working tree) with the two files moved into its `src/migrations/`: env `DB_DATABASE=<clone> DB_SYNCHRONIZE=false DB_MIGRATIONS_RUN=false`, then `npm run migration:show`, `npm run migration:run` (both pending migrations, timestamp order), `npm run migration:show` again.

**4.3 SQL checks after the run** — `rbac_scopes` has no `PLATFORM` row and holds exactly the legacy rows converted + the 4 protected rows (no duplicates); `migrations` records both; Q6 returns nothing live; Q7 rows inactive / soft-deleted; SYSTEM_ADMIN policy statements = catalogue-derived (S2: the custom System policy now lists `VIEW_ROLE`, `EDIT_ROLE` on resource `ROLE`; the business policy and the inline policy lost the retired code and gained nothing); counts of roles/policies/role_policies/user_roles unchanged.

**4.4 Idempotency and rollback** — run both again (no row changes); `migration:revert` on `1799300000000` (catalogue rows come back, statements do not) and on `1799200000000` (refused while a custom System role exists; allowed after removing it in the clone).

**4.5 Authorization must not change** — boot the API on the clone (second port, `ts-node -T -r tsconfig-paths/register src/main.ts`, overrides above) **before** and **after** the migrations, in each state, and record for each persona (`SUPER_ADMIN`, `SYSTEM_ADMIN`, `BUSINESS_ADMIN`, the custom System role, a delegated business role): `GET /auth/me/actions`, `GET /roles`, `GET /iam/policies/list`, `GET /iam/resources` (200 for SUPER_ADMIN/SYSTEM_ADMIN, 403 for BUSINESS_ADMIN), `GET /audit-logs` vs `GET /business-audit-logs` (rows about a System role stay in the System trail), plus SUPER_ADMIN with `?scope=system`, `?scope=business` and the old `?scope=platform`. **Pass rule:** no persona gains a code; System personas keep every role/policy-management code they effectively had (translated); the three administrator flows behave as in `iam-admin-access-flows.spec`.

## 5. One-statement normalisation for an already-applied `1799200000000` (R2) — only after approval

```sql
UPDATE rbac_scopes SET scope = 'SYSTEM' WHERE scope = 'PLATFORM';
```
Idempotent and collision-free (primary key is `(entity_kind, entity_id)`). Not needed for correctness (reads accept both) — it only retires the compatibility value.

## 6. Gates and the real-database promotion

* **G1** approve this plan → run §3 read-only. **G2** approve the rehearsal results (§4 all green, results kept). **G3** approve promotion for a named window. **G4** approve cleanup (remove `LEGACY_SYSTEM_SCOPE_VALUE`) once Q3 shows only `SYSTEM`.
* **Promotion steps (G3):** take a full backup first (no `mysqldump` on this machine: Workbench or a `mysql2` export) and verify it restores into a scratch schema; stop every `nest start --watch` / API process on that database and delete stale `dist/src/migrations/*.js` (see `reference-ccb-stale-dist-migrations`); move the two files into `src/migrations/`; start the API **once** (or `npm run migration:run`) and watch the log; repeat §4.3 and the §4.5 smoke on the real instance (read-only calls); keep the backup until G4. **Rollback = restore the backup** — DDL is not transactional and `down()` does not restore statements.

## 7. What cannot work until the migrations are applied

* `1799200000000`: platform/System roles and policies *other than* SUPER_ADMIN and SYSTEM_ADMIN cannot be created (503 naming the migration); legacy rows keep working through read-compat.
* `1799300000000`: a **custom** System role granted role/policy management through the retired twins cannot use those pages until its policy is translated (or re-edited); retired catalogue rows, if the API ever created them, stay in the database (cosmetic).
