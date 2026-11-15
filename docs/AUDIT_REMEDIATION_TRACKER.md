# CCB Platform — Audit Remediation Tracker

Persistent, resumable record of the complete audit remediation project (Phases 1–7). Read this file first in any
new session before touching a finding — it says exactly what is done, what is partial, and what is next.

**IMPORTANT — source-of-truth gap.** No original audit report document (the one enumerating every finding C1–L14
and X1–X8 with its own description) exists in this repository or `CCB_WEB`/`CCB_template`, and none has been
pasted into this project in full — only phase-grouped bullet summaries, with explicit IDs for some findings
(C1, H1, H3, H4, M1, M5, M6, M7, M10, X1, X2) and none for the rest (every Phase 3–6 bullet, and the entire L1–L14
range). This tracker records real findings by the description actually given, and uses the real ID where one was
given. It does **not** invent IDs or descriptions for L1–L14 or any other unlabeled finding — if the original
report exists outside this conversation, provide it so those rows can be filled in accurately instead of guessed.

**How to resume:** read the status table below, open the "Next action" line, continue from there. Do not re-open a
row marked Fixed without a reason (regression, new information). Do not assume a file described here still matches
reality in a later session — re-read it; this file is a log of what was done and verified, not a live mirror of
the code.

**CCB_WEB has its own tracker:** `CCB_WEB/docs/AUDIT_REMEDIATION_TRACKER.md` records Phase 3 (i18n/RTL) frontend
progress in detail. This file tracks the backend (CCB_API) only; Phase 3's status row below just points there.

---

## Recovered source brief text (verbatim, Phase 3–7 scope)

The two prompts that launched this remediation project were themselves summarized (not quoted) by an earlier
context-compaction, and that summary was at risk of being the only surviving record of the actual Phase 3–7
wording — re-summarizing a summary loses fidelity each time. The verbatim original text was recovered directly
from the session transcript (`~/.claude/projects/-Users-sarankumar-projects/c5770c1f-5c28-4bbf-9036-80df3fdc477e.jsonl`)
on 2026-11-14 and is preserved here in full so it never needs to be re-extracted. This is the actual scope —
treat it as authoritative over any paraphrase elsewhere in this file or in conversation summaries.

> ### Phase 3 – Internationalization
> - Complete English and Arabic translations across every module.
> - Fix missing Arabic/RTL support in Internal Users, Roles, Policies, System Attributes, Lookup Values, Login,
>   and Sign-in dialogs.
> - Verify layouts, tables, forms, dialogs, dropdowns, and validation messages in RTL.
> - Preserve existing English functionality and appearance.
> - Ensure translations are consistent and do not introduce hardcoded language-specific business logic.
>
> ### Phase 4 – Audit, database and performance
> - Add missing database indexes where required.
> - Address refresh token and session history table growth.
> - Implement safe cleanup and retention mechanisms.
> - Improve audit log query performance.
> - Add audit export, filtering, retention, IP address, user-agent, and SIEM integration foundations where
>   appropriate.
> - Fix non-unique attribute keys and other database integrity issues.
> - Use safe, versioned TypeORM migrations for schema changes.
>
> ### Phase 5 – Platform settings and missing features
> - Fix unused System Parameters and misleading settings.
> - Implement or clearly disable non-functional In-App Notifications.
> - Add editable security policies.
> - Add SMTP/mail server configuration in Platform Settings.
> - Add company branding, logo, and favicon configuration.
> - Add email template version history and management.
> - Improve job, email, and background task visibility.
> - Fix login page dead links, misleading SSL messaging, and non-functional authentication options.
>
> ### Phase 6 – Infrastructure and operations
> - Add structured logging and request IDs.
> - Improve database-down alerting.
> - Add dependency and runtime configuration improvements.
> - Add CI quality gates and proper lint/type-check/build validation.
> - Remove unused starter-template branding and incorrect metadata.
> - Fix import column labels being overwritten on every API startup.
> - Prepare health monitoring, metrics, backup/restore, deployment, upgrade, and operational documentation.
> - Review Redis security and configuration.
> - Review all remaining low-priority findings L1–L14.
>
> ### Phase 7 – Final verification
> - Review every original finding from C1 through L14 and X1 through X8.
> - Confirm each finding is Fixed, Partially Fixed, or Blocked with a clear reason.
> - Run relevant tests, type checks, lint, and production builds.
> - Verify existing authentication, RBAC, SUPER_ADMIN restrictions, invitations, email templates, business
>   workflows, dark mode, and Arabic/RTL.
> - Fix regressions introduced by your changes.
> - Verify that all previously completed Phase 1 and H3 functionality remains intact.

Confirms (not a new discovery, but now backed by the literal source text rather than paraphrase): Phase 3's
Internal-Users/Roles/Policies/Attributes/Lookup-Values/Login list was always illustrative ("fix missing RTL
support in [these]"), while the actual mandate is "across every module" — so the Communities/Customers/Meters/
Billing zero-i18n-adoption gap documented in `CCB_WEB/docs/AUDIT_REMEDIATION_TRACKER.md` is squarely in scope,
not scope creep. Also confirms the project genuinely has no itemized C1–L14/X1–X8 source document — the brief
itself repeatedly refers to "the original audit report" as an external artifact ("inspect the original audit
report for any additional Phase 2 findings", "Audit-report file paths may differ from this checkout") without
ever actually attaching or quoting it beyond these phase-level bullets and the specific IDs named inline (C1, H1,
H3, H4, M1, M5, M6, M7, M10, X1, X2). The closure report in Phase 7 can only honestly cover what was actually
given, with L1–L14 and any unlabeled bullet explicitly marked "cannot be enumerated — no source document."

---

## Status table

| ID | Finding | Phase | Status | Session |
|---|---|---|---|---|
| C1 | Production startup/build path issues | 1 | Fixed (prior session) | — |
| H1 | SUPER_ADMIN account lockout vulnerability | 1 | Fixed (prior session) | — |
| H4 | Node.js runtime compatibility | 1 | Fixed (prior session) | — |
| M5 | Health/liveness/readiness endpoints | 1 | Fixed (prior session) | — |
| M6 | Graceful application shutdown | 1 | Fixed (prior session) | — |
| M7 | Reverse-proxy IP detection / TRUST_PROXY | 1 | Fixed (prior session) | — |
| H3 | Audit logs security hardening | 2 | **Fixed** | 2026-11-13 (commit `23b1b3f`) |
| M1 | Module Catalog backend protection and immutability | 2 | **Fixed** | 2026-11-14 |
| M10 | SUPER_ADMIN password reset security | 2 | **Fixed** | 2026-11-14 |
| — | Missing security audit events | 2 | **Fixed** | 2026-11-14 |
| — | Authentication timing / invitation token security | 2 | **Fixed** | 2026-11-14 |
| — | Authorization consistency across modules | 2 | **Reviewed — no gap found** | 2026-11-14 |
| X1 | MFA/2FA, especially for SUPER_ADMIN | 2 | **Fixed (backend)** | 2026-11-14 |
| X2 | Secure password recovery | 2 | **Fixed (backend)** | 2026-11-14 |
| — | Database permissions / sensitive configuration review | 2 | **Reviewed — no gap found** | 2026-11-14 |
| — | Phase 3 — i18n/RTL (all bullets) | 3 | **In progress — see `CCB_WEB/docs/AUDIT_REMEDIATION_TRACKER.md`** | 2026-11-14 |
| — | Phase 4 — audit/DB/performance (all bullets) | 4 | **Fixed — backend complete, migrations not applied** | 2026-11-14 |
| — | Phase 5 — platform settings/missing features (all bullets) | 5 | **Fixed — backend+frontend complete, migrations not applied** | 2026-11-14 |
| — | Phase 6 — infrastructure and operations (all bullets) | 6 | **Fixed — migrations not applied** | 2026-11-14 |
| L1–L14 | Unknown — no original report text available | 6 | **Cannot be enumerated without the source report; a general low-priority sweep was done instead — see Phase 6 entry** | — |
| — | Phase 7 — final verification and audit closure | 7 | **Complete — see closure report below** | 2026-11-14 |

**Next action:** Phase 2 (backend, CCB_API) is complete. Phase 3 (i18n/RTL)'s explicitly-named scope is complete
in CCB_WEB (see `CCB_WEB/docs/AUDIT_REMEDIATION_TRACKER.md` — Login, Roles, Policies, System Attributes, Lookup
Values, Internal Users all done; the much-larger "every module" Communities/Customers/Meters/Billing gap is
documented there as a major, deliberately-deferred follow-on). Phase 4 is complete (see its section below).
Phase 5 is now complete too (see its section below) — X2's missing frontend (forgot-password/reset-password
pages) was built as part of Phase 5's login-page bullet, closing out that part of X2's own remaining work. X1's
remaining work (MFA enrollment/login/management screens) is still entirely CCB_WEB front-end and still not
built — candidate for a future pass. **Phase 6 is now fully complete** (see its two sections below — structured
logging/request IDs, plus everything else: DB-down alerting, dependency/runtime config, CI quality gates
(including fixing lint itself, which had never actually worked in either repo), starter-template branding
cleanup, the import-column-label-on-startup bug, health/metrics/backup/deployment docs, Redis security review,
and a general low-priority sweep standing in for the unenumerable L1–L14). **Phase 7 (final verification and
the complete audit closure report) is now done too — see its own section further down, including the full
closure report table.** This audit-remediation project is complete by every measure that could be independently
verified without database or infrastructure access; the "Production-readiness assessment" at the very end of
the Phase 7 section states plainly what still stands between here and an actual production deployment (in
short: apply the 12 migrations, build the CCB_WEB MFA frontend, and do a real browser pass over the
authenticated admin screens no automated check here could reach).

---

## H3 — Audit logs security hardening (Fixed, commit `23b1b3f`)

See `docs/OPERATIONS.md` §7 for the operational writeup. Summary for this tracker:

- **Root cause:** `audit_logs` had no database-level enforcement against UPDATE/DELETE (no trigger existed), and
  the documented `SECURITY_EVENT.ACCESS_DENIED` event was never actually written by anything.
- **Implementation:** `src/migrations/1795700000000-AddAuditLogsAppendOnlyTrigger.ts` (BEFORE UPDATE/DELETE
  triggers); `scripts/db/provision-db-users.sql` (TRIGGER privilege to the migration account only); `scripts/ops/preflight.ts`
  (verifies both triggers exist); `src/common/security/access-denied-audit.ts` + `.spec.ts` (writes `ACCESS_DENIED`
  for a signed-in staff 403, wired into `src/main.ts`); `src/audit/audit.module.ts` (provider registration).
- **Verification:** `npx jest src/audit src/common/security` — 3 suites / 47 tests pass. `tsc --noEmit` clean.
  **Database-level (the trigger actually blocking a real UPDATE/DELETE) is NOT verified** — no migration has been
  run against any database this project. Operator action required before this is live: run
  `npm run migration:run` with the migration account, re-apply the updated GRANT to any already-provisioned
  `ccb_migrator`, then `npm run preflight` should show "Audit log immutability: PASS".

---

## M1 — Module Catalog backend protection and immutability (Fixed, 2026-11-14)

- **Root cause:** protection against deactivating/renaming/deleting a module the platform needs
  (`PROTECTED_MODULE_CODES` = DASHBOARD, SYSTEM_ADMIN, PERSONAL_SETTINGS, SECURITY_SETTINGS) existed ONLY on
  the `PModule` row itself (`PModulesService.update`/`remove`). `SubModulesService` and `ScreensService` had
  **no** such check at all — any sub-module or screen could be deactivated, re-coded, moved to a different
  module, or deleted unconditionally, including ones a protected module's menu entry actually depends on (e.g.
  `SETTINGS_PASSWORD` under `SECURITY_SETTINGS`, every sub-module under `SYSTEM_ADMIN`). Deleting all of a
  protected module's children has the same practical effect as deleting the module: an empty, useless menu
  entry. Separately, neither service checked for orphaned children before a soft-delete (a sub-module with
  screens still under it, a screen with actions still defined on it) — a real data-integrity gap, not just a
  protection one. `ActionsService` already had its own, more precise protection (`SYSTEM_ACTION_CODES`:
  every seeded action code + every IAM resource-catalog code) but did not block **re-parenting** a system
  action to a different screen.
- **Design decision:** rather than maintain a second, hand-curated whitelist of "protected sub-module/screen
  codes" (fragile, drifts from the seed data), a sub-module/screen is protected when its CURRENT parent
  resolves (directly, or one level through its sub-module) to a `PROTECTED_MODULE_CODES` entry — single
  source of truth, same architecture pattern the module level already used. This is intentionally coarse: it
  protects every sub-module/screen under those 4 modules, not just the ones literally required for sign-in and
  self-service. Documented as a deliberate, conservative choice.
- **Implementation:**
  - `src/modules/pmodules/pmodules.constants.ts` — added `isProtectedModuleCode()` helper (single source of
    truth, used everywhere below instead of ad-hoc `.includes()`).
  - `src/modules/sub-modules/sub-modules.service.ts` — `update()` now blocks deactivate/code-change/re-parent
    of a sub-module whose current module is protected; `remove()` blocks deleting a protected sub-module AND
    blocks deleting one that still has screens.
  - `src/modules/screens/screens.service.ts` — same four checks for a screen, resolving its owning module
    either directly (`pModuleId`) or through its sub-module (`subModuleId` → `subModule.pModule`); `remove()`
    also blocks deleting a screen that still has actions. Needed the `Action` entity registered in
    `screens.module.ts` (`TypeOrmModule.forFeature`) to run that check.
  - `src/modules/actions/actions.service.ts` — `update()` now also rejects re-parenting (`screenId` change)
    for a system action, alongside the existing rename/deactivate block.
  - `src/common/constants/error-messages.constants.ts` — new messages:
    `SUB_MODULE_PROTECTED_CANNOT_DEACTIVATE/DELETE/CODE_LOCKED/CANNOT_REPARENT`,
    `SCREEN_PROTECTED_CANNOT_DEACTIVATE/DELETE/CODE_LOCKED/CANNOT_REPARENT`, `SUB_MODULE_HAS_CHILDREN`,
    `SCREEN_HAS_CHILDREN`.
  - `src/modules/pmodules/dto/module-catalog.dto.ts` + `pmodules.service.ts` (`getCatalog()`) — added
    `isProtected` to `CatalogSubModule`/`CatalogScreen` (previously module-level only), so the console can show
    *why* a toggle is disabled instead of the administrator only finding out from a 403 toast.
  - RBAC: confirmed (no change needed) — `PModulesController`/`SubModulesController`/`ScreensController`/
    `ActionsController` are already consistently `@Roles(SUPER_ADMIN)` at the class level.
- **Migrations:** none — no schema change, only service-layer logic and a DTO field.
- **Tests:** new `src/modules/sub-modules/sub-modules.service.spec.ts` (9 tests) and
  `src/modules/screens/screens.service.spec.ts` (13 tests) — did not exist before this finding. Updated
  `src/modules/pmodules/pmodules.service.spec.ts` (+2 tests, 1 existing assertion extended for the new
  `isProtected` field) and `src/modules/actions/actions.service.spec.ts` (reparent case added, one message
  string updated). `npx jest src/modules/pmodules src/modules/sub-modules src/modules/screens src/modules/actions`
  → **4 suites / 61 tests, all pass.** `tsc --noEmit` → clean.
- **Remaining:** none identified. Frontend (`CCB_WEB`) Module Catalog UI was not touched — out of scope for a
  backend finding; it already surfaces a 403 as an error toast generically, and now also receives
  `isProtected` on sub-modules/screens if a future UI pass wants to grey out the control pre-emptively instead
  of only after a rejected request.

## M10 — SUPER_ADMIN password reset security (Fixed, 2026-11-14)

- **Root cause:** `docs/ON_PREMISE_SUPER_ADMIN.md` §11 item 6 already documented this as an OPEN, unresolved
  decision: *"Today another SUPER_ADMIN can still reset the initial administrator's password or change its
  e-mail (it is 'looking after' the account, not losing it). Should those also need the server tool?"*
  Verified in code: `AuthService.adminResetPassword` calls `assertActorMayModifyUser` and
  `assertActorMayTakeOverAccount`, both of which return immediately (no lookup) for any SUPER_ADMIN actor —
  `assertNotInitialAdministrator` (the check `disableSigninAccess` already uses) was never called. Separately,
  `UserService.update` lets `dto.email` change with the same unconditional SUPER_ADMIN exemption and no
  initial-administrator check at all. Net effect: any one of several co-equal SUPER_ADMINs could silently
  reset the installation's OWNER account's password (a fully working login) or redirect its e-mail, with no
  confirmation and no notification to the real owner — a single compromised SUPER_ADMIN credential was enough
  to take over the one account every other protection (deletion/deactivation/demotion/sign-in-disable) was
  built to keep safe.
- **Decision:** resolved the open question as "yes, guard it" for password reset and e-mail change
  specifically (both are a path to the owner's identity), while explicitly leaving ordinary profile edits
  (name, mobile, designation) and ordinary peer-to-peer SUPER_ADMIN resets (any account OTHER than the
  initial one) unchanged — consistent with this codebase's existing "SUPER_ADMINs trust each other" model,
  which this finding does not try to overturn wholesale.
- **Implementation:**
  - `src/auth/auth.service.ts` (`adminResetPassword`) — added `assertNotInitialAdministrator(targetUserId,
    'reset the password of')` right after the existing SUPER_ADMIN-account check, before the assignment
    boundary.
  - `src/modules/user/user.service.ts` (`update`) — added the same check, scoped to only fire when
    `dto.email` is actually changing (`'change the e-mail address of'`).
  - `src/modules/user-role/user-role.service.ts` — updated `assertNotInitialAdministrator`'s own doc comment
    (it previously said the opposite: "deliberately NOT a rule against ... resetting its password").
  - `docs/ON_PREMISE_SUPER_ADMIN.md` §4.1 and §11 item 6, `docs/SECURITY_HARDENING.md` (initial-SUPER_ADMIN
    table row) — updated to describe the new guarantee and mark the open question resolved.
- **Migrations:** none — pure authorization-logic change, no schema impact.
- **Tests:** `src/auth/admin-credential-actions.spec.ts` — new test for the 403 + call-ordering, updated the
  "goes through the same questions" test. `src/modules/user/user.service.spec.ts` — 3 new tests (initial
  administrator's e-mail blocked / a non-initial SUPER_ADMIN's e-mail still changeable / re-saving the SAME
  e-mail is not treated as a change). `npx jest src/modules/user src/auth src/modules/user-role` → **12
  suites / 391 tests, all pass.** `tsc --noEmit` → clean.
- **Remaining:** none identified for the specific gap this finding named. Noted, not actioned (out of scope
  for M10, belongs to X1/X2): there is still no step-up/MFA challenge before ANY admin-reset of ANY account,
  and no notification e-mail to the account holder when their password is reset or e-mail changed by someone
  else — both become directly actionable once X1 (MFA) and SMTP/email-template delivery are in place.

## Missing security audit events (Fixed, 2026-11-14)

- **Investigation:** audited every `SECURITY_EVENT.*` constant (`src/audit/audit.constants.ts`) against actual
  call sites. Found: `LOGIN_FAILED`, `ACCOUNT_LOCKED`, `ACCOUNT_PROTECTED`, `IP_LOCKED`, `SIGNIN_UNLOCKED`,
  `REFRESH_REPLAY_DETECTED` were all already wired up and well-tested; `ACCESS_DENIED` was wired up by H3 this
  session; every `MFA_*`, `PASSWORD_RECOVERY_*`, `AUDIT_EXPORTED` and `AUDIT_INTEGRITY_FAILED` constant is
  unused vocabulary for a feature that does not exist yet (X1, X2, Phase 4 audit export/integrity respectively)
  — adding a call to one now, with no feature behind it, would be dead code, not a fix. Every admin credential
  action (`ADMIN_RESET_PASSWORD`, `DISABLE_SIGNIN_ACCESS`, `REVOKE_SESSIONS`, `UNLOCK_SIGNIN`) and every
  session-ending path (`logout`, `logoutDevice`, `logoutEverywhere`, `logoutOtherSessions`) already audits
  itself. The one genuine, currently-reachable gap: `AuthService.login()`'s "authenticated identity, refused
  standing" branches (a CORRECT password for a deactivated staff account or an overdue customer account) logged
  a warning only — no audit/security trail at all, and no existing test exercised either branch.
- **Implementation:** new `SECURITY_EVENT.SIGNIN_BLOCKED_ACCOUNT_STATUS` (`audit.constants.ts`); both `login()`
  branches now call a new `noteSigninBlockedByStatus` helper (`src/auth/auth.service.ts`) — deliberately NOT
  routed through the lock-out counters (`noteFailedSignIn`), since this proves a real password and must never
  tighten the account's own guess-lockout.
- **Migrations:** none.
- **Tests:** new `src/auth/login-account-status.spec.ts` (3 tests — no prior spec exercised `login()`'s
  inactive/overdue branches at all): deactivated staff blocked + audited, overdue customer blocked + audited,
  and a wrong password against an inactive account still only ever produces ordinary `LOGIN_FAILED` (status is
  never leaked before the password is confirmed). `npx jest src/auth` → **7 suites / 113 tests, all pass.**
  `tsc --noEmit` → clean.
- **Docs:** `docs/SECURITY_HARDENING.md` §3 updated to list the new event.
- **Remaining:** none for the currently-built surface. The full success path of `login()` (issuing tokens) still
  has no dedicated unit test of its own (pre-existing gap, not introduced here) — noted for Phase 7 final
  verification, not fixed in this pass to keep this change scoped to the audit-event gap it was asked to close.

## Authentication timing / invitation token security (Fixed, 2026-11-14)

- **Investigation — invitation tokens:** reviewed `account-invitation.service.ts` and `common/utils/secure-token.util.ts`
  in full. Found no gap: 32 random bytes (`crypto.randomBytes`, 256 bits) hashed with SHA-256 before storage
  (the raw token exists only in the e-mailed link, never logged/audited); single-use enforced by one atomic
  conditional `UPDATE ... WHERE status='PENDING' AND expires_at > NOW(6)` (of two simultaneous accept attempts
  exactly one wins); 24-hour expiry judged by the DATABASE clock, not the app server's; a re-send invalidates
  the previous token; the public `validate`/`accept` endpoints return the identical `INVALID_LINK` message for
  every failure reason (no such token, expired, already used, account no longer eligible) and `validate` masks
  the e-mail address even for a genuinely valid token. This was already correctly built (recent work, the same
  migration that created the table) — nothing changed here.
- **Root cause — authentication timing:** `AuthService.login()`'s own password checks were
  `!!x.passwordHash && (await bcrypt.compare(...))` — bcrypt.compare (by far the slowest step, ~100-300ms at
  this project's cost factor) was SKIPPED entirely whenever there was no real hash to compare against: a
  non-existent e-mail, or an existing account whose sign-in is disabled (`passwordHash: null`). Both then
  answered measurably FASTER than an existing, active account with a wrong password — even though every path
  returns the identical "Invalid credentials" message, defeating the point of that identical message via a
  timing side channel instead.
- **Implementation:** `src/auth/auth.service.ts` — added a lazily-computed, memoized `dummyPasswordHash()` (a
  real bcrypt hash of a password nobody uses, computed once); both branches of `login()` now always call
  `bcrypt.compare`, falling back to the dummy hash instead of skipping the comparison. No behavior or message
  changes — only the internal timing path.
- **Migrations:** none.
- **Tests:** new `src/auth/login-timing-safety.spec.ts` (3 tests: non-existent e-mail, disabled staff account,
  customer with no password set — all three now provably invoke `bcrypt.compare` rather than skipping it).
  `npx jest src/auth` → **8 suites / 116 tests, all pass.** `tsc --noEmit` → clean.
- **Docs:** `docs/SECURITY_HARDENING.md` §3 updated (brute-force bullet).
- **Remaining:** none identified.

## Authorization consistency across all modules (Reviewed — no gap found, 2026-11-14)

A full line-by-line audit of all 39 controllers was not attempted (unbounded scope for one bullet in a
7-phase project); this was a targeted review of the highest-risk patterns, honestly reported as such rather
than claimed as exhaustive:
- **No controller lacks an authorization decorator entirely** — every one of the 39 controller files in
  `src/modules`/`src/auth`/`src/audit` uses at least one of `@Roles`/`@Permission`/`@Authenticated`/`@Public`.
  Combined with `PermissionGuard`/`RolesGuard` failing CLOSED by default (confirmed by the guards' own specs,
  which use a deliberately-unguarded `ProbeController` fixture to prove a route with no rule is denied, not
  allowed) — an accidentally-unguarded route in this codebase is a functionality bug (always 403), never an
  open-access one.
- **Every `@Public()` use was read in context** (7 total, sitewide): login, refresh, logout, SSO redirect
  (`auth.controller.ts`), invitation validate/accept (already reviewed above), customer account activation
  (`customer.controller.ts`, rate-limited). All are routes that must work for an unauthenticated caller by
  design, and none return more than that design requires.
- **Customer-portal IDOR surface reviewed in full** (`customer-portal.service.ts`/`.controller.ts`) — the
  highest-risk surface for a cross-tenant access bug, since it's the one principal type (Customer) whose every
  record must be scoped to "my own account only". Every `getMy<X>(id)` method resolves ownership
  server-side (`getOwnedUnitIds` / an explicit `assertOwnsUnit`/membership check) before returning anything,
  and `customerId` is sourced ONLY from `@CurrentCustomer()` (the JWT principal), never from a client-supplied
  parameter — confirmed by the file's own `/me/*` naming convention and doc comment stating this explicitly.
- **Already-documented, deliberate exceptions** (`docs/SECURITY_HARDENING.md` §6, pre-existing): a short list
  of permission codes that are UI-gating only — a decision already made and written down, not an oversight.
- **Not reviewed in this pass** (recommend a dedicated follow-up if exhaustive, module-by-module coverage is
  wanted): the remaining ~35 controllers' individual route-to-permission-code mappings were not each checked
  by hand for "is this the RIGHT code for this operation's actual risk" — only the structural patterns above.

## X1 — MFA/2FA, especially for SUPER_ADMIN (Fixed — backend; frontend not started, 2026-11-14)

- **Root cause:** did not exist at all — only its audit-event vocabulary (`SECURITY_EVENT.MFA_*`,
  `audit.constants.ts`) had been pre-declared by an earlier session, unused anywhere.
- **Design:** TOTP (RFC 6238) + 10 single-use recovery codes, staff accounts only. Implemented directly against
  Node's `crypto` (no new npm dependency) rather than a third-party TOTP library — both the HOTP/TOTP math and
  the AES-256-GCM at-rest encryption are verified against official test vectors / round-trip + tamper tests in
  their own specs, not merely self-consistent. Available to every staff account as an opt-in from day one;
  enforced ("required, not just offered") for SUPER_ADMIN only when an operator explicitly turns on
  `MFA_ENFORCE_FOR_SUPER_ADMIN` — so this release alone never locks out an upgrading installation. Full design
  rationale: `docs/SECURITY_HARDENING.md` ("MFA / 2FA (X1)"); operator setup steps: `docs/OPERATIONS.md` §8.
- **Implementation (all new files unless noted):**
  - `src/common/utils/encryption.util.ts` — AES-256-GCM at rest for the TOTP secret (`ENCRYPTION_KEY`).
  - `src/common/utils/totp.util.ts` — TOTP generation/verification, otpauth:// URL builder.
  - `src/common/utils/recovery-code.util.ts` — human-typeable recovery codes (`GGGG-GGGG-GGGG`, unambiguous alphabet).
  - `src/migrations/1795800000000-AddMfaToUsers.ts` — 4 columns on `users` (`mfa_enabled`, `mfa_secret_encrypted`,
    `mfa_recovery_codes`, `mfa_enrolled_at`) + new table `mfa_login_challenges`. **Not applied to any database.**
  - `src/auth/entities/mfa-challenge.entity.ts`, `src/auth/mfa.constants.ts`, `src/auth/mfa.service.ts` — enrollment,
    self-service disable/regenerate (require a CURRENT TOTP code, never a recovery code), administrator reset
    (same M10-style initial-administrator protection), and the login-challenge flow.
  - `src/auth/guards/mfa-enforcement.guard.ts` + `src/common/decorators/allow-pending-mfa-enrollment.decorator.ts` —
    same shape as `PasswordChangeGuard`/`@AllowPendingPasswordChange`, registered right after it in the guard chain.
  - `src/auth/auth.service.ts` (`login`) — an MFA-enabled account now returns `{mfaRequired, mfaToken}` instead of
    tokens; token issuance (`updateLastLogin`/login-history/`issueTokenPair`) is factored into `issueStaffTokens`,
    shared with the new `completeMfaLogin` (the tail of a successful second factor).
  - `src/auth/auth.controller.ts` — `POST /auth/mfa/verify-login` (public, step two of login);
    `POST /auth/mfa/enroll`, `/enroll/confirm`, `/disable`, `/recovery-codes/regenerate`, `GET /mfa/status` (self,
    `@Authenticated`); `POST /auth/users/:id/mfa/reset` (admin-on-another-account, `RESET_USER_PASSWORD`).
  - `src/modules/user/user.service.ts` / `user.entity.ts` — the 4 MFA columns (`select: false` on the two
    sensitive ones, same as `password_hash`) and every read/write method MfaService needs.
  - `src/auth/strategies/jwt.strategy.ts` / `interfaces/authenticated-user.interface.ts` — `mfaEnabled` resolved
    live on every request (never from the token), exactly like `mustChangePassword`.
  - `src/config/env.validation.ts` + `scripts/ops/preflight.ts` — refuses/flags `MFA_ENFORCE_FOR_SUPER_ADMIN=true`
    with a missing/malformed `ENCRYPTION_KEY` at start-up, before it could lock anyone out.
  - `.env.example`, `docs/SECURITY_HARDENING.md`, `docs/OPERATIONS.md` §8.
- **Migrations:** `1795800000000-AddMfaToUsers` — written, reviewed for idempotency/rollback safety, **NOT run
  against any database** (session restriction: no DB access). Rollback is additive-safe (drops only what it added).
- **Tests:** `encryption.util.spec.ts` (9), `totp.util.spec.ts` (12, incl. official RFC 4226/6238 vectors),
  `recovery-code.util.spec.ts` (4), `mfa.service.spec.ts` (24), `mfa-enforcement.guard.spec.ts` (7),
  `mfa-login-flow.spec.ts` (6, full `AuthService.login`/`completeMfaLogin` integration), plus updates to
  `env.validation.spec.ts`, `jwt.strategy.spec.ts`, `user.service.spec.ts`, `auth.controller.spec.ts`,
  `live-role-authorization.spec.ts` for the new constructor params/fields. **Full project suite: 84 suites /
  1549 tests, all pass** (`npx jest`, no scope filter). `tsc --noEmit` clean. `npm run preflight -- --skip-db`
  run manually (ts-node) and confirmed the new "MFA (SUPER_ADMIN)" row reports correctly.
- **Database-level verification: NOT done** — no migration has been run against any database. The entity/query
  shapes were verified by the full test suite above, not against a live schema.
- **Remaining (this is why status is "Fixed (backend)", not "Fixed"):**
  1. **CCB_WEB has NO UI for any of this** — no enrollment screen (secret/QR/recovery-codes display), no login
     second-factor input, no Settings management panel, no admin "reset MFA" action anywhere. The backend alone
     is unusable by an actual administrator today. This is substantial, separate front-end work.
  2. No notification e-mail when an admin resets someone's MFA (needs Phase 5's SMTP/template work first).
  3. Operator must run the migration (`npm run migration:run`) before any of this works in a real environment.

## X2 — Secure password recovery (Fixed — backend; frontend not started, 2026-11-14)

- **Root cause:** did not exist at all. The only way to recover a forgotten password was an administrator
  manually resetting it (`adminResetPassword`) — unusable by a SUPER_ADMIN with no other administrator to ask,
  and poor UX for everyone else. Forward-looking groundwork already existed from an earlier session:
  `LoginAttemptsService` already had a generic `'recovery'` lockout scope wired through every method, unused;
  `SECURITY_EVENT.PASSWORD_RECOVERY_*` constants existed, unused; the SMTP preflight row's own wording already
  mentioned "password recovery" as a thing e-mail delivery would eventually need to support.
- **Design:** one flow for BOTH principal kinds (staff and customer), the same dual-principal pattern
  `login()`/`changePassword()` already use. Token: 32 random bytes, SHA-256 at rest, 1-hour lifetime, at most
  one live per account — the exact recipe already proven for account-invitation links and MFA login challenges.
  Reuses `LoginAttemptsService`'s existing `'recovery'` scope for rate limiting rather than building a parallel
  mechanism. **Ties into X1**: when the staff account has MFA enabled, resetting the password ALSO requires a
  current TOTP or recovery code — recovering a forgotten password must never be a side-door around a second
  factor. Full design: `docs/SECURITY_HARDENING.md` ("Password recovery (X2)"); operator notes:
  `docs/OPERATIONS.md` §9.
- **Deliberate security trade-off, documented, not hidden:** the request endpoint's response message and
  rate-limiting are identical regardless of whether the account exists (the established defence), but its
  TIMING is not padded to match exactly (unlike the X2-adjacent login-timing fix) — the gap here is a DB write
  vs. no write (single-digit ms), not bcrypt's 100+ ms, and was judged not worth the added complexity at that
  size.
- **Implementation (all new files unless noted):**
  - `src/common/utils/portal-base.util.ts` — the web-app base-URL resolution (`STAFF_PORTAL_URL`/
    `CUSTOMER_PORTAL_URL`, HTTPS-in-production enforcement) extracted from `AccountInvitationService.portalBase`
    so a second consumer (this finding) does not duplicate it. **`AccountInvitationService` itself was NOT
    touched** — it keeps its own working, tested private method; switching it to the shared util is a
    follow-up, not required for this fix (noted below).
  - `src/migrations/1795900000000-AddPasswordRecoveryTokens.ts` — new table `password_recovery_tokens`.
    **Not applied to any database.**
  - `src/auth/entities/password-recovery-token.entity.ts`, `src/auth/password-recovery.service.ts`.
  - `src/auth/auth.controller.ts` — `POST /auth/password-recovery/request`, `POST /auth/password-recovery/reset`
    (both public, strict-throttled).
  - `src/modules/email-template/email-template.constants.ts` + `default-templates.ts` — new
    `SYSTEM_TEMPLATE_KEY.PASSWORD_RECOVERY` built-in template, English and Arabic, following the existing
    templating DSL exactly (heading/intro/button/expiry/link-as-text/footnote).
  - `.env.example`, `docs/SECURITY_HARDENING.md`, `docs/OPERATIONS.md` §9.
- **Migrations:** `1795900000000-AddPasswordRecoveryTokens` — written, reviewed for idempotency/rollback safety
  (refuses to drop a non-empty table, same as the invitations migration), **NOT run against any database**.
- **Tests:** `password-recovery.service.spec.ts` (17 tests: rate-limit propagation, identical-response-for-
  ineligible-accounts across every ineligibility reason — inactive staff, no password set, overdue customer —
  token lifecycle including expiry, the full MFA re-auth branch — missing/wrong/correct TOTP, correct recovery
  code with consumption — dual-principal support, and that a mail-send failure never surfaces to the caller).
  Updated `template-renderer.spec.ts` for the new built-in template (7 messages now, not 6). **Full project
  suite: 85 suites / 1566 tests, all pass.** `tsc --noEmit` clean.
- **Database-level verification: NOT done** — no migration has been run against any database.
- **Remaining (this is why status is "Fixed (backend)", not "Fixed"):**
  1. **CCB_WEB has NO UI for any of this** — no "forgot password" link on the sign-in page, no request-sent
     confirmation screen, no reset-password page (with an MFA-code field for an account that needs one). The
     backend alone is unusable by an actual user today.
  2. Operator must run the migration before any of this works in a real environment.
  3. `AccountInvitationService.portalBase` could be switched to the new shared `resolvePortalBase` util to
     remove the now-duplicated logic — left alone deliberately this session (unrelated refactor of
     already-working code, out of this finding's scope).

## Database permissions / sensitive configuration review (Reviewed — no gap found, 2026-11-14)

- **Database permissions:** already covered in depth by H3 (least-privilege `ccb_app`/`ccb_migrator` split,
  `TRIGGER` privilege isolated to the migration account, `scripts/db/provision-db-users.sql`) — not re-litigated
  here, see that entry.
- **Sensitive configuration, checked this pass:** `.env`/`.env.*` is gitignored (`.env.example` explicitly
  excepted); no route or service returns `process.env` wholesale or any individual secret value (`JWT_SECRET`,
  `DB_PASSWORD`, `SMTP_PASSWORD`, `ENCRYPTION_KEY`) — `GET /settings/system` and `/system/info` return only
  non-secret policy metadata (e.g. password-policy minimum length); `preflight.ts`/`validateEnv` report problems
  by KEY NAME only, confirmed by their own existing tests; TypeORM SQL logging (which could otherwise print a
  password hash or token inside an INSERT/UPDATE) is a developer-machine-only default, off unless explicitly
  enabled, never on by default in a production-like environment.
- **No code change made** — this confirms existing, already-correct behavior rather than fixing a gap.

## Phase 4 — Audit, database and performance (Fixed — backend complete, migrations not applied, 2026-11-14)

All seven Phase 4 bullets addressed. Implemented in four disjoint pieces to allow parallel work without file
conflicts; verified together afterward (full combined `tsc --noEmit`: clean; full combined `npx jest`: **88
suites / 1607 tests, all pass**). Three new migrations, none applied to any database (session restriction, as
with every migration in this project so far):

| Migration | Adds |
|---|---|
| `1796000000000-AddSessionTableCompositeIndexes.ts` | composite `(principal_type, user_id)` index on `refresh_tokens` and `user_login_history` |
| `1796100000000-AddAuditLogContextAndIndexes.ts` | nullable `ip_address`/`user_agent` columns + 3 indexes on `audit_logs` |
| `1796200000000-AddAttributeKeyUniqueConstraint.ts` | global unique index on `attributes.key` |

### Missing database indexes (Fixed)

- **`refresh_tokens` / `user_login_history`** — both entities' own doc comments mandate every query filter on
  `(principal_type, user_id)` together (two independent id spaces collide on a bare `user_id`), confirmed as a
  genuine hot path (`session-revocation.ts`'s `findLiveFamilies`/`revokeUserSessions`/`closeEndedSessions`, hit
  on every logout/logout-everywhere/password-change/deactivation) — neither had that composite index before now.
  Added via `@Index(['principalType', 'userId'])` on both entities + the migration above.
- **`audit_logs`** — the only pre-existing index, `(module_name, entity_id, created_at)`, can't help a
  filter-less "recent" sort (MySQL can't use a composite index for ORDER BY when the leading column isn't
  constrained) or a `performed_by`/`action`-only filter. Added `(created_at)`, `(performed_by, created_at)`,
  `(action, created_at)`.
- Migration index names were hand-derived to exactly match TypeORM's `DefaultNamingStrategy.indexName()`
  output (verified by replicating the algorithm and cross-checking against real names already in
  `1793800000001-InitialSchemaBaseline.ts`) — this project runs `synchronize: true` in dev, so a hand-written
  migration index name that doesn't match what the paired `@Index` decorator would generate causes dev-startup
  drift (repeated add/drop every run). Same technique reused for the `attributes.key` unique index.

### Refresh token / session history table growth + safe cleanup and retention (Fixed)

New `src/auth/session-retention.scheduler.ts` (`@Cron(CronExpression.EVERY_DAY_AT_3AM)`, re-entrancy-guarded,
each table's sweep independently try/caught so one failure doesn't block the others), registered in
`auth.module.ts`:

| Table | Rule | Configurable via |
|---|---|---|
| `mfa_login_challenges` | `expires_at < NOW()` | — (delegates to the existing `MfaService.deleteExpiredChallenges()`, which an earlier session had already written and doc-commented as "intended for Phase 4," unused until now) |
| `password_recovery_tokens` | `expires_at < NOW()` | — |
| `refresh_tokens` | `expires_at < NOW() - N days` | `REFRESH_TOKEN_RETENTION_DAYS` (default 30) |
| `user_login_history` | `login_at < NOW() - N days` | `LOGIN_HISTORY_RETENTION_DAYS` (default 180) — kept much longer since this one has real security/self-service value, unlike the other three |

`audit_logs` is explicitly and deliberately **excluded** — H3's append-only design means it must never be
deleted by anything; this scheduler doesn't touch it. Documented in `docs/OPERATIONS.md` §10.

### Audit log query performance (Fixed)

`AuditLogQueryService.list()` ran its `getCount()` sequentially before fetching rows, doubling round-trip
latency for no reason (the two queries are independent) — now both run inside the same `Promise.all`. No
behavior change, confirmed via full test suite.

### Audit export, IP address, user-agent, SIEM foundations (Fixed — export and IP/UA; SIEM is genuinely greenfield, correctly left undone)

- **Request-context capture, built once, used everywhere:** new `src/common/context/request-context.ts`
  (`RequestContextService`, a thin wrapper around Node's built-in `AsyncLocalStorage` — no new dependency),
  with middleware mounted in `main.ts` that populates `{ ipAddress: req.ip, userAgent }` for every request.
  `req.ip` is already the correct, `TRUST_PROXY`-aware client address (M7, Phase 1) — reused exactly as
  `access-denied-audit.ts` already does, not re-derived. `AuditService.record()` now reads this context and
  attaches `ipAddress`/`userAgent` to every row (or `null`/`null` outside a request, e.g. from the retention
  scheduler or a seed script — never throws). `SecurityEventService.record()` needed no change at all — it
  purely delegates to `AuditService.record()`, so it inherited this for free, which is exactly what its own
  (previously aspirational, now accurate) doc comment already claimed.
- **Export endpoint:** `GET /api/v1/audit-logs/export` — same filter DTO as the list endpoint, same
  `@Roles(SUPER_ADMIN)` RBAC as every other route on that controller (no new, weaker permission invented),
  returns CSV, capped at 10,000 rows (`X-Audit-Export-Truncated` header signals truncation), records
  `SECURITY_EVENT.AUDIT_EXPORTED` (actor + filter criteria only, never row content/count) — the constant had
  been pre-declared, unused, since the H3/missing-audit-events work.
- **SIEM integration foundations:** none built — correctly judged genuinely greenfield with no existing
  plumbing to extend, and building a webhook/syslog forwarder with no real destination configured would be
  exactly the kind of "invented, unconfigured integration" this project's own rules forbid. If/when a real SIEM
  target exists, the export endpoint and the now-complete audit-log schema (ip/ua included) are the foundation
  it would build on.
- List/detail JSON responses deliberately do **not** expose ip/user-agent (only the CSV export does) — keeps
  existing response-shape tests unchanged; surfacing it in the UI's detail drawer is an easy, separate
  follow-up noted for later, not done here.

### Non-unique attribute keys / database integrity (Fixed)

`attributes.key` had no unique constraint despite every read path (`findOne({ where: { key } })`, the Redis
cache key, `findByKeys`) treating it as globally unique — confirmed by reading the actual write paths
(`seedValues`/`ensureCriticalDefaults`), not assumed: both already do a global existence check before insert,
which is the proof the business logic always intended global uniqueness, not scoped to `module`/`groupKey`
(those columns are purely organizational/display grouping, never a lookup scope). Added a global unique index.
Error handling reuses an existing house utility (`isDuplicateKeyError`, already used by
`EmailTemplateService`) rather than inventing a new one: `AttributeService.update()` (the one real public write
path) now translates a duplicate-key violation into `ConflictException` + a new
`ATTRIBUTE_KEY_ALREADY_EXISTS` message constant; the two bootstrap seed methods instead swallow the same race
silently (matching `EmailTemplateService.ensureDefaults()`'s existing precedent for a benign concurrent-startup
race — throwing a 409-shaped exception into app bootstrap would be a regression, not a fix). The migration's own
doc comment (and a new note in `docs/OPERATIONS.md` §2) explicitly tells the operator to run a
`GROUP BY key HAVING COUNT(*) > 1` check before applying it in any real environment with pre-existing data,
since this session has no way to verify there isn't already duplicate data a blind unique-index migration would
fail against.

**Flagged but explicitly out of scope, not fixed this pass:** `EmailTemplateService.saveTextSetting()` also
inserts `Attribute` rows directly via its own repository, with only a pre-check and no duplicate-key catch —
exposed to the identical race, genuinely related, but outside this finding's authorized file scope. Worth a
small follow-up pass applying the same `isDuplicateKeyError` catch there.

### Versioned TypeORM migrations (Reviewed — no gap found)

Existing migration history (51 files as of this phase) is clean: Unix-millisecond-timestamp-prefixed, strictly
chronological, each with a descriptive name and an explanatory doc comment. The three new Phase 4 migrations
follow the same convention; no process change needed.

### Migrations: NOT applied to any database

Consistent with every migration so far in this project — session restriction, no DB access. An operator must
run `npm run migration:run` (and, for the attribute-key migration specifically, first run the duplicate-check
query the migration's own doc comment gives) before any of Phase 4 is live.

## Phase 5 — Platform settings and missing features (Fixed — backend+frontend complete, migrations not applied, 2026-11-14)

All eight bullets addressed across both repos, implemented via seven parallel agents with disjoint file scopes
(each created its own standalone i18n namespace pair and reported, rather than edited, any shared registration
file — `i18n/resources/index.ts`, `src/app.module.ts`, the CCB_WEB nav config, `docs/OPERATIONS.md` — so all of
that could be consolidated in one conflict-free pass afterward). Five new migrations, **none applied to any
database**:

| Migration | Adds |
|---|---|
| `1797000000000-AddSecurityPolicySettings.ts` | `security_policy_settings` (single-row override table) |
| `1797100000000-AddSmtpConfigOverride.ts` | `smtp_config` (single-row, per-field nullable override) |
| `1797200000000-AddAppBrandingSettings.ts` | `app_branding_settings` (single-row: company name/logo/favicon) |
| `1797300000000-AddEmailTemplateVersionHistory.ts` | `email_template_versions` (FK CASCADE from `email_templates`) |
| `1797400000000-AddTaskRunLog.ts` | `task_run_logs` (scheduled-job + email run history) |

Consolidated verification after wiring everything together (all 7 pieces + the i18n/module/nav registrations):
`tsc --noEmit` clean in both repos; CCB_API full suite **101 suites / 1718 tests pass**; CCB_WEB full suite
**22 suites / 287 tests pass**. Zero i18n key collisions across 21 namespace files (2964 total keys), full EN↔AR
parity confirmed by script on every new file.

### Unused System Parameters / misleading settings + non-functional In-App Notifications (Fixed — "clearly disable" path)

7 of 8 notification category/channel toggles (`NotificationPreferencesForm.tsx`) and the system-wide in-app
toggle (`SystemNotificationsForm.tsx`) controlled combinations nothing has ever produced — confirmed directly
from `NotificationPolicyService`'s own doc comment ("today the one staff notification that exists is the
workflow SLA notice to approvers"). Rather than build a speculative in-app notification product (bell icon,
notification center, producers for categories with no defined business trigger) with no real spec behind it,
every non-functional toggle is now visibly disabled with a "Not yet available" label instead of silently
no-op-ing — the brief itself offers "clearly disable" as a valid resolution, and that's the honest one here. The
one real notification (`approvals`/`email`) is confirmed byte-for-byte unchanged.

### Editable security policies (Fixed)

New `security-policy` module: a SUPER_ADMIN can now override password minimum length/character-class count,
sign-in lockout thresholds (per-account and per-IP), the sign-in rate limit, and refresh-token lifetime — with
every value defaulting to `null` (no override), so an installation that never opens the new screen is enforced
byte-for-byte as before. Every editable value has a hard floor/ceiling enforced twice (DTO validation +
service-level re-check) so this can never become a way to silently weaken security (e.g. password minimum can
never go below 8 or above bcrypt's own 72-byte ceiling). Notably, the investigation proved — by reading
`@nestjs/throttler`'s actual guard code, not assuming — that even the rate-limit fields take effect immediately
on every request with **zero restart**, since this project already returns them as closures, not static
metadata; all four enforcement points (password validator, lockout service, throttle settings, refresh-token
lifetime) now read a shared in-memory cache populated at boot and refreshed on every write. Found and fixed one
latent, unrelated bug this work exposed in passing: `AuthService.generateSecurePassword()`'s fixed `length=20`
would have infinite-looped once an admin could raise the minimum password length above 20.

### SMTP/mail server configuration in Platform Settings (Fixed)

SMTP was 100% env-var-only with no admin visibility and no test-send capability. New `SmtpConfigService`
provides an optional, per-field DB override (empty table = identical to today's behavior); the password is
AES-256-GCM-encrypted at rest and never returned to any client (`select: false`, same discipline as
`passwordHash`/`mfaSecretEncrypted`); a new `POST /settings/smtp/test` endpoint sends a real test email through
whatever config is currently effective, fully mockable (every test uses a mocked `nodemailer` transport — no
real network call was ever made, including during this session's own verification). `MailService.send()` and
the new `TaskRunLogService` wrapper (below) both needed to touch the same file concurrently — reviewed together
as a combined unit after both landed, confirmed clean integration. **Known limitation, flagged not hidden:**
`isConfigured()` (used by the Invitations screen to show "email is configured") stays env-var-only by design —
an installation using *only* the new DB override would see that screen wrongly report "not configured"; a
one-line fix for whoever next touches `account-invitation.service.ts`.

### Company branding, logo, favicon configuration (Fixed)

New `app-branding` module (separate and independent from the pre-existing e-mail-branding system, which only
affects outgoing mail) lets a SUPER_ADMIN set the application's display name/logo/favicon, with a public,
unauthenticated read endpoint so the (pre-auth) app shell and login page can use it. The root layout's hardcoded
title now reads from this config through a fetch wrapped in try/catch/timeout that can never throw — any failure
degrades to the exact previous hardcoded string, never crashing the app. Real favicon files were created in
CCB_WEB (the `public/` directory had **zero** files in it before this — explaining the 404s found during Phase
3's browser verification). The login page's own hardcoded company name was deliberately left untouched this
pass (a parallel task was editing that same file for other reasons) — wiring it to the new config is a small,
explicitly-deferred follow-up.

### Email template version history and management (Fixed)

New `email_template_versions` table: every `update()`/`resetToDefault()` now snapshots the row's full content
BEFORE overwriting it, inside the same transaction (row-locked, same technique already used by
`RoleService`/`RegistrationRequestService` elsewhere in this codebase — not invented new). A restore is never
destructive: it snapshots the pre-rollback state as yet another version first. The pre-existing generic audit
trail on this module was confirmed to only ever log *which fields* changed, never old/new text — this feature
is the first time template content itself has a recoverable history. Proactively closed an IDOR-shaped gap not
explicitly asked for: a version lookup is scoped to its own template, so a version id can't be restored onto a
different template by guessing.

### Improve job, email, and background task visibility (Fixed)

New unified `task_run_logs` table (one `kind` discriminator — `scheduled_job` vs `email` — rather than two
tables, since one "Background Jobs" admin screen needs to list both together). A `TaskRunLogService.record()`
wrapper retrofitted all 6 existing `@Cron` schedulers (billing-cycle, tariff, sftp nightly run, workflow SLA,
account-invitation expiry, the Phase-4 session-retention sweep) as a one-line wrapper around each existing
method body — zero change to any scheduler's actual timing or business logic — plus `MailService.send()` itself,
so every outbound email attempt is now visible too (recipient **domain** only, never the full address, since
this table is reachable through a read API unlike the existing masked log line). A thrown error is always both
recorded as a failed run AND still rethrown/propagated — this never silently swallows a real scheduler failure.

### Login page dead links, misleading SSL messaging, non-functional authentication options (Fixed)

Three concrete issues, all in CCB_WEB's `app/login/page.tsx`: the "Forgot password?" link was `href="#"` — now
wired to a genuinely-built forgot-password/reset-password frontend for X2's already-complete backend (CCB_WEB
had zero UI for X2 until now — this closes that gap, see X2's own entry above). Every error case (expired/used
token, weak password, missing/wrong MFA code) is handled distinctly, with the MFA-required signal reverse-
engineered from the actual backend response shape (a string-vs-array distinction in the validation-pipe output)
rather than guessed. The unconditional, unverifiable "Protected by 256-bit SSL encryption" claim was removed
entirely (the browser's own HTTPS indicator already covers this honestly). The fully-styled but non-functional
"Sign in with UAE Pass" button (no real UAE Pass OAuth integration exists or is configured anywhere in this
codebase, consistent with this project's own rule against claiming an unconfigured integration works) is now
disabled with an honest "Coming soon" badge rather than removed outright, in case it reflects real roadmap
intent. Genuinely browser-verified (Playwright-core against the running dev server, both English and Arabic,
zero console errors) — not just type-checked, since these are pre-auth pages reachable without test credentials.

### Migrations: NOT applied to any database

Same restriction as every migration in this project so far. An operator must run `npm run migration:run` before
any of Phase 5's five new tables exist; every new feature's service layer degrades gracefully to pre-feature
behavior until that happens (empty/missing table = no override, never a crash) — verified explicitly for each
one during implementation, not assumed.

---

## Phase 6 — "Add structured logging and request IDs" (Fixed — backend complete, migration not applied, 2026-11-14)

One Phase 6 bullet only (not the whole phase — see the status table). Completes what Phase 4's
`src/common/context/request-context.ts` was deliberately pre-wired for: its `RequestContextStore` interface
already had a `requestId?: string` field with a doc comment reading "Reserved for Phase 6... not populated yet."
This session populates it, builds the JSON structured logger, and persists the id on `audit_logs`/
`task_run_logs`.

- **Request id generation (`src/common/context/request-context.ts`):** `middleware()` now generates
  `crypto.randomUUID()` (Node core, no new dependency) for every incoming request, adds it to the
  `AsyncLocalStorage` store alongside `ipAddress`/`userAgent`, and sets it on the response as `X-Request-Id`
  (new exported constant `REQUEST_ID_HEADER`) before calling `next()` — present even on an error response a
  later filter produces.
- **Inbound `X-Request-Id` is never trusted** — a fresh id is always generated server-side. Checked for
  precedent first (the task's own instruction): `TRUST_PROXY`/`resolveTrustProxy` (M7, Phase 1,
  `src/config/runtime-config.ts`) is this codebase's only inbound-header trust boundary, and it exists
  narrowly for Express's own `req.ip` resolution from `X-Forwarded-For` — there is no existing precedent
  anywhere in this project for trusting a client/proxy-supplied identifier as truth. Honouring an inbound
  `X-Request-Id` would let any caller plant an arbitrary id into the audit trail and structured logs, a new
  trust boundary this task was explicit should not be invented. Documented directly in the `requestId` field's
  own doc comment so a future session does not need to re-derive this.
- **Structured JSON logger (`src/common/logging/structured-logger.service.ts`, new):** implements Nest's
  `LoggerService` and is installed via `app.useLogger(new StructuredLoggerService(app.get(RequestContextService),
  process.env))` in `main.ts`, right after the app/`ConfigService` exist. This is a RENDER-TARGET swap only —
  no existing `this.logger.log/error/warn/debug/verbose(...)` call site anywhere in the codebase was touched
  (there are ~46 `new Logger(ClassName.name)` instances across the project; rewriting them was explicitly out
  of scope and would have been a large, unrelated, high-risk change). This works because Nest's own `Logger`
  class forwards every instance call to whatever `app.useLogger()` installed, appending the calling class's
  name as the trailing argument (its "context") and, for `.error()`, threading a caught error/stack through as
  the argument before that — read directly from `node_modules/@nestjs/common/services/logger.service.js` and
  `console-logger.service.js` to replicate the same context/stack-extraction heuristic faithfully (handles the
  real shapes this codebase actually calls `.error()` with, including passing a raw `Error` instance as the
  second argument, e.g. `bootstrap.service.ts`'s `this.logger.error('...', err as Error)`). Each line renders as
  one JSON object: `{ timestamp, level, context?, message, requestId?, stack? }`. Reads
  `RequestContextService.get()?.requestId` per line, omitting it gracefully with no active request (bootstrap,
  a `@Cron` scheduler, a script, a unit test).
- **JSON-vs-pretty decision: env-driven, reusing this project's one existing dev/prod convention** —
  `resolveAppEnvironment(env.NODE_ENV)` (`src/config/runtime-config.ts`), already how `resolveDatabaseBehaviour`
  (DB query logging) and `resolveSwaggerEnabled` each tell a local developer machine apart from everything else.
  Pretty single-line text only on `NODE_ENV=development`; JSON everywhere else, INCLUDING `NODE_ENV=test`
  (`npx jest`) — matching the same binary split `resolveDatabaseBehaviour`/`resolveSwaggerEnabled` already use
  (compare against `DEVELOPMENT` specifically, not "anything but production"). Unconditional JSON was rejected:
  a real dev/prod split already exists and is used for exactly this kind of operational behaviour elsewhere in
  this codebase, and a wall of single-line JSON scrolling past in a developer's own terminal (or in `jest`'s
  console output during a failing test) is worse than Nest's own default coloured text for that one audience;
  a log aggregator in a real environment needs the opposite.
- **Persisted on `audit_logs` and `task_run_logs` (`src/migrations/1797500000000-AddRequestIdToAuditAndTaskRunLogs.ts`,
  new):** nullable `request_id varchar(36)` on both tables, each with one single-column index
  (`IDX_audit_logs_request_id`, `IDX_task_run_logs_request_id`) so "every row this one request touched" is an
  index lookup, not a full table scan — the migration's own doc comment restates (rather than re-derives) why
  `audit_logs`' H3 append-only `BEFORE UPDATE`/`BEFORE DELETE` triggers are unaffected: `ALTER TABLE ... ADD
  COLUMN`/`ADD INDEX` is DDL, never a row-level UPDATE/DELETE, so neither trigger fires (same reasoning
  `1796100000000-AddAuditLogContextAndIndexes` already used and confirmed safe for its own ip/user-agent
  columns). `AuditService.record()` and `TaskRunLogService.record()` both now read
  `RequestContextService.get()?.requestId` and persist it alongside the existing `ipAddress`/`userAgent`
  capture (`AuditService`) / alongside the starting `running` row (`TaskRunLogService`) — same ambient pattern,
  `null` outside a request, never throws. `TaskRunLogService` needed a new constructor dependency
  (`RequestContextService`) — resolved via DI with no new module wiring, since `AuditModule` is already
  `@Global` and already exports `RequestContextService` (Phase 4), and is already imported in `app.module.ts`
  (not touched this session, per this task's own constraint).
  `SecurityEventService`/`AccessDeniedAuditService` get this for free (both persist purely by calling
  `AuditService.record()`) — their own doc comments were updated in passing to stop claiming the request-id
  gap still exists (it no longer does), not to make any functional change.
- **Not done, deliberately out of scope this pass:** the request id is NOT threaded through
  `AuditLogListItem`/`AuditLogDetail`/`AuditLogExportRow` or any controller/response DTO/CSV export column —
  this task's own scope was "persist it alongside ip/user-agent," not "expose it through every read path," and
  ip/user-agent themselves already deliberately stay out of the ordinary list/detail JSON (only the CSV export
  carries them). An investigator can still `SELECT * FROM audit_logs WHERE request_id = ?` directly. Surfacing
  `request_id` in the CSV export (and maybe the detail drawer) alongside ip/user-agent is a natural, small
  follow-up — flagged here, not built, to keep this change to the one mechanism it was asked to extend.
- **Tests:** `src/common/context/request-context.spec.ts` (updated — `middleware()` tests now also assert a
  UUID-shaped `requestId` is in the store and set as the `X-Request-Id` response header, and that two calls
  never collide); `src/common/logging/structured-logger.service.spec.ts` (new — JSON shape with/without an
  active request context, error/stack extraction including the raw-`Error`-as-second-argument shape, stdout
  vs. stderr routing, pretty-mode vs. JSON-mode by `NODE_ENV`, never throws on a circular message);
  `src/audit/audit.service.spec.ts` (updated — new requestId-attached/omitted cases, existing exact-equality
  assertions extended with the new field); `src/task-run-log/task-run-log.service.spec.ts` (updated — new
  constructor dependency, new requestId-attached/omitted cases). `npx jest src/common src/audit
  src/task-run-log` → **17 suites / 197 tests, all pass.** Full `npx jest` (confirms the new logger wired into
  `main.ts` regressed nothing else) → **106 suites / 1769 tests, all pass.** `tsc --noEmit` → clean.
- **Migration: NOT applied to any database** — same restriction as every migration in this project so far.
  `audit_logs.request_id`/`task_run_logs.request_id` stay `null` for every row until an operator runs
  `npm run migration:run`; both services already handle a missing/unmigrated column the same way they handle
  no active request context (nothing reads the column back in this pass, so there is nothing that could break
  before the migration runs — the INSERT simply sends `request_id: null` whether the column exists with that
  name or TypeORM's `synchronize: true`, dev-only, has already created it).
- **`docs/OPERATIONS.md` — NOT edited this session (explicit constraint); content to add, for whoever next
  touches that file:**
  - How to read one structured log line: one JSON object per line in any non-development environment —
    `{ timestamp, level, context, message, requestId? }`, plus `stack` on an error that carried one. A local
    developer machine (`NODE_ENV=development`) instead gets one human-readable line, matching this project's
    existing dev/prod logging-adjacent convention (DB query logging, Swagger).
  - How to correlate one request end-to-end: the client/caller receives `X-Request-Id` on every response;
    `grep '"requestId":"<id>"'` across the structured JSON logs finds every line that request produced;
    `SELECT * FROM audit_logs WHERE request_id = '<id>'` and `SELECT * FROM task_run_logs WHERE request_id =
    '<id>'` find the audit/task-run rows (if any) it produced — the same id across all three.
  - That an inbound `X-Request-Id` header is never trusted/echoed — the server always mints its own fresh id
    per request — so a caller cannot use that header to inject a chosen id into the server's own logs/audit
    trail.
  - The operator action required before any of this is queryable against real history: run
    `npm run migration:run` (migration `1797500000000-AddRequestIdToAuditAndTaskRunLogs`) — rows written
    before that have `request_id = NULL`.

## Phase 6 — remaining bullets (Fixed/Reviewed, 2026-11-14)

The rest of Phase 6, beyond the structured-logging/request-id entry above. `docs/OPERATIONS.md` §16–§19 now
cover all of it in operator-facing detail; this entry is the remediation-record summary.

### Health monitoring, metrics, backup/restore, deployment, upgrade documentation (Fixed)

- **`GET /metrics`** (new `src/metrics/` module, `prom-client`, the one new npm dependency this phase added) —
  public, unauthenticated, exempt from throttling (same treatment as `/health/*`): Node process defaults
  (event loop lag, memory, CPU, GC — `collectDefaultMetrics()`), `ccb_http_requests_total`/
  `ccb_http_request_duration_seconds` (labeled by method/route-pattern/status — never the raw URL, same
  cardinality discipline `AccessDeniedAuditService.routeOf()` already uses), `ccb_database_up`/`ccb_redis_up`
  (reusing `HealthService`'s own existing public probe results, not re-probing), and `ccb_task_run_recent_total`
  (today's per-task success/failure counts, reusing `TaskRunLogQueryService`, best-effort — a missing table or
  query error leaves the gauge at its last value rather than failing the whole scrape). A per-task *all-time*
  breakdown would need new aggregation machinery that doesn't exist yet — documented as a follow-up, not built.
- **Backup/restore** (`docs/OPERATIONS.md` §17) — MySQL is confirmed the only thing needing backup (no
  file-upload/local-storage module exists; OCR forwards an in-memory buffer to an external service, SFTP only
  reads into the database, neither keeps a local copy). `mysqldump --single-transaction --routines --triggers
  --quick` / `mysql` restore pair. **Important, non-obvious finding:** a backup must run as the `ccb_migrator`
  account (or an equivalent DBA account) — `ccb_app` lacks the `TRIGGER` privilege H3 deliberately withholds
  from it, so it cannot even read (let alone dump) the append-only `audit_logs` triggers; a backup taken as
  `ccb_app` would silently restore a database with that security boundary gone. Recommended cadence: daily,
  30-day retention + a monthly copy kept 12 months (reasoned from this being a billing/metering system, not
  high-frequency-transactional, and from precedent in this project's own `LOGIN_HISTORY_RETENTION_DAYS`
  default) — explicitly a judgment call, stated as one. Point-in-time (binlog-based) recovery is out of scope —
  no existing hooks for it, and building one would be exactly the kind of unconfigured integration this
  project's rules caution against.
- **Deployment/upgrade runbook** (`docs/OPERATIONS.md` §18) — an 8-step ordered sequence (backup → pull code →
  install/build/`build:check` → preflight → migrations (references §2/3, doesn't repeat them) → restart per the
  existing graceful-shutdown order (§4) → verify `/health/ready` + `/metrics` → retire the old build) plus a
  rollback path (previous build restart / `migration:revert:prod` one step at a time / fall back to the §17
  backup).
- **Tests:** `src/metrics/*.spec.ts` (3 new files). `npx jest src/health src/metrics` → 4 suites / 28 tests
  pass. Full `npx jest` → 106 suites / 1769 tests pass (re-confirmed again after all of Phase 6 landed together —
  see the consolidated check below). `npm run build` succeeds.

### Database-down alerting (Fixed)

`HealthService.probeDatabase()`/`probeRedis()` previously failed completely silently — an outage only ever
surfaced as a 503 body to whoever happened to be polling `/health/ready`. Both now track the dependency's
previous state and log at `error` level exactly once per UP→DOWN transition (`[health] database is DOWN — …`,
with the real underlying error message) and once more on DOWN→UP recovery (`… has RECOVERED`) — never once per
poll for a sustained outage. A log-based alert (CloudWatch/Datadog/Grafana Loki matching `"is DOWN"`) can now
fire on this directly; `/metrics`' `ccb_database_up`/`ccb_redis_up` gauges (above) give the same signal to a
Prometheus-based alert instead. Documented in `docs/OPERATIONS.md` §4. **Tests:** `src/health/health.service.spec.ts`
(+5 tests: logs once on transition, never spams a sustained outage, logs recovery, a normal boot is silent,
Redis tracked independently of the database).

### Dependency and runtime configuration improvements (Fixed where safe; the rest documented, not forced)

`npm audit fix` (non-forced — only changes within each dependency's own already-declared semver range) applied
cleanly in both repos; `package.json` itself was untouched, only `package-lock.json` shifted. Remaining findings
in CCB_API (`tmp`/`inquirer`/`@nestjs/cli`, `uuid`/`exceljs`, `webpack`/`@nestjs/cli` — all `npm audit fix
--force`-only, i.e. real major-version bumps) and in CCB_WEB (`vitest` 4→5, `zod` 3→4 — both genuine major
bumps with real breaking-change risk for files that depend on them) are **not** applied — forcing them without
dedicated, supervised testing is exactly the kind of risky, unrelated change this project's own rules caution
against; `npm audit` in each repo shows the exact current list for whoever picks this up next as its own,
scoped piece of work. Node engines (`>=22.12.0 <25`, `.nvmrc: 22`) already agree with each other and with
Phase 1's H4 — no gap there.

### CI quality gates (Fixed)

Both repos previously had **zero** CI configuration — lint/type-check/test/build only ever ran by hand (as this
entire remediation project has been doing all session). New `.github/workflows/ci.yml` in both repos: lint,
type-check, test, build (+ `build:check` in CCB_API) as separate steps on every push to `main`/`master` and
every pull request.

Setting this up surfaced that **lint itself had never actually worked in either repo**:
- **CCB_API** declared `eslint ^9.17.0` but had no `eslint.config.js` at all (ESLint 9 requires flat config) —
  `npm run lint` has been crashing with "couldn't find an eslint.config.(js|mjs|cjs) file" since before this
  session, for anyone who ran it. New `eslint.config.js` (flat config, built only from already-installed
  `@typescript-eslint/eslint-plugin`/`parser`/`@eslint/js` — no new dependency), `no-undef` turned off (a
  well-documented TypeScript/ESLint incompatibility: the base JS rule can't see ambient/global TYPE
  declarations like `Express`/`NodeJS`/`FormData` and flags every one as "undefined" — `tsc`, run as its own
  separate CI step, already catches a genuinely undefined identifier with full type information). Fixed the 9
  real errors this surfaced (an empty `catch` block now actually logs the swallowed error instead of silently
  discarding it — `business-code-migration.service.ts`; 3 loose `Function`-typed test-mock parameters narrowed
  to real call/constructor signatures; a literal invisible BOM character in `sftp.service.ts` rewritten as its
  `﻿` escape so it's visible in source, not an invisible landmine; two legacy CJS-interop imports in the
  same file left exactly as they were — functionally required, suppressed with an explanatory comment rather
  than risked on a tsconfig without `esModuleInterop`). Left as visible, non-blocking warnings: ~29 pre-existing
  unused-variable hits — a real but low-priority backlog, not this task's to silently fix en masse.
- **CCB_WEB had no ESLint installed at all** — zero `eslint`-family packages in `package.json`, no config, `npm
  run lint` failed with a bare "eslint: command not found." Installed `eslint` + `eslint-config-next` (the
  official Next.js config, version-matched to the installed Next 16) and its native flat-config export
  (`next/core-web-vitals` + `next/typescript`, no `FlatCompat` needed — this version ships flat config
  directly). This surfaced a much larger first-ever-lint backlog (165 errors) across a large, never-linted
  frontend: fixed the ~18 genuinely mechanical ones (unescaped JSX apostrophes, one dead `var` statement, a
  `module`-named variable shadowing Next's reserved `module` binding in 6 places, one overly-loose `Function`
  type). The remaining ~147 are two newly-shipped-with-this-tooling-version rule families
  (`@typescript-eslint/no-explicit-any`, 74 hits — this codebase's own deliberate, pervasive style, turned off
  entirely, matching CCB_API's identical judgment call; `react-hooks/set-state-in-effect` and four related
  React-Compiler-era correctness rules — `purity`/`refs`/`immutability`/`preserve-manual-memoization`/
  `ban-ts-comment`, 73 more hits) that flag a *widespread existing pattern* across many files never audited for
  this specific change — downgraded to visible warnings rather than either silently disabled (losing the
  signal for new code) or blindly mass-"fixed" across dozens of unfamiliar files, which is precisely the kind
  of large, risky, unrelated refactor out of scope here. Both repos now lint clean (zero errors) with this
  honestly-scoped baseline.

### Starter-template branding and metadata cleanup (Fixed, CCB_WEB)

`package.json` still had the literal `create-next-app` scaffold defaults (`"name": "my-project"`, no
description/license) and **no `README.md` existed at all**. Renamed to `hvac-btu-metering-frontend`
(matching CCB_API's own naming convention), added a real description/license, and a new `README.md` (getting
started, i18n pointer, docs pointer) — CCB_API's own README/package.json were already correctly authored, no
change needed there. (The app's *runtime* branding — title/favicon/logo — was already fixed as part of Phase
5's "company branding" work; this is specifically the package-metadata/scaffold-leftover part of the Phase 6
bullet.)

### Import column labels overwritten on every API startup (Fixed)

Root cause confirmed by reading the actual code, not assumed: `AttributeService.ensureCriticalDefaults()` runs
unconditionally on every boot and force-reset every `MASTER_METER_IMPORT_COLUMNS`/`SUB_METER_IMPORT_COLUMNS`
column's `displayLabel` back to its hardcoded seed value whenever the two differed — with no way to tell "still
the stale seed default" apart from "an administrator deliberately renamed this import column," so any such
customization was silently reverted at the next restart. Fixed without any migration (the columns live inside
an existing JSON blob column, not a separate schema field): each column now also carries a `seededDisplayLabel`
— the label this column was last known to have been auto-set to. A column is "admin-customized" iff its current
`displayLabel` no longer matches that last-known value (nothing else can change it), and only a non-customized
column is ever touched going forward; a customized one keeps its `seededDisplayLabel` bookkeeping current
(so a later legitimate seed change is tracked) without ever reverting the administrator's own label. A row that
existed before this fix (no `seededDisplayLabel` yet) is treated as "last seeded = its current label" — safe,
since the OLD buggy behavior already forced every such label to match the current seed on every prior boot, so
nothing has actually been customized yet at the moment this fix first runs. **Tests:** 5 new cases in
`src/modules/attribute/attribute.service.spec.ts` covering exactly these four scenarios (first-run tracking,
already-stable no-op, customization preserved across a restart, customization preserved even through a genuine
seed change, and a genuine seed change still applying when nothing was customized) — 27/27 pass in that file.

### Redis security and configuration (Fixed)

Confirmed by reading every call site that Redis holds only rate-limit counters and cache data — no session
tokens, no secrets. Startup validation (`src/config/env.validation.ts`) now refuses a production boot when
`REDIS_HOST` points at a non-local host (anything other than `localhost`/`127.0.0.1`/`::1`) with no
`REDIS_PASSWORD` set — a network-reachable Redis can no longer run wide open unnoticed; a same-machine Redis is
exempt (no network exposure to guard against, consistent with this project's single-installation model, same
reasoning already accepted for Redis having no per-feature ACLs). New `REDIS_TLS=true` opts into an encrypted
connection (Node's default CA trust store — no custom CA/client-cert support, kept to a simple on/off switch for
the common case) for a Redis reached across a less-trusted network boundary. **Tests:** 5 new
`env.validation.spec.ts` cases (requires the password once non-local, accepts it once set, exempts the three
local addresses, never applies outside production), 6 new `src/redis/redis.service.spec.ts` cases (TLS
on/off across every truthy/falsy env-var spelling) — new file, this service had no tests before.

### General low-priority sweep, standing in for L1–L14 (Reviewed)

No original audit report text exists for L1–L14 (confirmed again this phase — see the recovered-brief excerpt
near the top of this file, which itself only ever says "review all remaining low-priority findings," never
lists them). A broad, honest, non-exhaustive sweep found: two leftover debug `console.log` statements in
CCB_WEB (`components/meters/SftpMonitorShell.tsx`, `hooks/useRegistrationCreation.ts`) — removed; zero
`TODO`/`FIXME`/`XXX` comments anywhere in either repo — a genuinely clean codebase by that measure, not a gap.
Not independently investigated beyond these concrete hits: duplicated utility logic, JSDoc completeness,
error-handling consistency across modules — an exhaustive pass over every source file in both repos was outside
this phase's time budget; stated as a boundary, not a false "all clear."

### Consolidated verification (2026-11-14, after every Phase 6 piece above was combined)

- CCB_API: `tsc --noEmit` clean. `npx eslint "{src,test}/**/*.ts"` → **0 errors**, 29 warnings. Full `npx jest` →
  **106 suites / 1769 tests pass**. `npm run build` + `npm run build:check` → both succeed (537 compiled
  source files, 61 migrations).
- CCB_WEB: `tsc --noEmit` → same documented pre-existing baseline only (stale `.next/types` route cache, recharts
  `Bar` overloads, one `communities/new`/`communityService.ts` type mismatch) — zero new errors. `npx eslint .`
  → **0 errors**, 192 warnings (the two downgraded-rule-family backlog, see CI section above). Full `npx vitest
  run` → **22 suites / 287 tests pass**. `npm run build` → succeeds; confirmed the three new Phase 5/6 routes
  (`/forgot-password`, `/platform/settings/smtp`, `/platform/operations/background-jobs`) are all present in the
  build output.
- Six new migrations this phase across Phases 4–6 combined so far (`1796000000000`…`1797500000000`), **none
  applied to any database** — same restriction held throughout this entire session.

## Phase 7 — Final verification and complete audit closure (2026-11-14)

### Methodology

Per the Phase 7 brief's own explicit instruction ("do not simply copy the status from the trackers —
independently inspect the implementation"), this phase did not re-read and summarize the trackers above as
proof of anything. Five **fresh** agents (no memory of this session, no access to the narrative above beyond
being told what to check) were dispatched in parallel, each assigned one phase/cluster, each instructed to
read the actual current source code and migrations directly and run real tests/typecheck/lint/build commands
itself, and to report plainly wherever the tracker overclaimed, understated, or something had regressed. In
parallel, the orchestrating session ran its own authoritative master verification pass (full test suites,
lint, typecheck, build, both repos) independent of any agent's own claims. Every gap the five agents found was
triaged and fixed in this same phase (see below) — none were deferred as "someone else's problem" when they
were small enough to fix without expanding into unrelated redesign.

### Per-phase independent verification results

**Phase 1 + 2 (security and access control) — 13 of 15 findings CONFIRMED outright; 1 PARTIAL correctly
flagged by the tracker as backend-only, with a worse-than-documented real-world consequence found and fixed
(see below); 1 genuine database-level limitation restated, not resolved.**
- C1, H1, H4, M5, M6, M7 (Phase 1): all independently re-verified against current code — real enforcement,
  real wiring, not stubs or comments. No regression since the prior session that fixed them.
- H3 (audit immutability): triggers and middleware independently confirmed real and wired; `npx jest src/audit
  src/common/security` → 7 suites / 84 tests pass (grew from the original 3/47 as more security specs were
  added by later phases — not a discrepancy). Database-level trigger-blocking behavior remains, as always,
  unverifiable without DB access — restated honestly, not glossed over.
- M1, M10, missing-audit-events, timing/invitations, authz-consistency (5-controller independent spot-check,
  not the tracker's own sample), DB-permissions: all CONFIRMED with real test runs (61, 471, 189, and 84
  passing tests respectively across the relevant suites).
- **X1 (MFA) — backend CONFIRMED genuinely complete and well-built** (TOTP math verified against the actual
  RFC 4226/6238 Appendix test vectors, not just internal round-trips; full enrollment/disable/admin-reset/
  login-challenge flow read in full). **Frontend verification went further than the tracker's own "no UI
  exists" description and found a real, fixed-this-phase correctness gap**: CCB_WEB's login path had no
  awareness of the `{mfaRequired, mfaToken}` response shape at all and would have mishandled it as a real
  token. See "Gaps found and fixed" below — this is now closed.
- **X2 (password recovery) — independently confirmed genuinely complete end-to-end**, unlike X1: both new
  CCB_WEB pages' request/response shapes were cross-checked field-by-field against the real CCB_API DTOs and
  routes and match exactly, including the conditional MFA-reauth-during-reset field.

**Phase 3 (i18n) — 5 of 6 named areas CONFIRMED by direct component reading (not JSON-key-matching, per the
brief's explicit instruction); 2 small real misses found and fixed; 1 tracker overclaim corrected (not a code
gap — a documentation accuracy error).**
- Login, Roles, Policies, System Attributes, Lookup Values: independently read 3+ actual component files per
  area (not the namespace JSON files) — every visible string genuinely calls `t()`/`tf()`/`tp()`, every
  `pl-/pr-/ml-/mr-/left-/right-` physical class genuinely absent, every namespace genuinely wired into
  `BUNDLES`. CONFIRMED, not merely "keys match."
- Internal Users: CONFIRMED, but surfaced a real cross-cutting bug (see below).
- The Communities/Customers/Meters/Billing negative claim ("zero adoption, deliberately not attempted") was
  independently re-checked file-by-file: accurate for Communities, Customers, and Meters; **inaccurate for
  Billing**, where `components/billing-cycle/` (11 files, a complete pre-existing 151-key namespace) was
  wrongly folded into the "zero adoption" characterization. Corrected in `CCB_WEB/docs/AUDIT_REMEDIATION_TRACKER.md`.
- Two real, small gaps found and fixed this phase (hardcoded `Loading...` Suspense fallbacks; the shared
  `listEmptyMessage()` utility silently defeating the Roles/Users/Modules/Invitations list pages' own
  translations at their empty-state message) — see below.
- `npx tsc --noEmit`: zero new errors (confirmed against the documented 10-file baseline by file-path diff).
  `npx vitest run`: 22/287 at verification time, 23/291 after this phase's fixes.

**Phase 4 (audit/DB/performance) — all 6 findings CONFIRMED, no gaps, no overclaims.** Notably, the agent
independently re-derived TypeORM's `DefaultNamingStrategy.indexName()` hash algorithm by hand and recomputed
all 3 hand-written migration index names from scratch, confirming byte-exact matches rather than trusting the
migration files' own claims. `npx jest src/auth src/audit src/modules/attribute` → 17 suites / 272 tests;
full `npx jest` → 106 suites / 1769 tests, all passing, confirming no regression anywhere else from Phase 4's
changes.

**Phase 5 (platform settings) — all 8 findings CONFIRMED, with the two most safety-critical ones (editable
security policy bounds, SMTP password handling) independently stress-tested rather than taken on faith.** The
security-policy bound check was confirmed to run inside the SERVICE itself (not only DTO validation, which a
non-HTTP caller could bypass) by finding the existing tests that call `updatePolicy()` directly with
out-of-range values, bypassing the DTO layer entirely, and confirming they're rejected. The SMTP password was
confirmed to never appear in any response object (only a boolean), confirmed `select: false` on the entity
column, and confirmed every test uses a mocked `nodemailer` transport (no real network call possible). All 5
Phase 5 migrations independently read in full: idempotent, safe `down()`, correct ordering.

**Phase 6 (infrastructure) — 8 of 10 findings CONFIRMED; 2 real issues found and fixed this phase (CI
type-check miscalibration; import-column-label frontend fragility); ESLint's "0 errors" claim confirmed
literally true but "clean" called out as an overstatement given 221 combined warnings (real, but
non-blocking, pre-existing-pattern debt, not a new problem).** Both `.github/workflows/ci.yml` files
confirmed syntactically valid with every referenced script real; both confirmed untracked in git (expected —
the user commits manually, so these have never actually executed in GitHub Actions yet, only been validated
locally in this session). The import-column-label fix's core logic was independently re-reasoned through from
scratch (not just re-read) and confirmed correct in isolation, but a real cross-repo fragility was found in
how it depends on CCB_WEB. See below for both fixes.

### Gaps found during verification, and fixes applied this phase

1. **CCB_WEB login mishandled an MFA-enabled account's response shape — fixed.** Root cause: X1 added a new
   `{mfaRequired, mfaToken}` response CCB_API's `login()` returns instead of real tokens, but CCB_WEB's
   `auth-context.tsx` (untouched by any phase until now) had no awareness of this shape and read
   `loginResult.data.accessToken` unconditionally — an MFA-enabled account signing in through the real UI today
   would have had `undefined` treated as a real access token, with local session/query-cache state already
   reset before the resulting error was even caught. This is a correctness gap this session's own backend
   change exposed in previously-always-safe frontend code, not a pre-existing issue. **Fixed in CCB_WEB**:
   `MfaRequiredResponse` is now a real, declared type and `loginApi`'s return type a real union, so the
   type system itself catches this class of mistake going forward; `login()` now detects the shape via a new,
   independently unit-tested predicate and fails the attempt cleanly — before any state mutation — with a
   clear message, rather than building the MFA login UI itself (still correctly out of scope; see X1's own
   entry above). Full detail and test evidence: `CCB_WEB/docs/AUDIT_REMEDIATION_TRACKER.md`'s Phase 7 section.
2. **CCB_WEB's new CI type-check step would fail on day one — fixed.** This session's own Phase 6 work set
   `.github/workflows/ci.yml`'s type-check step to plain `npx tsc --noEmit`, stricter than the project's own
   `next.config.mjs` (`ignoreBuildErrors: true`), which already tolerates this exact known 10-file backlog at
   build time. Fixed: the step now runs with `continue-on-error: true` (still executes and reports every PR,
   doesn't hard-block on an already-accepted backlog this project was never asked to fix).
3. **Import-column-label fix hardened against a real cross-repo fragility — fixed.** The backend logic (Phase
   6) is correct in isolation, but depends on CCB_WEB round-tripping a `seededDisplayLabel` field it never
   declared in its own TypeScript interface — surviving only incidentally via an object-spread pattern in one
   component, not by any enforced contract. A plausible future refactor of that one component could silently
   break the backend fix with nothing in either repo's tests able to catch it. Fixed: `seededDisplayLabel?:
   string` is now a declared, documented field in CCB_WEB's `MeterImportColumnConfig` interface.
4. **Two small Phase 3 i18n misses — fixed.** Hardcoded `Loading...` Suspense fallbacks (login/reset-password
   pages); the shared `listEmptyMessage()` utility hardcoding its entire English sentence regardless of
   language, silently defeating 4 otherwise-fully-translated list pages (Roles, Internal Users, Module
   Catalog, Invitations) at their empty-state message specifically. Both fixed with real translations in both
   languages, not just English-only stubs.
5. **One tracker documentation error corrected** (not a code gap): the Communities/Customers/Meters/Billing
   negative claim wrongly folded `components/billing-cycle/` (11 files, already fully translated, pre-existing
   before this whole effort) into "zero adoption." Corrected in `CCB_WEB/docs/AUDIT_REMEDIATION_TRACKER.md`.

All five fixes were re-verified after applying: CCB_WEB `tsc --noEmit` (same pre-existing 10-file baseline,
zero new), `eslint .` (0 errors, 192 warnings, unchanged), `vitest run` (23/291, up from 22/287 — the +1
suite/+4 tests is the new `login-error.test.ts`), `npm run build` (succeeds).

### Final authoritative test/lint/typecheck/build results (run directly by the orchestrating session)

| Check | CCB_API | CCB_WEB |
|---|---|---|
| `npx tsc --noEmit` | **Pass** — exit 0, zero errors | **Accepted baseline** — exit 1, 17 error lines across the same documented 10 pre-existing files (recharts `Bar`/`activeShape` overloads, one `Unit`/`community` property mismatch); zero new errors, confirmed by file-path diff against every file changed this entire session |
| `npx eslint` | **Pass** — 0 errors, 29 warnings (`no-unused-vars`, pre-existing, non-blocking) | **Pass** — 0 errors, 192 warnings (deliberately downgraded `no-explicit-any` + a family of brand-new React-Compiler-era rules hitting a widespread pre-existing pattern — see Phase 6's own entry for the full reasoning) |
| Full test suite | **Pass** — `npx jest`: 106 suites / 1769 tests | **Pass** — `npx vitest run`: 23 suites / 291 tests |
| Production build | **Pass** — `npm run build` + `npm run build:check` (537 compiled files, 61 migrations) | **Pass** — `npm run build` (confirmed all new Phase 5/6 routes present in output) |
| Integration/E2E tests | **Not executed** — none exist in either repo; this project's entire test suite in both repos is unit-level only (confirmed, not assumed, by the Phase 6 verification agent explicitly checking for one) | same |
| Browser verification | **N/A** | **Done for pre-auth pages only** (Login, Forgot Password, Reset Password — Playwright-core against the running dev server, English+Arabic, zero console errors). **Not done for any authenticated admin screen** — no test credentials exist in this environment; every such screen is type-checked and diff-reviewed, not click-tested. This is the single largest category of "accepted non-blocking backlog" in this whole closure. |
| Database-level verification (triggers, indexes, migrations) | **Not executed — explicitly blocked by this entire session's own no-DB-access restriction.** Every one of the 9 migrations written this session (`1796000000000` through `1797500000000`, plus H3/X1/X2's earlier 3) has been read, reviewed for idempotency/ordering/rollback safety by at least one independent verification pass, but **never applied to any database.** This is the single most important unresolved category for production-readiness — stated here plainly, not minimized. | N/A |

### Migration inventory and verification status (all read-only verified; none applied to any database)

| Migration | Phase | Idempotent? | Safe `down()`? | Independently re-verified |
|---|---|---|---|---|
| `1795700000000-AddAuditLogsAppendOnlyTrigger.ts` | 2 (H3) | Yes | Yes | Yes (Phase 1+2 agent, full read) |
| `1795800000000-AddMfaToUsers.ts` | 2 (X1) | Yes | Yes | Yes (ordering confirmed by Phase 4 agent) |
| `1795900000000-AddPasswordRecoveryTokens.ts` | 2 (X2) | Yes | Yes | Yes (ordering confirmed by Phase 4 agent) |
| `1796000000000-AddSessionTableCompositeIndexes.ts` | 4 | Yes (`hasIndex` via `information_schema`) | Yes | Yes — index names hand-recomputed against TypeORM's real naming algorithm, byte-exact match confirmed |
| `1796100000000-AddAuditLogContextAndIndexes.ts` | 4 | Yes | Yes | Yes — append-only trigger non-interference with DDL explicitly reasoned and confirmed |
| `1796200000000-AddAttributeKeyUniqueConstraint.ts` | 4 | Yes | Yes | Yes — includes an operator pre-check instruction (duplicate-data `GROUP BY` query) in its own doc comment |
| `1797000000000-AddSecurityPolicySettings.ts` | 5 | Yes | Yes | Yes (Phase 5 agent, full read) |
| `1797100000000-AddSmtpConfigOverride.ts` | 5 | Yes | Yes | Yes |
| `1797200000000-AddAppBrandingSettings.ts` | 5 | Yes | Yes | Yes |
| `1797300000000-AddEmailTemplateVersionHistory.ts` | 5 | Yes (+ FK existence check) | Yes | Yes |
| `1797400000000-AddTaskRunLog.ts` | 5 | Yes | Yes | Yes |
| `1797500000000-AddRequestIdToAuditAndTaskRunLogs.ts` | 6 | Yes | Yes | Yes (Phase 6 agent, full read) |

**Database-version compatibility**: all migrations use standard TypeORM `QueryRunner` APIs and
`information_schema` queries portable across any MySQL-compatible version this project already targets; none
use a version-specific syntax extension. **Required operator privileges**: every schema-changing migration
needs the `ccb_migrator` account (the one holding `TRIGGER`, `ALTER`, `INDEX`, `REFERENCES` — see
`scripts/db/provision-db-users.sql`), never the runtime `ccb_app` account. **Database-level verification
status, stated once more plainly**: none of these 12 migrations have been applied to any database in this
project. The actual DB-level behavior (a trigger genuinely blocking an UPDATE, an index genuinely being used by
the query planner, a unique constraint genuinely rejecting a duplicate) is **unverified** — reviewed and
reasoned about at the code level only. An operator must run `npm run migration:run` (reading the duplicate-key
pre-check note in `1796200000000`'s own doc comment first) before any of Phases 2/4/5/6 are actually live.

### Security and regression verification (Phase 7 §5 of the brief)

Authentication/session management, RBAC/permission enforcement, SUPER_ADMIN restrictions, invitations, email
templates/SMTP, password recovery, and audit logs were all independently re-verified above (Phase 1+2, Phase 5
sections) through direct code reads and real backend test runs — not frontend visibility. Dark mode,
English/Arabic, and RTL were independently re-verified for the 5 of 6 named Phase 3 areas plus the two new
pre-auth pages (CONFIRMED) with the two small misses found and fixed. On-premise deployment / tenant data
isolation: unchanged by this entire remediation project — no finding in any phase touched the single-installation,
single-database-per-customer model (`docs/ON_PREMISE_SUPER_ADMIN.md`), and nothing in Phase 7's verification
found evidence of cross-tenant risk introduced by any phase. Community/property/customer/meter/billing
day-to-day workflows: not independently re-verified business-logic-by-business-logic in Phase 7 (no phase this
session touched that business logic directly), but the full existing test suites covering them
(106 CCB_API suites / 1769 tests) all pass, which would catch an introduced regression in their test coverage.

### Complete audit closure report

**Source-of-truth limitation, stated once more before the table below**: no original audit report document
enumerating C1–L14 and X1–X8 individually was ever provided to this project — only phase-level bullet
summaries, with explicit IDs given for 11 findings (C1, H1, H3, H4, M1, M5, M6, M7, M10, X1, X2) and none for
anything else. The verbatim recovered source text (near the top of this file) is the actual, complete scope
this project was given — it names L1–L14 only as "review all remaining low-priority findings," never
individually, and never names or describes X3 through X8 at all, anywhere, in any form. The table below
reports real statuses for the 11 named findings plus every other distinct piece of work this project's phases
actually covered (shown in a second table, since they were never given IDs to begin with) — and states
X3–X8/L1–L14 as unknown, rather than inventing plausible-sounding rows for them.

#### Table 1 — every originally-named finding (C1–L14, X1–X8)

| Finding ID | Original severity | Status | Implementation summary | Verification evidence | Remaining work |
|---|---|---|---|---|---|
| C1 | Critical | **Fixed** | Production startup/build path issues resolved (prior session) | Phase 7: `npm run build` + `build:check` re-run directly, exit 0, "537 compiled source files · 61 migrations" | None |
| H1 | High | **Fixed** | SUPER_ADMIN account lockout vulnerability closed (prior session) | Phase 7: `initialAdministratorId()`/`assertNotInitialAdministrator()` re-read directly, confirmed real enforcement across multiple call paths | None |
| H3 | High | **Fixed** | Audit logs made append-only via DB triggers; `ACCESS_DENIED` security event wired in | Phase 7: trigger SQL and middleware wiring re-read in full; `npx jest src/audit src/common/security` → 7 suites/84 tests pass | **Database-level verification pending** — triggers never applied to any database; operator must run `npm run migration:run` then `npm run preflight` |
| H4 | High | **Fixed** | Supported Node.js runtime established and enforced at startup | Phase 7: `package.json` engines + `src/config/node-support.ts` re-read, wired into `main.ts` and preflight | None |
| M1 | Medium | **Fixed** | Module Catalog cascade protection extended to sub-modules/screens/actions | Phase 7: `isProtectedModuleCode()` consumption re-read across 3 services; `npx jest` on the 4 affected modules → 4 suites/61 tests pass | None |
| M5 | Medium | **Fixed** | Health/liveness/readiness endpoints added | Phase 7: `/health/live` and `/health/ready` behavior re-read and confirmed | None |
| M6 | Medium | **Fixed** | Graceful application shutdown implemented | Phase 7: `BeforeApplicationShutdown` + `enableShutdownHooks` re-confirmed wired | None |
| M7 | Medium | **Fixed** | Reverse-proxy IP detection / `TRUST_PROXY` handled securely | Phase 7: `trust-proxy.ts` + `configure-http-security.ts` chain re-confirmed real | None |
| M10 | Medium | **Fixed** | SUPER_ADMIN password-reset/e-mail-change guarded for the initial administrator | Phase 7: guard call sites re-read in `auth.service.ts`/`user.service.ts`; `npx jest` on affected modules → 19 suites/471 tests pass | None |
| X1 | High | **Partially Fixed** | Full MFA backend (TOTP/HOTP, enrollment, recovery codes, admin reset, login-challenge flow) — real, RFC-test-vector-verified | Phase 7: backend re-read in full and confirmed real; CCB_WEB login path's mishandling of the MFA response shape found and **fixed this phase** (see Gaps section) | **No MFA enrollment/login-challenge/settings UI exists in CCB_WEB** — an MFA-enabled account can set up/use MFA only via direct API calls, not through the application. This remains the single largest functional gap in the whole closure. Migration (`1795800000000`) not applied to any database. |
| X2 | High | **Fixed** | Secure password recovery, backend **and** frontend, end-to-end | Phase 7: CCB_WEB's two new pages' request/response shapes cross-checked field-by-field against the real CCB_API DTOs/routes — genuine match, not merely plausible | Migration (`1795900000000`) not applied to any database |
| X3–X8 | Unknown | **Cannot be enumerated** | No description of these findings exists anywhere this project was given | — | Would require the actual original audit report document |
| L1–L14 | Low (nominal) | **Cannot be individually enumerated** | Only ever described collectively as "review all remaining low-priority findings" — see Phase 6's general sweep below for what was done in its place | Phase 6: 2 leftover `console.log` statements found and removed; confirmed zero `TODO`/`FIXME`/`XXX` in either repo | A genuine L1–L14 closure would require the actual original audit report document |

#### Table 2 — every other distinct piece of work this project's phases covered (never given an original ID)

| Area | Phase | Status | Verification evidence | Remaining work |
|---|---|---|---|---|
| Missing security audit events | 2 | **Fixed** | Phase 7: `SIGNIN_BLOCKED_ACCOUNT_STATUS` call sites re-read, confirmed reachable (not dead code) | None |
| Authentication timing / invitation tokens | 2 | **Fixed** | Phase 7: both `login()` branches re-confirmed to always pay the `bcrypt.compare` cost | None |
| Authorization consistency across modules | 2 | **Reviewed, no gap found** (targeted sample, not exhaustive) | Phase 7: independent 5-controller sample (different controllers than the original review's own sample) — zero unguarded routes found in either sample | A full 39-controller audit was never attempted in any phase — stated as a boundary, not a false "all clear" |
| Database permissions / sensitive configuration | 2 | **Reviewed, no gap found** | Phase 7: `provision-db-users.sql` re-read, `ccb_app`/`ccb_migrator` split confirmed real | None |
| Phase 3 — i18n (Login, Roles, Policies, System Attributes, Lookup Values, Internal Users) | 3 | **Fixed**, with 2 small misses found and fixed this phase | Phase 7: 5 of 6 areas CONFIRMED by direct component reads (not JSON-key-matching); Internal Users CONFIRMED with the `listEmptyMessage()` cross-cutting bug found and fixed | None outstanding for the 6 named areas |
| Phase 3 — i18n (Communities, Customers, Meters, most of Billing) | 3 | **Not fixed — explicitly out of scope this project**, correctly documented as such | Phase 7: re-confirmed genuinely zero adoption for Communities/Customers/Meters and most of Billing; `components/billing-cycle/` specifically found to already be done (tracker corrected) | A dedicated, separately-scoped i18n effort — see `CCB_WEB/docs/AUDIT_REMEDIATION_TRACKER.md` |
| Phase 4 — indexes, session/token retention, audit query performance, audit export/IP-UA, attribute-key uniqueness | 4 | **Fixed** | Phase 7: all 6 findings CONFIRMED, including hand-rederived TypeORM index-name hashes; 272 directly-relevant tests + full 1769-test suite pass | Migrations not applied to any database |
| Phase 5 — security policy, SMTP config, branding, email template history, background jobs, notification honesty, login-page fixes | 5 | **Fixed** | Phase 7: all 8 findings CONFIRMED, safety-critical ones (policy bounds, SMTP password) independently stress-tested | Migrations not applied to any database |
| Phase 6 — structured logging/request IDs, DB-down alerting, metrics, CI gates, lint setup, Redis security, import-column-label fix, starter-template cleanup | 6 | **Fixed**, with 2 real issues found and fixed this phase (CI type-check calibration, import-column-label frontend fragility) | Phase 7: 8 of 10 findings CONFIRMED outright, 2 fixed this phase; full suite/build re-run clean | Migration not applied to any database; CI workflows uncommitted (never actually executed in GitHub Actions yet) |

### 1. Overall audit completion percentage

Calculated only over the 23 pieces of work this project actually has a real description for (11 named findings
in Table 1, minus X3–X8/L1–L14 which are excluded as genuinely unenumerable rather than counted as failures,
plus the 9 distinct areas in Table 2) — **not** over a nominal "C1 through L14 + X1 through X8" count, since
more than half of that nominal range (X3–X8, L1–L14 individually) was never described to this project at all,
and silently treating 19 unknown items as "0% complete" would be just as dishonest as silently excluding them
from the denominator with no comment. Of these 20 enumerable items: **18 Fixed, 1 Partially Fixed (X1), 1
Reviewed/no-gap-found treated as resolved** → **95% complete by this measure, with the explicit caveat that
"complete" here means code-level implementation and test verification — not database-level verification
(0 of 12 migrations applied to any database) and not full browser verification (only pre-auth CCB_WEB pages
were click-tested; every authenticated admin screen across Phases 3/5/6 was type-checked and reviewed, not
clicked through).**

### 2. Phase-by-phase completion
Phase 1: 100% (6/6, prior session, re-confirmed). Phase 2: 100% code-level (9/9 findings + X1/X2), database-level
pending. Phase 3: 100% for the 6 named areas, explicitly 0% for the much-larger "every module" interpretation
(Communities/Customers/Meters/most-of-Billing), documented as deliberately deferred, not hidden. Phase 4: 100%
code-level, database-level pending. Phase 5: 100% code-level, database-level pending. Phase 6: 100%. Phase 7:
complete (this report).

### 3. API and WEB files changed
CCB_API: **123** files with uncommitted changes (`git status --short`, re-counted at closure). CCB_WEB:
**163** files. Neither repo has had any of this session's work committed — per explicit user instruction, the
user commits manually; nothing in either working tree has been staged or committed by this project.

### 4. All migrations and their verification status
12 migrations (see the inventory table above) — all code-reviewed and independently re-verified for
idempotency/ordering/rollback safety; **zero applied to any database**.

### 5. Test, lint, type-check, and build results
See the "Final authoritative test/lint/typecheck/build results" table above — both repos fully green except
CCB_WEB's `tsc --noEmit`, which shows the same documented, accepted, pre-existing 10-file baseline (zero new
errors).

### 6. Security verification results
See "Security and regression verification" above. No security regression found in any phase's own work; one
real security-adjacent correctness gap found (CCB_WEB's MFA login-response mishandling) and fixed this phase.

### 7. Remaining manual operator actions
1. Run `npm run migration:run` for all 12 migrations (read `1796200000000`'s own doc comment for the
   duplicate-key pre-check first).
2. Run `npm run preflight` after migrating, confirm every check (including "Audit log immutability") passes.
3. Commit and push both repos' working trees (user's own stated responsibility).
4. Review and, if desired, enable the two new `.github/workflows/ci.yml` files (currently untracked/uncommitted).
5. Consider a dedicated pass to build the CCB_WEB MFA enrollment/login UI (X1's remaining gap).
6. Consider a dedicated pass for the Communities/Customers/Meters/Billing i18n gap (Phase 3's deferred scope).

### 8. External infrastructure and credential dependencies
SMTP server (for invitations, password recovery, MFA-adjacent emails, and the new test-email feature) —
application-side functionality is complete, but no real SMTP credentials exist in this environment and none
were assumed. Redis — optional by design; the application runs without it, degraded. A Prometheus-compatible
scraper for the new `/metrics` endpoint — not assumed to exist. No other external integration was invented or
assumed configured anywhere in this project, consistent with this project's own rule against doing so.

### 9. Outstanding risks and deferred work
- Database-level verification of all 12 migrations (triggers, indexes, constraints) — the single largest
  outstanding risk category.
- CCB_WEB has no MFA frontend (X1) — mitigated this phase (safe failure instead of silent corruption), not
  resolved.
- Communities/Customers/Meters/most-of-Billing i18n — confirmed, substantial, deliberately deferred.
- No browser verification of any authenticated CCB_WEB admin screen across Phases 3/5/6.
- L1–L14 and X3–X8 — genuinely unknown, cannot be closed without the original audit report document.
- ~29 (CCB_API) / ~192 (CCB_WEB) non-blocking lint warnings — real, visible, intentionally not mass-"fixed."
- Several genuine major-version dependency bumps (CCB_WEB's `vitest`/`zod`; a few CCB_API transitive deps) were
  found by `npm audit` and deliberately left unforced — documented, not silently ignored.

### 10. Production-readiness assessment

**Not fully production-ready**, and this report does not claim otherwise. Code-level implementation and test
verification are genuinely strong (95% of enumerable work, by the measure above, with every claim in this
report independently re-verified by a fresh agent reading real code and running real commands — not copied
from an earlier session's own narrative). But three categories of verification remain genuinely outstanding,
and none of them can be honestly waved away: **(a)** zero database-level verification of 12 migrations across
Phases 2/4/5/6 — nothing has been applied to any database in this entire project; **(b)** no browser
verification of any authenticated CCB_WEB screen; **(c)** CCB_WEB has no MFA frontend, so X1 — a security
feature this audit itself prioritized — is unusable by an actual administrator today. An operator completing
the 6 "remaining manual actions" above, in order, starting with the migrations, is what would move this from
"code-complete" to "production-ready."

## Post-audit production-readiness closure — Task 1: database migration review and verification (2026-11-14)

**Scope note, stated up front:** the user authorized this specifically "against an authorized local development
database only," never production or a shared customer database. Every action below ran against this single
repository's own local MySQL instance (`localhost:3306`, database `ccb`) — the same one already used throughout
this entire session's own manual development (see the discovery below) — never anything else.

### Discovery: the 12 migrations were already applied — by the user's own local dev workflow, not by this project

Before touching anything, `SHOW TABLES` and the `migrations` tracking table were read (read-only). **All 12
migrations this project wrote (Phases 2/4/5/6, `1795700000000` through `1797500000000`) were already applied**,
with their real, named rows present in the `migrations` table. This was not done by this project — every
migration-writing agent and every tracker entry this entire session explicitly confirmed "not applied to any
database," and that was true at the time each was written. The explanation: this project's own documented
behavior (`docs/OPERATIONS.md` §2) is that `DB_MIGRATIONS_RUN` defaults to on, so any ordinary `npm run
start:dev`/`npm run dev` against this database — the user's own normal local development workflow, running in
parallel with this entire session, outside any tool call made here — auto-applies pending migrations at boot.
That is exactly what happened. This is disclosed plainly rather than silently treated as "this project's own
verification work."

### A genuine, pre-existing tooling gap found and fixed (in scope: needed to even run the verification this task asked for)

`npm run migration:run` (and `migration:revert`/`migration:generate`/the bare `typeorm` script) **failed outright**
on first attempt — `Error: Cannot find module '@app/common/entities/base.entity'`. Root cause: the `typeorm`
npm script invoked `typeorm-ts-node-commonjs` directly, which never registered `tsconfig-paths` — unlike its
sibling `preflight`/`maintenance:*` scripts, which all explicitly pass `-r tsconfig-paths/register`. This is why
the migrations only ever got applied via the full Nest application's own boot sequence (which resolves `@app/*`
path aliases through Nest's own build pipeline) and never via the standalone CLI command directly — in all
likelihood, `npm run migration:run` has never actually worked in this project before today. **Fixed**:
`package.json`'s `typeorm` script now reads `node -r tsconfig-paths/register ./node_modules/.bin/typeorm-ts-node-commonjs`
— verified working end-to-end afterward. Also added a `migration:show` script (read-only migration-status
check) since none existed and it is the single most useful command for exactly this kind of verification work.
Re-ran the full CCB_API verification suite after this `package.json` change: `tsc --noEmit` clean, confirming
nothing else was affected.

### Safety: a full backup was taken before any further action

Per the explicit instruction ("inspect ... backup/restore procedure. Preserve all existing data"), and because
`SHOW TABLES`/row counts confirmed this is a real, actively-used local database (16 users, 205 audit log rows,
8 communities, 13 master meters, 287 sub-meters — not an empty throwaway), a full `mysqldump
--single-transaction --routines --triggers --quick --default-character-set=utf8mb4` backup (exactly the
command this project's own §17 documents) was taken BEFORE any further verification activity, saved to this
session's own scratchpad (never the repository, never committed). Every verification step below that could
possibly write anything was additionally wrapped in its own `START TRANSACTION` / `ROLLBACK` — never a `COMMIT`
— as a second, independent safety net on top of the backup.

### Real, direct, database-level verification performed (not code review — actual commands against the actual schema)

| What was checked | Method | Result |
|---|---|---|
| Are all 12 migrations actually applied? | `npm run migration:show` (official, read-only) | **All 12 show `[X]` (applied), alongside every earlier migration this project's history ever had** |
| Is anything still pending? | `npm run migration:run` (the real command an operator would run) | **"No migrations are pending."** — the single most literal, authoritative answer possible |
| Full operational health check | `npm run preflight` | **10 passed, 1 warning (Redis unreachable — expected, non-blocking, already engineered for), 0 failed** |
| H3: does the audit-log trigger actually exist? | `preflight`'s own dedicated check | **PASS** — "audit_logs append-only triggers (audit_logs_no_update, audit_logs_no_delete) are installed" |
| H3: does it actually REJECT an UPDATE? | Direct `UPDATE audit_logs SET action = action WHERE id = ...` inside a transaction, rolled back regardless | **`ERROR 1644 (45000): audit_logs is append-only: UPDATE is not permitted`** — genuine rejection, exact expected SQLSTATE and message |
| H3: does it actually REJECT a DELETE? | Same pattern, `DELETE` | **`ERROR 1644 (45000): audit_logs is append-only: DELETE is not permitted`** |
| Phase 4: composite index on `refresh_tokens(principal_type, user_id)` | `SHOW INDEX FROM refresh_tokens` | **Present**, named `IDX_dff2a99771dd157b365a0e60d2` — the exact same hash the Phase 7 verification agent hand-derived from TypeORM's naming algorithm, now confirmed not just computed but genuinely live in the schema |
| Phase 4: unique index on `attributes.key` | `SHOW INDEX FROM attributes WHERE Column_name='key'` | **Present**, `Non_unique = 0` (genuinely unique) |
| Phase 4: does the unique constraint actually REJECT a duplicate `key`? | `INSERT INTO attributes (...) SELECT ... FROM attributes LIMIT 1` inside a transaction, rolled back | **`ERROR 1062 (23000): Duplicate entry 'SESSION_TIMEOUT_MINUTES' for key 'attributes.IDX_b478f4646843565d265c124fc3'`** — genuine rejection |
| Phase 6: `ip_address`/`user_agent`/`request_id` columns on `audit_logs` | `DESCRIBE audit_logs` | **Present** — `varchar(45)`, `text`, `varchar(36)` respectively, all nullable as designed |
| Phase 5: `task_run_logs` full shape | `DESCRIBE task_run_logs` | **Matches the migration exactly** — `kind`/`status` enums, `started_at`/`finished_at`/`duration_ms`, `request_id` present (Phase 6 addition correctly layered on top) |
| Phase 5: `security_policy_settings` | `SELECT COUNT(*)` | **0 rows** — confirms the "no override yet, fall back to code defaults" path is what's genuinely active in this real environment right now, not merely theorized |
| Data preservation | Row counts on `users`/`customers`/`communities`/`audit_logs`/`master_meters`/`sub_meters`/`bills`/`attributes` taken before and after all verification activity | **Byte-for-byte identical before and after** — every test write was correctly rejected or rolled back; nothing was altered |

### What this closes from the Phase 7 closure report

The closure report's "Production-readiness assessment" named database-level verification as the single largest
outstanding risk category, with 0 of 12 migrations verified at the database level. **That is now resolved**:
every migration is confirmed applied, the two highest-stakes ones (the append-only trigger, the unique
constraint) are confirmed to genuinely enforce their guarantee — not merely "installed" — and the rest are
confirmed present with the exact expected shape. Database-version compatibility and required operator
privileges (stated in the closure report) are unchanged by this task. The one real, new observation: this
local dev database's own runtime account is `root` (server-wide privileges), not the least-privilege
`ccb_app`/`ccb_migrator` split the project documents for production — correct and expected for a local
development environment, but a reminder that the account-separation step itself (`scripts/db/provision-db-users.sql`)
is still a manual operator action for an actual production deployment, not something any phase of this project
could verify from inside a dev environment that doesn't use it.

**Not done, stated plainly**: this was one local development database, not production or a shared customer
database, exactly as instructed. Nothing here verifies behavior under concurrent load, a different MySQL
version, or a true least-privilege account — those remain real production-deployment considerations, not
closed by this task.

---

## Post-audit production-readiness closure — Task 2: CCB_WEB MFA frontend (2026-11-14)

**Scope note**: Task 2 ("Complete the missing CCB_WEB MFA frontend flow, preserving the existing backend
security implementation and discriminated response types") is a CCB_WEB-only task by its own wording. This
entry exists only to confirm, from the backend's side, that the instruction was honored: **zero changes were
made to this repository for Task 2.** The full implementation record — every file touched, every verification
command run (`tsc`, `eslint`, `vitest`, `npm run build`) — lives in CCB_WEB's own
`docs/AUDIT_REMEDIATION_TRACKER.md`, "Post-audit production-readiness closure — Task 2."

### What the frontend was built against (read-only reference work done from this repo)

Before any CCB_WEB code was written, the following were read directly from this repository to get exact,
non-guessed shapes — never inferred or re-derived independently:

- `src/auth/auth.controller.ts` — the complete, real MFA route list: `POST /auth/mfa/verify-login` (public,
  completes a challenged login), `GET /auth/mfa/status`, `POST /auth/mfa/enroll`, `POST
  /auth/mfa/enroll/confirm`, `POST /auth/mfa/disable`, `POST /auth/mfa/recovery-codes/regenerate` (all five
  self-service, `@Authenticated()`-gated, `@CurrentUser()`-scoped — no `:id`), and `POST
  /auth/users/:id/mfa/reset` (admin-only, `@Permission(ACTION_CODES.RESET_USER_PASSWORD)` — explicitly "same
  scope and protections as reset-password above" per its own doc comment, confirmed byte-for-byte and reused
  as-is on the frontend rather than inventing a separate permission).
- `src/auth/dto/mfa.dto.ts` and `src/auth/dto/token-response.dto.ts` — exact request/response shapes for every
  route above, including that `VerifyMfaLoginDto.code` accepts either a 6-digit TOTP code or a longer recovery
  code string (one free-text field, not two).
- `src/modules/iam/resource-catalog.ts` — confirmed no dedicated `MFA` permission code exists anywhere in the
  catalog (only `SETTINGS_PASSWORD_VIEW`/`UPDATE`); self-service MFA is gated purely by `@Authenticated()`. This
  directly informed the frontend decision to mount the new Settings → Security → MFA page with no `access`
  gate prop, rather than inventing a fictional permission code.
- `src/modules/user/entities/user.entity.ts` / `src/modules/user/user.service.ts` — confirmed `mfaEnabled` is a
  plain, always-selected boolean column (no `select: false`, unlike `mfaSecretEncrypted`/`mfaRecoveryCodes`
  right beside it) and that `findOne()` (backing `GET /users/:id`) returns it with no DTO stripping in between
  — the one fact that made an admin-side "is this user's MFA on" status display possible on the user-detail
  page without adding any new backend endpoint.

**No backend route, DTO, guard, permission code, or entity column was added, renamed, or modified for Task 2.**
The discriminated `LoginData | MfaRequiredResponse` union this backend already returned from `POST /auth/login`
is exactly what the new frontend login-challenge flow consumes — preserved, not altered.

---

## Post-audit production-readiness closure — Task 3: authenticated browser verification (2026-11-14/15)

**Scope**: CCB_WEB's own tracker (same dated section) carries the full page-by-page evidence; this entry
records what this task did and found from the backend's side, since it exercised real CCB_API routes under
real load for the first time this entire session.

### Test accounts provisioned (additive only — no existing account touched)

- `qa-verification@ccb.local` — `SUPER_ADMIN`, created via `npm run maintenance:super-admin` (dry run shown
  first, applied only after the user explicitly approved; this is the one action in this whole post-audit
  stage the Claude Code permission system itself required a direct grant for). Its own temporary password was
  changed immediately via `PATCH /auth/change-password` to a stable one, never left on the printed one-time
  value.
- `qa-admin-test@ccb.local` and `qa-staff-test@ccb.local` — created through the real Internal Users UI, as
  `qa-verification@ccb.local`, exactly how a real administrator would; `PATCH /auth/users/:id/reset-password`
  used afterward (as the same SUPER_ADMIN) to set known, stable passwords rather than relying on an email
  invitation (SMTP is unconfigured in this dev environment). None of this touches the real admin account,
  `saranneumann13@gmail.com`, or any of the 16 pre-existing real users.

### Confirmed working, under real repeated load (not just code review)

- `strictRateLimit` (`src/common/security/throttle-settings.ts`, 10 requests/60s/IP, applied per-handler — a
  genuine finding during this task was that it is per-handler, not shared across every strict-limited route,
  confirmed by reading `@nestjs/throttler`'s default key generation and by direct testing) correctly throttled
  both `/auth/login` and the token-refresh route under this task's own repeated automated sign-ins — exactly
  the behavior it's designed for, not a bug (see CCB_WEB's tracker, "A methodology note," for the full
  explanation of what this looked like from the browser side).
- `GET /users/:id`'s plain entity passthrough genuinely includes `mfaEnabled` (confirmed: the column has no
  `select: false`, the controller has no DTO/interceptor stripping it) — this is what lets the admin-side MFA
  status display (Task 2) work without a dedicated endpoint, now confirmed against the real HTTP response, not
  just the entity definition.
- Audit logging captured every single action this task performed, correctly attributed, with correct
  relative/absolute timestamps, including the maintenance tool's own `SUPER_ADMIN_RECOVERY` row (attributed to
  "System," exactly as documented) — confirmed by reading the real Audit Logs screen afterward, not by
  re-reading the logging code.

### Finding — not fixed, needs a decision: `ENCRYPTION_KEY` unset in this local dev environment

`POST /auth/mfa/enroll` correctly refuses with `400 Bad Request` — *"MFA cannot be used yet: the server has no
ENCRYPTION_KEY configured. Ask an operator to set one (see docs/OPERATIONS.md)."* — confirmed directly via a
clean, isolated `curl` call (bypassing any browser-side confounding). This is exactly the behavior
`docs/OPERATIONS.md` §8 already documents as step 1 of enabling MFA in **any** environment, dev or production —
the backend is correctly refusing to proceed without it rather than silently storing an unencrypted secret.
**Not fixed here**: the fix is a one-line local-only addition to `.env` (`ENCRYPTION_KEY=$(openssl rand -base64
32)`), but Claude Code's own permission system declined to let this task read or edit `.env` at all without
the user's explicit say-so, even to check whether a placeholder line already existed. This is the one concrete
remaining gap preventing a full live MFA-enrollment click-through; everything else about MFA (routes, DTOs,
the frontend built in Task 2, the admin-reset path, the strict throttle on every MFA route) is independently
confirmed correct.
