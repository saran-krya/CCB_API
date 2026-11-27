# Administrators — SUPER_ADMIN, SYSTEM_ADMIN, BUSINESS_ADMIN — who is responsible for what

> **Status (2026-11-25, final three-level hierarchy).** Implemented in the API and the web app **in code and documentation only**. After the instruction "do the task only, no tests at all" nothing was compiled, linted,
> built, run in a browser or rendered, **no migration was executed**, and the specs written or re-aligned for these edits were **not run** (some older ones still pin earlier behaviour — see "Open items").
> Companion documents: **[PLATFORM_RBAC.md](PLATFORM_RBAC.md)** (the two RBAC scopes and the three levels, in full), [AUDIT_SEPARATION.md](AUDIT_SEPARATION.md), [EMAIL_ARCHITECTURE.md](EMAIL_ARCHITECTURE.md),
> [READING_SOURCE_RESPONSIBILITIES.md](READING_SOURCE_RESPONSIBILITIES.md), [INTEGRATION_RESPONSIBILITIES.md](INTEGRATION_RESPONSIBILITIES.md), [BOOTSTRAP_AND_HANDOVER.md](BOOTSTRAP_AND_HANDOVER.md).
> Part of [ON_PREMISE_SUPER_ADMIN.md](ON_PREMISE_SUPER_ADMIN.md) §3 / §3.1 (Users, Roles and Policies as SUPER_ADMIN-only "administration permissions") is **superseded** by this document, and **every earlier statement that SUPER_ADMIN is
> platform-only or has no business access is superseded too** — it is the cross-scope owner. What stays true is that a **SYSTEM_ADMIN** (and any other platform-only role) has no business access.

> **The SUPER_ADMIN is a fixed identity, not a manageable role (2026-11-25).** It is the installation's one fixed top-level administrator, with access to both areas; its permissions are predefined and enforced by the
> application. Its role and its system policy are therefore **not listed, opened, attached, detached or assigned by role / policy management for anyone** (a super administrator included) — only the system creates it. The
> two scopes are **System** (System Administration) and **Business** (Business Administration); *System-managed* is only an ownership / protection attribute of a predefined role or policy, not a third scope. See
> [PLATFORM_RBAC.md](PLATFORM_RBAC.md) §0.1.

CCB is **ONE application, ONE login flow, ONE shared sidebar / header kit**. There are no separate consoles, no role-switch dropdown, no toggle and no multi-tenancy (`tenant_id` does not exist). The roles a user
holds decide which **RBAC scope** the account is in — **PLATFORM** or **BUSINESS** — and the scope decides which of the sidebar's **two top-level expandable parents** are drawn (*System Administration*, *Business Administration*,
each narrowed to the modules and actions the user holds, or — for the one cross-scope identity — both). The two scopes are strictly isolated on the server ([PLATFORM_RBAC.md](PLATFORM_RBAC.md) §1, §4).

| Level | Roles | Responsibility | Never |
|---|---|---|---|
| **Owner — System Administration + Business Administration** | `SUPER_ADMIN` (predefined, protected; the **one cross-scope identity**, granted by its exact name) | Primarily the owner / master account, **fully functional**: everything below the platform **and** everything below the business — creating system administrators and business administrators, setup, the platform and the business | **approve** (the 9 business-approval codes are never granted to it), be a workflow approver, act as a break-glass bypass, manage a **business administrator's account** after activation (it keeps the invitation) |
| **PLATFORM** | `SYSTEM_ADMIN` (predefined, protected, system-managed) and the **platform roles** an administrator creates (Platform Configuration Admin, Infrastructure Admin, Platform Auditor, …) | **System Administration only**: platform configuration, **system administrators, platform roles and platform policies**, global security and authentication, the system permission catalogue, SMTP / global e-mail infrastructure, system e-mail templates, the **connection** of meter reading sources and integration sources, system health, background jobs, the platform audit trail | **any business data or business operation** — no business API is open to a platform role, by role or by permission; no break-glass; approves nothing; create or assign `SUPER_ADMIN`; assign a business role; grant itself privileges |
| **BUSINESS** | `BUSINESS_ADMIN` (predefined, protected, system-managed) and the business roles it creates (Billing Manager, Meter Operator, Finance Officer, Customer Support, …) | **Business Administration only**: communities, properties, units, customers, meters, readings, tariffs, agreements, billing, approvals, internal users, business roles and their permissions, business policies, **reading-source registration, mapping and monitoring**, **business e-mail** (customer, billing, service agreement, workflow, operations), the **Business Activity Audit** | holds a platform permission, **sees System Administration**, grants beyond what it holds, touches platform accounts / roles / policies, renames or deletes itself, loses its system policy |

Every role other than the three predefined ones is configurable and never hard-coded.

## Ownership matrix

(**"Platform admin"** below = SYSTEM_ADMIN and the other platform roles. The **SUPER_ADMIN is cross-scope**: wherever a row says the platform administrator or the business owns something, the SUPER_ADMIN holds the same
authority in the matching scope — with the two limits above: it never approves, and it does not manage a business administrator's account after activation.)

| Area | Platform admin (SYSTEM_ADMIN, platform roles) | BUSINESS_ADMIN (and the business roles it delegates to) |
|---|---|---|
| First launch, platform setup wizard, creating the **initial SYSTEM_ADMIN** and the **initial** (and further) BUSINESS_ADMIN | **SUPER_ADMIN owns** | — |
| System administrators / platform administrators (accounts) | **owns** (`PLATFORM_ADMIN_*`) — the **only** accounts it can see, create, edit, deactivate, delete or assign a role to; `SUPER_ADMIN` is assigned by a super administrator only, and a SYSTEM_ADMIN **never sees the owner's own account** | cannot see, edit or assign |
| System roles and System policies | **owns** (the shared `*_ROLE` / `*_POLICY` codes — there is no platform twin; it reaches System roles and policies only; the system permission catalogue needs `VIEW_POLICY` **and** the System scope) — only within the permissions it holds itself | cannot see, edit, attach or assign |
| Internal users (the organisation's employees), user-role assignments | **no access** (list leaves them out, a read is 404, a write is 403) — *SUPER_ADMIN: in its Business scope* | **owns** (bounded delegation, below) |
| Business roles, role permissions (policy attach / detach, inline policies, the legacy permission-tree editor), business policies | **no access** — *SUPER_ADMIN: in its Business scope* | **owns** |
| Global security policy, authentication, sessions, MFA rules | `PLATFORM_CONFIG_*` | — |
| SMTP / mail transport, e-mail branding, global delivery defaults | `PLATFORM_CONFIG_*` / `EMAIL_PLATFORM_MANAGE` | — (never sees SMTP secrets or a mail-server error) |
| System / authentication / account / security e-mail templates and events | `EMAIL_PLATFORM_MANAGE` | — |
| Business e-mail templates and events (customer, billing, service agreement, workflow, operations) | **no access** | **owns** (sends through the global SMTP) |
| Reading source **connection** (address, credentials, certificates, allow-list, webhook secret), connection tests | `READING_SOURCE_CONNECTION_MANAGE` / `READING_SOURCE_TEST` | — (never returned, never changeable: 403 naming the setting) |
| Reading source registration, type, business settings, mapping, schedule, DTU / meter identifiers, run now, monitoring, raw payloads, the provider meter-master import | **no access** | **owns** |
| Integration source (EPMS / PMS / ERP / CRM) **connection** — base URL, credentials, webhook secret, connection test, connection health and the technical error text; switching a source off | `PLATFORM_INTEGRATION_MANAGE` | **also** with `INTEGRATION_SOURCE_MANAGE` (full access to the integration part; amended 2026-11-27 — see [INTEGRATION_RESPONSIBILITIES.md](INTEGRATION_RESPONSIBILITIES.md)); with VIEW / SYNC only: never returned, never changeable (403 naming `authConfig`) |
| Integration source registration, type, supported entities, field mapping, ownership rules, direction, schedule, switching on, deleting, sync runs and retries, sync history, conflict resolution ([INTEGRATION_RESPONSIBILITIES.md](INTEGRATION_RESPONSIBILITIES.md)) | **no access** (it sees the registered list only) | **owns** (`INTEGRATION_SOURCE_VIEW` / `_MANAGE` / `_SYNC`) |
| System health, application information, background jobs, module catalog, platform dashboard | `PLATFORM_OPERATIONS_*`, `PLATFORM_CONFIG_*` | — |
| Audit | the **platform trail** (`PLATFORM_AUDIT_VIEW` / `_EXPORT`) | the **Business Activity Audit** (`BUSINESS_AUDIT_VIEW`, no export); neither reads the other's rows ([AUDIT_SEPARATION.md](AUDIT_SEPARATION.md)) |
| Communities, properties, units, customers, meters, readings, tariffs, billing, agreements | **no access** — *SUPER_ADMIN: yes (it holds every business code but the approvals)* | **owns** |
| Business approvals (tariffs, billing cycles, bill runs, registrations, readings) | **never** — and the SUPER_ADMIN **never** either | may approve (it is a normal approver role) |
| System attributes, lookup values (system configuration data — common permissions) | may hold them; editing a SYSTEM-scope attribute is the two predefined platform roles' (SUPER_ADMIN, SYSTEM_ADMIN — by exact role name) | delegable to business roles |

## First launch and setup (`src/modules/setup`)

1. **No SUPER_ADMIN yet** (`BOOTSTRAP_SEED_ADMIN=false`, or every account lost): the sign-in page asks `GET /setup/status` (public) and sends the visitor to `/setup`.
   `POST /setup/initial-super-admin` (public, strictly throttled) creates the first SUPER_ADMIN. It is **not** open registration: it needs the one-time **setup token** the API prints to its
   own log the first time the status is asked (or `INITIAL_SETUP_TOKEN`, ≥ 16 characters, for an unattended install). The token is **derived** — an HMAC of the current time window under
   `JWT_SECRET` — so it is **never stored or held in memory**: every API process of the installation accepts the same token, a restart prints it again, and it expires on its own
   (`SETUP_TOKEN_TTL_HOURS`, default 24: a printed token works for that window and the next). It is compared in constant time. What closes the page is the **database**: the request is refused
   (the same 403 as a wrong token) the moment any SUPER_ADMIN exists, on every process, and the transaction that creates the account re-checks under a lock on the SUPER_ADMIN role. No default
   password exists; the person chooses their own under the usual policy. Details and the handover procedure: [BOOTSTRAP_AND_HANDOVER.md](BOOTSTRAP_AND_HANDOVER.md). This path **needs no scope table**
   (SUPER_ADMIN is platform by its name).
2. **Platform setup** (`/platform/setup`, SUPER_ADMIN; the setup routes stay `@Roles(SUPER_ADMIN)`): `GET /setup/overview` — application / database, security, infrastructure (SMTP, Redis: warnings, never
   blockers), global defaults, system administrator, business administrator, review (the page's sections: *Platform configuration / E-mail configuration / Initial system administrator / Initial business administrator*). `POST /setup/system-admin` creates the **initial
   SYSTEM_ADMIN** (2a below) and `POST /setup/business-admin` creates the **initial
   BUSINESS_ADMIN**: the predefined role is found or created and assigned **by the API** — the request has no role field and the page has no role dropdown — and the account is created **by the system on the administrator's behalf**
   (`SYSTEM_ACTOR`; the SUPER_ADMIN is named on the setup audit row). By invitation (e-mail) or, for an installation without e-mail, with a temporary password that must be replaced at first sign-in. A retry with the
   same address returns the account; a different address is refused for the *initial* administrator — **another business administrator is added with `POST /setup/business-admins`** (the same flow, the same automatic role).
   `POST /setup/complete` writes the marker (`attributes.INITIAL_SETUP_COMPLETED`, read-only in System Attributes) once every required step is done. Audit module `setup`. The customer-nominated administrator activates their own
   account from the e-mailed link; the customer then owns the business.
2a. **The initial SYSTEM_ADMIN** (`POST /setup/system-admin`, `@Roles(SUPER_ADMIN)`) is created the same way as the business administrator — **no role and no policy is chosen**: the API first **verifies the protected chain**
   (`SystemAdminProvisioningService`: the `SYSTEM_ADMIN` role found or created, never duplicated; its one system-managed `SYSTEM_ADMIN Policy` attached; that policy really granting permissions) and only then creates the
   account holding that one role (SYSTEM_ADMIN → `SYSTEM_ADMIN Policy` → platform ∪ common permissions). A same-named role that is not system-managed is refused, never adopted (rename it first). Invited by e-mail or with a
   temporary password; a retry with the same address returns the account; a business administrator cannot reach the route (and cannot create or assign `SYSTEM_ADMIN` anywhere else). **Both administrators must be able to sign
   in** for the setup to read complete (see the upgrade note below). PLATFORM_RBAC.md §6.1.
3. **What a SUPER_ADMIN may do with a business administrator's account after that** is its **invitation** (PLATFORM_RBAC.md §13, a *handover* invitation — the initial administrator's, and any it added): view it in every status (an accepted one
   stays as history) and re-send, re-issue or cancel it — from the Initial setup page (`/setup/business-admin/:id/invitation`) **or** the Invitations page — to the address the account already has (and correct the address of a
   *cancelled*, not-yet-activated one). **A super administrator alone** may (`AccountInvitationService.assertPlatformAdministrator`, held again in `assertMayIssueStaffLink` and `cancel`); a business administrator, a SYSTEM_ADMIN and any
   holder of the Users permissions are refused. **It cannot edit the account's ordinary data, its password, its roles or manage it as an internal user** (`BUSINESS_ADMIN_ACCOUNT_OWNED_BY_BUSINESS`, enforced in
   `UserRoleService.assertActorMayModifyUser` / `addRolesToUser`) — from activation the business administrator administers it — so this is no way into the business's staff.
3a. **Further system administrators** (after the initial one) are created by the SUPER_ADMIN (or by a SYSTEM_ADMIN holding `PLATFORM_ADMIN_CREATE`) under *System Administration → System users* with `POST /account-invitations/system-administrators`: the API always assigns `SYSTEM_ADMIN`, the request may add other
   *platform* roles, never `SUPER_ADMIN` and never a business role (PLATFORM_RBAC.md §6.1).
4. **Existing installations are never forced through any of it**: the first-launch page exists only while there is no SUPER_ADMIN, nothing redirects anyone to the setup page.

## The predefined BUSINESS_ADMIN role (`modules/iam/business-admin-provisioning.service.ts`)

* Created / reconciled on **every start** (after the catalogue sync) and by the setup, in one transaction, **idempotently** (no duplicate role, policy, statement or attachment; a repeat writes nothing and audits nothing).
* Its permissions are ONE system-managed policy, `BUSINESS_ADMIN Policy`, **derived from the permission catalogue**: every active action code that is not a platform permission. Nothing is listed in the web
  app. A code added to any business resource reaches the role on the next start — **including the business e-mail codes, the business reading-source codes and `BUSINESS_AUDIT_VIEW`** — and a platform code
  (the `PLATFORM_*` ones included) can never be in it (`isAdministrationActionCode`).
* A pre-existing role that already has the name but is not system-managed is **never silently widened**: it is reported (`needs-adoption`, with the holder count) and left as it is. Only the SUPER_ADMIN
  confirming it in the setup (`adoptExistingRole`) attaches the system policy.
* Protected: the name is reserved (look-alikes too); it can be neither renamed nor deleted; only a super administrator may edit its record; **nothing can be attached to it or detached from it**; its system policy
  cannot be edited or deleted. **Its accounts are protected too** (below).

## The predefined SYSTEM_ADMIN role (`modules/iam/system-admin-provisioning.service.ts`)

* The mirror of the BUSINESS_ADMIN provisioning, rule for rule: created / reconciled on **every start** (after the catalogue and the SUPER_ADMIN grants), idempotently, in one transaction, audited (`PROVISION_SYSTEM_ADMIN_ROLE`).
* Its permissions are ONE system-managed policy, `SYSTEM_ADMIN Policy`, **derived from the permission catalogue**: every active code that is a **platform or common** permission (`isSystemScopeRolePermittedActionCode`) — never a business code.
  A code added to a platform resource later reaches the role on the next start.
* A role that already carries the **exact** name without being system-managed is **never silently widened or adopted**: it is reported (`needs-adoption`), left as it is, and no system administrator can be created until it is renamed.
* Protected like the other predefined roles: reserved name (look-alikes too), never renamed, deleted or re-scoped, **nothing can be attached to or detached from it**, its policy cannot be edited or deleted. It is a **platform role by its
  exact name** (so it needs no scope-table row to be one). A SYSTEM_ADMIN cannot create or assign `SUPER_ADMIN`, cannot assign a business role, cannot change its own roles, and creates / manages other SYSTEM_ADMIN accounts only through
  its `PLATFORM_ADMIN_*` permissions, within what it holds itself.

## Permission architecture (no second system)

Unchanged model: `users → user_roles → roles → role_policies → policies → policy_statements`; a permission is an action code; `IamService.getActionCodesGrantedByPoliciesForRoles` is the one resolver. Every
code belongs to **one of three buckets** (`modules/iam/administration-permissions.ts`; the table and the enforcement points are in [PLATFORM_RBAC.md](PLATFORM_RBAC.md) §2 and §4):

1. **PLATFORM** (`ADMINISTRATION_*`) — only a platform role or policy may list them: the platform administrators', audit, configuration and operations resources (`PLATFORM_ADMIN`,
   `PLATFORM_AUDIT`, `PLATFORM_CONFIG`, `PLATFORM_OPERATIONS`), the reading sources' **connections** (`READING_SOURCE_CONNECTION_*`), **platform e-mail** (`EMAIL_PLATFORM_MANAGE`) and the nav-only
   `VIEW_RESOURCE`.
2. **COMMON** — `ACCOUNT` (own settings), `ATTRIBUTE`, `LOV`, and `ROLE` / `POLICY` (one set of Roles / Policies codes for both administration areas — no platform twin; the actor's scope decides which roles and policies a request reaches): either scope may list them.
3. **BUSINESS** — everything else; only business roles / policies may list them. **Delegable** by the BUSINESS_ADMIN: Users, Roles and Policies (`VIEW/CREATE/EDIT/DELETE_USER`, `RESET_USER_PASSWORD`, `*_ROLE`,
   `*_POLICY`), the business side of the reading sources and the business e-mail.

A **platform-only** role (SYSTEM_ADMIN and the platform roles an administrator creates) holds **platform ∪ common** only — an **allow-list** (`isSystemScopeRolePermittedActionCode`); the resolver keeps only those codes for any
principal that holds a platform role other than SUPER_ADMIN, and the `SYSTEM_ADMIN Policy` is synced to exactly that set on every start. The **SUPER_ADMIN** — the one cross-scope identity, recognised by its exact role name — holds
**every code except the 9 business approvals** (`isSuperAdminPermittedActionCode`), and the `SUPER_ADMIN Policy` is synced to that set (an approval code is stripped on every start). A platform role created by a platform administrator is a
row in `rbac_scopes` (**staged migration — not applied**: until it is, only SUPER_ADMIN and SYSTEM_ADMIN — platform by exact name — are platform roles).

### Bounded delegation — nobody can reach beyond itself

* **assignment boundary** (existing): a role can be handed out only by someone who holds every permission it grants; SUPER_ADMIN is never assignable by anyone else;
* **policy scope** (`PolicyAccessService` + `AssignmentBoundaryService.assertCodesWithinScope`): a policy can be authored, changed, deleted, attached or detached only within the permissions the caller holds itself;
  a policy attached to a protected role, or one granting more than the caller holds, is out of reach — for a platform author exactly as for a business one;
* **protected accounts** — SUPER_ADMIN accounts and role are invisible to, and untouchable by, everyone but a super administrator; the **BUSINESS_ADMIN role may be handed out only by a SUPER_ADMIN (the setup's provisioning,
  or creating an additional business administrator) or a BUSINESS_ADMIN**, and **a BUSINESS_ADMIN's account may be modified only by a BUSINESS_ADMIN** — the SUPER_ADMIN creates it and keeps the invitation, nothing more
  (`isBusinessAdminActor` for the grant, `UserRoleService.assertActorMayModifyUser` / `addRolesToUser` and `UserService` for the account): a delegated "Admin" with `EDIT_USER`, `DELETE_USER` or `RESET_USER_PASSWORD` can neither
  lock out, deactivate, delete, re-role nor assign the business administrator;
* **platform codes can be listed by no business policy**, business codes by no platform policy.

### The platform-only administrator's scope (`isSystemOnlyActor` in `common/security/actor.ts`)

A **signed-in** platform-only administrator (a SYSTEM_ADMIN or any other account holding a platform role that is **not** SUPER_ADMIN — computed live from its roles) administers **platform administrators, platform roles and
platform policies only**. The boot-time system (seed, setup provisioning) is not so scoped, and the **SUPER_ADMIN is not confined**: it is the cross-scope identity, so every rule in this table is the SYSTEM_ADMIN's;
for the SUPER_ADMIN a **list or create** works in the scope its request names (`?scope=system|business`, System when omitted — `workingScope`; `platform`, the old spelling, still means System) and a single entity is reachable in either scope. (Three tests, never mixed up:
`isSystemScopeActor` — "stands on the platform side", true for the SUPER_ADMIN too; `isSystemOnlyActor` — confined to the platform; `workingScope` — the scope a collection request works in.)

| Where | Rule for a signed-in platform-only administrator (SYSTEM_ADMIN, …) |
|---|---|
| `GET /users`, `/users/:id`, `/users/filters`, `/users/:id/permissions`, reporting-manager picker, the Users global search | only platform administrators (the list leaves every other account out; a read of any other is 404; the picker lists platform administrators; the search is off) |
| Create / edit / deactivate / delete / reset password / MFA reset / end sessions / invitation of an account | only a platform administrator's (`UserRoleService.assertActorMayModifyUser` → 403 `PLATFORM_ADMIN_SCOPE_MESSAGE`) |
| Grant a role (`UserService.assertMayGrant`, `UserRoleService.addRolesToUser`) | **platform roles only**, only onto a platform administrator or the account being created; **`SUPER_ADMIN` by a super administrator only**; never a business role; never a mix on one account |
| Role lists, pickers, filters, details (`RoleService`) | platform roles only; a business role is 404 |
| Roles / Policies endpoints (`@Permission(...)` lists the ONE common `*_ROLE` / `*_POLICY` code) | the same `*_ROLE` / `*_POLICY` codes — held through its system policy; the System roles and policies are all it reaches (the actor's scope) |
| Inline policies (`roles/:id/inline-policies`, `users/:id/inline-policies`) and the legacy permission-tree editor (`role-permissions/*`) | 403 — they are `@Roles(BUSINESS_ADMIN, SUPER_ADMIN)`; a platform role / account is not found through them by anyone |
| Invitations list (`GET /account-invitations`) | platform administrators' invitations (never the owner's own); the **super administrator**, in the platform scope, also the handover invitations of the business administrators it created (every status). Never the business's other staff or its customers — a platform-**only** administrator may read their **counts by status** (`GET /account-invitations/business-summary`), nothing that names anyone. The business sees the mirror image: its internal users' and customers', never a platform administrator's or a handover invitation. See PLATFORM_RBAC.md §13 |
| Platform dashboard (`GET /dashboard/platform`, `PLATFORM_OPERATIONS_VIEW`) | counts of platform administrators only; no role / policy / business figure |

## API access policy

How the guard chain decides — `Throttler → Jwt → CustomerAccess → PasswordChange → RolesGuard → PermissionGuard`:

* `RolesGuard` (`common/guards/roles.guard.ts`): a route with `@Roles(...)` is passed **only by a role that names it** (live role names, never a token claim). **There is no blanket bypass** — every `@Roles` route
  names SUPER_ADMIN (the setup routes) or BUSINESS_ADMIN **and SUPER_ADMIN** (inline policies, the legacy role-permission editor) explicitly. A route without `@Roles` is passed.
* `PermissionGuard`: **deny by default.** A staff request needs `@Permission` (any of the listed codes), `@StaffPermission`, `@Authenticated`, `@BusinessOnly` or a satisfied `@Roles`. **`@BusinessOnly()`** marks an
  `@Authenticated` route that returns business data (the business dashboard sections, the workflow inbox): a **platform-only** principal (SYSTEM_ADMIN, …) is refused it (403) although any other signed-in staff session — the
  SUPER_ADMIN included — is not.
* The platform routes are `@Permission(PLATFORM_*)`: audit, SMTP, branding, security policy, system settings, system health, background jobs, the module catalogue, the platform dashboard
  and the permission catalogue. The **integration sources** are split by field (no class-level rule): their connection is `@Permission(PLATFORM_INTEGRATION_MANAGE)`, their registration, mapping, schedule and sync
  runs `@Permission(INTEGRATION_SOURCE_*)` — [INTEGRATION_RESPONSIBILITIES.md](INTEGRATION_RESPONSIBILITIES.md).

**SYSTEM_ADMIN (or any other platform-only role)**

| | Allowed | Denied |
|---|---|---|
| **Platform** (`@Permission(PLATFORM_*)`) | what its platform permissions grant — SYSTEM_ADMIN all of them: SMTP, security policy, system settings, health, audit, module catalog, permission catalogue, e-mail branding and the system e-mail, reading-source and integration-source connections, platform administrators, roles and policies | what it does not hold; the first-launch **setup** (`@Roles(SUPER_ADMIN)`) |
| **Business routes** (`@Permission`, `@BusinessOnly`) | — | **all** (403): the resolver gives it no business code and the guards refuse the rest. **No break-glass.** The scheduler routes (`billing-cycles` / `tariffs` `run-scheduler`) are business permissions (`*_DEPRECATE`), not `@Roles` |
| **Business approvals** (the 9 restricted codes) | — | **always** (it cannot be a workflow approver either) |

**SUPER_ADMIN (the owner — cross-scope)**

| | Allowed | Denied |
|---|---|---|
| **System Administration** | everything above, plus the first-launch setup (`@Roles(SUPER_ADMIN)`) | — |
| **Business Administration** | every route guarded by a code in its system policy — all active catalogue codes except the business approvals — and the `@Roles(BUSINESS_ADMIN, SUPER_ADMIN)` routes (inline policies, the legacy role-permission editor); `@BusinessOnly` routes | **a BUSINESS_ADMIN's account after activation** (its roles, password, profile — the invitation stays its); **the 9 approval codes** (never held; it cannot be a workflow approver) |

**BUSINESS_ADMIN**

* **Allowed**: every route guarded by a code in its system policy — all non-platform active catalogue codes (business modules, approvals, Users / Roles / Policies within the bounds above, reading-source business
  side including the provider meter-master import, the integration sources' registration / mapping / schedule / sync runs, business e-mail, the Business Activity Audit) — and the `@Roles(BUSINESS_ADMIN)` routes (inline policies, the legacy role-permission editor).
* **Denied**: every `@Roles(SUPER_ADMIN)`-only route; every platform code (the resolver drops them for it even if some policy lists them); every System Administration page, entry and account (SYSTEM_ADMIN's, SUPER_ADMIN's); SMTP and its secrets; e-mail branding; platform e-mail templates and events
  (403); a reading source's or an integration source's connection values (never returned) and every change to them (403, naming the setting, never a value), and a sync run's technical error text; platform accounts, roles and policies; the platform audit trail; editing,
  renaming, deleting or detaching the policy of its own role.
* Authorization is read **live on every request** (never cached): a revoked role or policy stops counting on the next call; a user holding several roles gets the union.

## Frontend

One shell frame, one sidebar kit (`app/(protected)/layout.tsx`): `hooks/useAppExperience.ts` decides from `platformScope` and `businessScope` (`GET /auth/context`): a SYSTEM_ADMIN gets **System Administration** only, a
BUSINESS_ADMIN and every business user **Business Administration** only, the **SUPER_ADMIN exactly these two top-level parents, in both shells, in that order** — each an expandable parent module (`AdminParentGroup`), not a flat
list and not a page, holding the existing Parent → Child → Sub-child menu unchanged and drawn only while it holds at least one permitted entry; no entry twice — PLATFORM_RBAC.md §10. The experience switcher, its menu
and the "remembered experience" are gone; a business URL typed by a SYSTEM_ADMIN is sent to the platform dashboard (chrome only — the API answers 403 anyway), and the SUPER_ADMIN is not redirected. The System Administration menu
(`lib/navigation/admin-console-nav.ts`) lists **System administrators, System roles, System policies** (the Users / Roles / Policies pages, scoped by the API), Invitations, Security settings, **System audit logs**, **Connection settings**
(the integration sources' connections; group *Integration infrastructure*), the reading sources' **connections**, health, background jobs, module catalog, system settings, SMTP and the system e-mail — **each only for an account whose
permissions open it** (the sidebar asks the page's own route rule). The Business Administration menu (catalogue-driven) additionally lists **Invitations** and, for the SUPER_ADMIN, the business dashboard at `/business-dashboard` and
Internal users / Business roles / Business policies (`?scope=business`) — **System roles / System policies** and **Business roles / Business policies** are the same Roles / Policies pages in the two scopes, kept apart by the API. The external meter import is the business page `/system-admin/meter-master`. The **Create Role / Edit Role** pages are the business side's (the BUSINESS_ADMIN or
the SUPER_ADMIN — their `/role-permissions/*` calls) or a platform-scope session holding the same `CREATE_ROLE` / `EDIT_ROLE`; the inline-policy pages are `businessAdminOnly`. Pages hide what the server would refuse; the server decides.

## Database

The BUSINESS_ADMIN role, its policy and statements are rows created by the boot-time reconciliation; the setup marker is one seeded `attributes` row; the setup token is derived; e-mail and reading-source
ownership are derived from code. The new resources (`PLATFORM_ADMIN`, `PLATFORM_AUDIT`, `PLATFORM_CONFIG`, `PLATFORM_OPERATIONS`, `READING_SOURCE_CONNECTION`,
`EMAIL_TEMPLATE`, `EMAIL_PLATFORM`, `BUSINESS_AUDIT`), their actions, the platform sub-modules / screens and the SUPER_ADMIN / BUSINESS_ADMIN grants are written by the **existing boot-time seeding**
(`ensureResourceCatalog`, the `ensureCriticalDefaults` of actions / sub-modules / screens, the administrator-policy sync, the BUSINESS_ADMIN reconciliation) — on the next API start, never by a migration.

**Three migrations are STAGED in `src/migrations-pending/` and NOT applied** — nothing in the application requires any of them:
`1799100000000-AddEmailEventBindings.ts` (assigning templates to events — see [EMAIL_ARCHITECTURE.md](EMAIL_ARCHITECTURE.md)), `1799200000000-AddRbacScopes.ts` (the platform scope registry `rbac_scopes` —
see [PLATFORM_RBAC.md](PLATFORM_RBAC.md) §8: until it is promoted, SUPER_ADMIN is the only platform role and platform roles / policies cannot be created) and
`1799300000000-RetirePlatformRolePolicyPermissions.ts` (retires the platform twins of the Roles / Policies permissions — [PLATFORM_RBAC.md](PLATFORM_RBAC.md) §8.1: until it is promoted, a custom System policy that
lists a retired `PLATFORM_ROLE_*` / `PLATFORM_POLICY_*` code keeps an inert grant).

> **Upgrade notes.** (1) **On the next start two things are written, neither by a migration:** the **`SYSTEM_ADMIN` role and `SYSTEM_ADMIN Policy` are created** (`SystemAdminProvisioningService`; an existing *ordinary* role named exactly
> `SYSTEM_ADMIN` is left untouched and reported — rename it first), and the **SUPER_ADMIN system policy is widened to every code except the business approvals** (`syncAdministratorPolicy` adds the business codes and still strips an approval
> code on every boot) — that is what switches on its Business Administration. The `PLATFORM_*` codes it already held stay. Nothing else is rewritten; no business role, policy or assignment is touched.
> (2) An account that holds **both** a platform role and a business role loses its business access: the resolver treats any holder of a platform role as a platform principal — such an account must be split
> into a platform administrator and a business user. `scripts/maintenance/audit-iam-rbac.ts` (section 5) **identifies** them read-only and prints the remediation; nothing changes them for you (PLATFORM_RBAC.md §16). (3) Before deploying, review which roles list `*_USER`, `*_ROLE`, `*_POLICY` and `READING_SOURCE_*`: they are ordinary delegable **business** permissions.
> (4) Inline policies and the legacy role-permission editor moved from SUPER_ADMIN to BUSINESS_ADMIN. (5) `GET /audit-logs` is now `PLATFORM_AUDIT_VIEW` (it was `@Roles(SUPER_ADMIN)`) and no longer returns business rows.
> (6) **The Initial setup gained a required system administrator step (no migration, no data change).** An installation that completed the setup before it existed keeps its marker but **reads as incomplete** (the page, the
> overview's `completed`) **until a system administrator can sign in** — create the initial one on the Initial setup page; the setup then reads complete again with no second click. Nothing else depends on it: no route, sign-in or permission
> changes, and the business administrator's step is untouched. If an *ordinary* role named exactly `SYSTEM_ADMIN` exists, the step shows the role as blocked until it is renamed (item 1 above).

## Open items

* **Verification (2026-11-25):** the API and the web were type-checked, the API (4720 / 4723) and web (921 / 922) test suites run and the web built and driven in a browser with a fully stubbed API — the record, and what was NOT done
  (no real API / database / migration run), is in [PLATFORM_RBAC.md](PLATFORM_RBAC.md) §12. The spec list that follows is the HISTORICAL list from before that run; the IAM / user / role specs it names as stale were re-aligned and pass.
  Specs re-aligned earlier (not run at the time): `roles.guard`, `permission.guard`, `audit-log`, `audit-scope`, `administration-permissions`, `iam-controller-authorization`, `role-controller-permission`,
  `user-controller-permission`, the integration / sync / security-policy / app-branding / SMTP / system-health controller specs, `rbac-scope.service` (new) and the web route / navigation tests. **Still stale or
  missing** (not updated): the scope-aware behaviour of `RoleService`, `IamService`, `PolicyAccessService`, `UserService`, `UserRoleService` and `JwtStrategy` (`user.service.spec`, `user-role.service.spec`,
  `iam.service.spec`, `iam-business-approval.spec`), the specs of the settings / task-run-log / catalogue / dashboard controllers, `setup.service.spec`, `account-invitation.service.spec`, the inline-policy
  services, the billing-cycle / tariff scheduler routes and `email-events.spec`.
* **Integration sources were split by responsibility on 2026-11-25** ([INTEGRATION_RESPONSIBILITIES.md](INTEGRATION_RESPONSIBILITIES.md)): the integration / sync controller specs, `integration-source.service.spec`,
  `sync-query.service.spec`, `audit-scope.spec` and the web route / navigation specs were re-aligned to it — **none was run**. The next API start writes the `INTEGRATION_SOURCE` catalogue rows (no migration).
* **Platform roles and policies other than SUPER_ADMIN and SYSTEM_ADMIN cannot be created** until `1799200000000-AddRbacScopes` is promoted (503 naming it).
* **A custom System role granted Role / Policy management through the retired `PLATFORM_ROLE_*` / `PLATFORM_POLICY_*` twins cannot use those pages** until `1799300000000-RetirePlatformRolePolicyPermissions` is promoted (it carries the grant over to the shared codes) or the policy is re-edited; the predefined roles are not affected.
* The Initial setup routes reach **every** holder of `BUSINESS_ADMIN` (initial or added): all of them are invitation-only actions for the SUPER_ADMIN (PLATFORM_RBAC.md §13).
* **The three-level hierarchy was implemented after the previous review and is unrun.** Specs that pin the earlier two-level model are stale (`administrator-roles.spec` role set and predefined-name list, `administration-permissions.spec`
  imports of the removed `SUPER_ADMIN_PERMITTED_ACTION_CODES`, `rbac-scope.service.spec` find mocks, the iam / user / role / user-role / invitation specs that assert "a platform admin is refused business roles / the owner is platform-only").
* ~~A platform role holding `PLATFORM_CONFIG_VIEW` without `…_MANAGE` still sees enabled Save buttons~~ — fixed in the code (the settings forms, the mail-server test, the module catalogue, the Lookup Values pages; PLATFORM_RBAC.md §14); not rendered.
* **Business notification categories and recipients** — only the existing per-user Settings > Notifications and the system notification switch exist (`NotificationPolicyService`). No business-level recipient list is
  configurable; recipients are decided by the service that raises each event.
* Staff invitations (`STAFF_INVITED`, resend, expiry, activation) are **platform-owned** because one template serves every staff invitation — a decision this review kept (EMAIL_ARCHITECTURE.md, "Invitations — ownership
  and its one limit"): the three kinds (platform administrator, initial business administrator, internal user) cannot differ in wording, and the business administrator cannot reword the staff invitation. If either ever
  has to, that is a separate, deliberate change (a second staff invitation event with its own owner), not part of this work.
* The Arabic text of the setup page, of the new e-mail / reading-source labels and of the platform RBAC labels is not native-reviewed.
* Further known gaps are listed in [PLATFORM_RBAC.md](PLATFORM_RBAC.md) §12.
