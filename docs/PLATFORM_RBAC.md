# Platform RBAC and Business RBAC — one application, two isolated scopes, three administrator levels

> **Status (2026-11-25, final hierarchy).** Implemented in the API and the web app **in code and documentation only**. By instruction, nothing was compiled, linted, built, run, rendered or tested, **no migration was executed
> and no database was touched**; the staged migration `src/migrations-pending/1799200000000-AddRbacScopes.ts` is **not applied** (§8). Every statement below describes what the code says; none of it has been
> observed running. Companion documents: [ROLE_RESPONSIBILITIES.md](ROLE_RESPONSIBILITIES.md) (who owns what), [AUDIT_SEPARATION.md](AUDIT_SEPARATION.md), [BOOTSTRAP_AND_HANDOVER.md](BOOTSTRAP_AND_HANDOVER.md),
> [EMAIL_ARCHITECTURE.md](EMAIL_ARCHITECTURE.md), [READING_SOURCE_RESPONSIBILITIES.md](READING_SOURCE_RESPONSIBILITIES.md), [INTEGRATION_RESPONSIBILITIES.md](INTEGRATION_RESPONSIBILITIES.md).
>
> **This document describes the FINAL three-level hierarchy (§0).** It supersedes every earlier statement — in this file or in any earlier note — that SUPER_ADMIN is platform-only, has no business access, or that *all*
> platform principals are permanently denied the business. What remains true is that a **SYSTEM_ADMIN** (and any other platform-only role) has no business access.

## 0. The three administrator levels (final)

| Role | Area | What it is |
|---|---|---|
| **`SUPER_ADMIN`** | **System Administration + Business Administration** | The **owner** of the installation and the **one cross-scope identity**. Its cross-scope reach is explicit: it is granted by the protected, exact role name — never because "platform roles may reach the business". Primarily an owner / master account, but fully functional: it holds every action code **except the 9 business-approval codes** (it never approves, §7), administers the platform and the business, and works in one scope per request (`?scope=platform|business`, platform when omitted) |
| **`SYSTEM_ADMIN`** | **System Administration only** | The platform's own administrator. A **predefined, system-managed PLATFORM role**: platform ∪ common permissions through its provisioned system policy, **no business permission, no business data, no business navigation**. Created by the super administrator (or by another SYSTEM_ADMIN that holds the platform user-management permissions) |
| **`BUSINESS_ADMIN`** | **Business Administration only** | The business's own administrator. A predefined, system-managed **BUSINESS** role: business ∪ common permissions. **Never** System Administration: no platform navigation, accounts, roles, policies, global security, SMTP credentials, global integration credentials, platform audit, system health, SUPER_ADMIN / SYSTEM_ADMIN privileges |

One application, one login, one shared layout, one sidebar kit, **one RBAC engine** (`users → user_roles → roles → role_policies → policies → policy_statements`, the existing resolver and guards), **no switcher**, no
multi-tenancy. The sidebar has **two possible top-level expandable parent modules**, *System Administration* and *Business Administration*, and shows the ones the session has: SYSTEM_ADMIN **System Administration**
only, BUSINESS_ADMIN **Business Administration** only, SUPER_ADMIN **both** — exactly two top-level parents (§10). The existing Parent → Child → Sub-child model is drawn unchanged inside each.

**What changed from the earlier two-level model** (platform = SUPER_ADMIN + platform roles, business = BUSINESS_ADMIN):

* `SYSTEM_ADMIN` is new: a predefined platform role provisioned on every start (`SystemAdminProvisioningService`, the mirror of `BusinessAdminProvisioningService`) with a system policy `SYSTEM_ADMIN Policy`.
* `SUPER_ADMIN` is no longer platform-only: it keeps its platform ∪ common grants **and gains the business codes** (all but the approvals). Its policy is re-synced to that on the next API start (§8 — a documented effect).
* Resolver, scope checks, lists, invitations and the sidebar distinguish three things that used to be one — "stands on the platform side" (`isSystemScopeActor`, true for SUPER_ADMIN too), "is confined to the platform"
  (`isSystemOnlyActor`: a platform role that is not SUPER_ADMIN) and "the scope this request works in" (`workingScope`).

## 0.1 The SUPER_ADMIN is a fixed identity — and the vocabulary (clarified 2026-11-25)

CCB has **one fixed top-level administrator, the SUPER_ADMIN**, and two administration areas: **System Administration** and **Business Administration**. Each area keeps its own roles, policies, permissions, navigation
and workflows (System Admin management, *System roles*, *System policies* | Business Admin management, *Business roles*, *Business policies*); they are never merged into one IAM area.

* **Not a manageable role or policy.** The SUPER_ADMIN's permissions are predefined and enforced by the application — the resolver's exact-name rule (§1) plus its system policy, re-synced from the catalogue on every start —
  not configured through IAM. So the SUPER_ADMIN role and its system policy (`SUPER_ADMIN Policy`) are **not listed, opened, attached to, detached from or assigned** by role / policy management **for any signed-in
  user, a super administrator included**: they are absent from the Roles and Policies lists, pickers and counts of both scopes, a by-id read is a 404, and `UserRoleService` refuses to hand the role out (403,
  `SUPER_ADMIN_FIXED_MESSAGE`). Only the system (first-launch seeding, the maintenance tool) creates it. It stays protected from deletion, renaming and permission reduction (the system policy is immutable), and
  neither SYSTEM_ADMIN nor BUSINESS_ADMIN can modify it (`PolicyAccessService`, `RoleService`, `UserRoleService`). Global Search follows the same rule (the SUPER_ADMIN role, policy and account are found by nobody).
* **Two scopes, one ownership attribute.** The two *scopes* are **SYSTEM** (System Administration) and **BUSINESS** (Business Administration). *System-managed* (`policies.is_system`, shown as the policy / role badge
  **System-managed**) is only an **ownership / protection attribute** of a predefined role or policy (provisioned and kept in sync by the application; nobody edits, deletes or detaches it) — it is **not** a scope, and a
  system-managed policy exists in either scope. The SUPER_ADMIN is **not a third scope**: it is the identity that reaches both.
* **The scope is named SYSTEM in the code too (2026-11-25).** The RBAC scope of System Administration is `RBAC_SCOPE.SYSTEM` — stored value `SYSTEM`, request parameter `?scope=system|business` — it was `PLATFORM` until
  then. There are exactly **two** scopes; there is no third `PLATFORM` scope. The old spelling survives only as a **read alias that means SYSTEM** (`LEGACY_SYSTEM_SCOPE_VALUE`): it is accepted in `?scope=` and in a stored
  `rbac_scopes` row, so a cached client or a database that already holds legacy rows keeps behaving exactly as before until the staged migration rewrites them (§8.2); nothing ever writes it. The other `platform` names are
  **not the scope** — the `PLATFORM_*` permission codes (stored in policies), the `/platform/*` routes, the `platformScope` flag of `GET /auth/context`, helper names such as `isSystemOnlyActor` — and are inventoried in §8.2.
  User-facing text says **System** (System administrators, System roles, System policies, System audit logs). There is **no separate "Platform IAM" management area** besides it: the System roles /
  System policies / System administrators screens ARE the System scope's management of its own users, roles, policies and permissions — the same shared Roles / Policies / Users pages and APIs, filtered by scope.
  The `PLATFORM_*` codes of the System scope's own administrator accounts, audit, configuration and operations were **kept** (renaming them would need a data migration). **Roles and Policies have no platform twin
  any more (2026-11-25)**: the former `PLATFORM_ROLE_*` / `PLATFORM_POLICY_*` codes are **retired** (§8.1) — ONE set of `VIEW/CREATE/EDIT/DELETE_ROLE` and `…_POLICY` codes (the COMMON resources `ROLE` and `POLICY`, §2)
  gates the Roles and Policies routes of both areas, and the **actor's scope** — never the code — decides which roles and policies a request reaches (SYSTEM_ADMIN: System, BUSINESS_ADMIN: Business, SUPER_ADMIN: either,
  through its fixed role). Nothing is deleted from the database.

## 1. The model

CCB is **ONE application, ONE login flow, ONE shared shell** (sidebar / header kit). There is no second app, no console switch and **no multi-tenancy** (`tenant_id` does not exist anywhere). What exists is
**two strictly isolated RBAC scopes on the one installation**, and the one identity authorised for both:

| | PLATFORM scope | BUSINESS scope |
|---|---|---|
| Administered by | `SYSTEM_ADMIN`, the other **platform roles** a platform administrator creates (Platform Configuration Admin, Infrastructure Admin, Platform Auditor, … — §9) — and `SUPER_ADMIN` (cross-scope, §0) | `BUSINESS_ADMIN` and the **business roles** it creates (Billing Manager, Finance Officer, …) — and `SUPER_ADMIN` (cross-scope, §0) |
| Administers | platform administrators, platform roles, platform policies, the permission catalogue, global security and configuration, SMTP / system e-mail, infrastructure, the **connection** of the meter reading sources and of the integration sources (EPMS / PMS / ERP / CRM), the platform audit trail | internal users, business roles and policies, customers, meters, readings, tariffs, billing, approvals, business e-mail, reading-source and **integration** registration, mapping, schedule and sync runs, the Business Activity Audit |
| Accounts | **platform administrators** (hold platform roles) | **internal users** (hold business roles) |
| Navigation | the platform navigation (the administration console's pages), narrowed to the pages the account's platform permissions open | the business navigation, narrowed to the modules and actions the account holds |

**Isolation rules** — each enforced on the server, not only in the UI (§4):

1. a platform role / policy lists **platform (and common) permission codes only**; a business role / policy lists **business (and common) codes only** — never both;
2. a platform role (SYSTEM_ADMIN, a Platform Auditor, …) grants **no access to any business API or data**, and a business role **none to any platform API or configuration** — **the one exception is `SUPER_ADMIN`**, whose
   cross-scope reach is granted by its protected, exact role name (§0, §4) and by nothing else;
3. one **ordinary** account holds the roles of **one scope only** (a platform administrator holds platform roles, an internal user business roles). The SUPER_ADMIN's cross-scope is not a "mixed" account (§16);
4. a **platform-only** administrator sees, creates, edits and deletes platform accounts / roles / policies **only**; a business administrator the business's **only** — what belongs to the other scope is not in a list, is a 404 on a
   read and a 403 on a write. The SUPER_ADMIN reaches either: a list or a create works in the scope the request names (`?scope=`), one entity is simply the one it is;
5. **there is no blanket bypass** for any role name (SUPER_ADMIN included): every route names the permission or the role it needs — a route that names only another role is closed to the SUPER_ADMIN unless its permission set holds the code.

## 2. The permission partition

Every action code belongs to exactly one bucket, **derived from the resource catalogue** (`modules/iam/resource-catalog.ts`; helpers in `modules/iam/administration-permissions.ts`) — never kept in a second list:

| Bucket | Codes | May be listed by |
|---|---|---|
| **PLATFORM** | the resources in `ADMINISTRATION_RESOURCE_CODES`: `PLATFORM_ADMIN` (`PLATFORM_ADMIN_VIEW/CREATE/EDIT/DELETE/RESET_PASSWORD`), `PLATFORM_AUDIT` (`…_VIEW`, `…_EXPORT`), `PLATFORM_CONFIG` (`…_VIEW`, `…_MANAGE`), `PLATFORM_OPERATIONS` (`PLATFORM_OPERATIONS_VIEW`, `PLATFORM_INTEGRATION_MANAGE` — the **connection** of the integration sources), `READING_SOURCE_CONNECTION` (`READING_SOURCE_CONNECTION_MANAGE`, `READING_SOURCE_TEST`), `EMAIL_PLATFORM` (`EMAIL_PLATFORM_MANAGE`) — plus the nav-only `VIEW_RESOURCE` | platform roles / policies only |
| **COMMON** | `ACCOUNT` (the signed-in person's own settings), `ATTRIBUTE` and `LOV` (system configuration data), and **`ROLE` and `POLICY`** (`VIEW/CREATE/EDIT/DELETE_ROLE` and `…_POLICY` — one set for the Roles and Policies of both areas) | roles / policies of either scope |
| **BUSINESS** | every other code (customers, meters, billing, the business `USER` resource, `READING_SOURCE`, `INTEGRATION_SOURCE` (`_VIEW` / `_MANAGE` / `_SYNC`), `EMAIL_TEMPLATE` / `EMAIL_EVENT`, `BUSINESS_AUDIT`, approvals, …) | business roles / policies only |

Three predicates, all in `modules/iam/administration-permissions.ts`:

| Predicate | Holds for | Meaning |
|---|---|---|
| `isSystemScopeRolePermittedActionCode` (`SYSTEM_SCOPE_PERMITTED_ACTION_CODES`) | SYSTEM_ADMIN and every other platform role | **platform ∪ common** — an **allow-list**: a code added later to any other resource is the business's, and no platform-only role ever receives it |
| `isSuperAdminPermittedActionCode` | SUPER_ADMIN | **every code except the business-approval codes** (`BUSINESS_APPROVAL_ACTION_CODES`, 9 codes) — platform ∪ common ∪ business |
| business | BUSINESS_ADMIN and business roles | the rest (business ∪ common); the platform codes are dropped by the resolver |

The business `USER` resource is **not** platform: a platform administrator's accounts are administered with `PLATFORM_ADMIN_*`, the business's users with `VIEW/CREATE/EDIT/DELETE_USER`. The `BUSINESS_ADMIN Policy`
is derived the other way round (every active code that is not a platform code), so no platform permission can reach it; the `SYSTEM_ADMIN Policy` is derived as platform ∪ common; the `SUPER_ADMIN Policy` as
"everything but the approvals" (the sync **strips** an approval code on every start).

**Roles and Policies are COMMON — and why that is safe (2026-11-25).** The eight `VIEW/CREATE/EDIT/DELETE_ROLE` / `…_POLICY` codes gate only the Role, Policy, Role-Policy and policy-editor routes
(`RoleController`, `PolicyController`, `RolePolicyController`, `ResourceController`) and the two Global Search providers — nothing else in the API reads them — and every one of those routes is confined to the **actor's
scope** in the service layer, so a code never widens anybody's reach: a System role holding `VIEW_ROLE` lists System roles only, a Business role holding it Business roles only (`RoleService`, `PolicyAccessService`,
`PolicyQueryService`, `IamService.findAllPolicies`; the other scope's entity is a 404 on a read and a 403 on a write), and the SUPER_ADMIN — authorised by its fixed, protected role, never by a managed policy — names the
scope with `?scope=`. What a role or policy may **hold** is still confined to its own scope (`validateStatements`, `attachPolicyToRole`: a System policy lists platform ∪ common codes, a Business policy business ∪
common), what an author may grant is still bounded by what it holds itself (`PolicyAccessService`, `AssignmentBoundaryService`), and the predefined roles and their system-managed policies stay protected. The one read that
was platform-only by its **code** — the system permission catalogue, `GET iam/resources` — is now platform-only by its **scope**: `IamService.findAllResources` refuses a Business administrator (403) whatever it holds,
because swapping `PLATFORM_POLICY_VIEW` for the shared `VIEW_POLICY` alone would have opened the catalogue to the whole business.

## 3. Where the scope is stored

* A **side table `rbac_scopes`** (`entity_kind` `ROLE` | `POLICY`, `entity_id`, `scope` `SYSTEM` — a legacy row may still read `PLATFORM`, which is read as SYSTEM, §8.2 —, `created_at`; primary key `(entity_kind, entity_id)`; entity `modules/iam/entities/rbac-scope-entry.entity.ts`).
  **Only SYSTEM entities have a row; a role or policy without one is BUSINESS** — which is what every role and policy that exists today is. No column is added to `roles`, `policies`, `user_roles` or any
  other table; no row of them is rewritten; no `tenant_id`.
* `SUPER_ADMIN` and `SYSTEM_ADMIN` are platform **by their exact names** (the database compares names case-insensitively; the service only the exact reserved names), and so are their system-managed
  `SUPER_ADMIN Policy` / `SYSTEM_ADMIN Policy` — even before any row exists. The API re-asserts exactly those rows on every start (`RbacScopeService.ensureProtectedScopes`, idempotent, never throws).
  `BUSINESS_ADMIN` is **not** in the table: a role without a row is a business role, which is what it is.
* **`RbacScopeService`** (`modules/iam/rbac-scope.service.ts`, global module `RbacScopeModule`) is the one place that answers "is this role / policy platform?", with a 15-second cache that every write invalidates.
  A deleted platform role / policy **keeps** its row (it is soft-deleted and its id is never reused; the audit split needs it).
* **Tolerant by design**: while the table does not exist (the migration is staged) the service treats SUPER_ADMIN, SYSTEM_ADMIN and their system policies as the only platform entities — which is the whole
  three-level hierarchy; only platform roles an administrator **creates** need the table — and refuses only the **creation** of a platform role / policy with a **503 naming the migration**. Nothing else depends on the table.

## 4. How the isolation is enforced (server)

| Where | Rule |
|---|---|
| `IamService.validateStatements(statements, scope)` | a managed, role-inline or user-inline policy lists the codes of **its own scope** only (400: `administrationGrantMessage` / `businessGrantMessage`) |
| `IamService.attachPolicyToRole`, the legacy role-permission tree | a policy attaches only to a role of **the same scope**; its codes must fit the role's scope (400) |
| `IamService.getActionCodesGrantedByPoliciesForRoles` — the one resolver every authorization read goes through | three branches, decided from the **stored role rows by exact name** (never a token claim): a principal holding the **exact `SUPER_ADMIN`** role keeps every code but the 9 approvals; a principal holding **any other platform role** (SYSTEM_ADMIN, …) keeps only platform ∪ common; every other principal loses every platform code — whichever policy, inline policy or role lists them. The SUPER_ADMIN exception is granted to that **identity** — it is never "a platform role may reach the business" |
| `JwtStrategy` | computes `platformScope` **live on every request** from the user's current roles (never a token claim); `Actor.platform` / `isSystemScopeActor` follow it (true for SUPER_ADMIN too: it stands on the platform side) |
| `PermissionGuard` | `@BusinessOnly()` routes (business dashboard sections, the workflow inbox) refuse a **platform-only** principal (403) — the SUPER_ADMIN is admitted. It also records the request's `?scope=` (`parseRequestedScope`) on the principal, which `actorFrom` carries **for the SUPER_ADMIN alone** |
| `UserRoleService.addRolesToUser`, `UserService.assertMayGrant` | **one account, one scope**: mixing platform and business roles is refused (403); a platform-**only** actor hands out platform roles only and only onto platform accounts; a business actor can never hand out a platform role; `SUPER_ADMIN` only by a super administrator; `BUSINESS_ADMIN` only by a super administrator or a business administrator. The SUPER_ADMIN hands out either scope's roles (never mixed) |
| `UserRoleService.assertActorMayModifyUser` | SUPER_ADMIN accounts only by a super administrator; a platform-only actor modifies platform accounts only; a business actor business accounts only; **a BUSINESS_ADMIN's account belongs to the business once it exists** — the SUPER_ADMIN creates it and handles its **invitation** (resend / cancel / reissue) and is refused any other write on it (`BUSINESS_ADMIN_ACCOUNT_OWNED_BY_BUSINESS`) |
| `RoleService`, `PolicyAccessService`, `PolicyQueryService`, `UserService`, `UserPermissionsService`, `AccountInvitationService` | collections (lists, pickers, creates) work in the caller's **working scope** (`workingScope`: platform-only → platform, business → business, SUPER_ADMIN → the scope its request names); one entity (an account, a role, a policy by id) is 404 / 403 for the other scope **unless the caller is the SUPER_ADMIN** (`isSystemOnlyActor` is the test); a role is created in the working scope — no request **body** field chooses it. The SUPER_ADMIN account and the SUPER_ADMIN role exist for nobody else (404) |
| `RoleController`, `PolicyController`, `RolePolicyController`, `ResourceController` | `@Permission(…)` lists **one** set of codes (`VIEW/CREATE/EDIT/DELETE_ROLE`, `…_POLICY`) — no platform twin; the scope is the actor's (rows above). `GET iam/resources` (the system permission catalogue) additionally needs a **System-scope** caller (`IamService.findAllResources`: SYSTEM_ADMIN, another platform role or SUPER_ADMIN; a Business administrator gets 403). Global Search's Roles / Policies providers are enabled by the same single code |
| inline policies, `role-permissions/*` | `@Roles(BUSINESS_ADMIN, SUPER_ADMIN)` — the business side's; a platform role or platform account is not found through them by anyone; a SYSTEM_ADMIN is refused (403) |
| Platform routes (audit, SMTP, branding, security policy, system settings, system health, background jobs, module catalogue, platform dashboard, permission catalogue) | `@Permission(PLATFORM_*)` — held only by platform roles. The first-launch **setup** routes stay `@Roles(SUPER_ADMIN)` |
| Integration sources (`integration-sources/*`) — split by field, see [INTEGRATION_RESPONSIBILITIES.md](INTEGRATION_RESPONSIBILITIES.md) | **the connection** (base URL, credentials, webhook secret, connection test, health): `@Permission(PLATFORM_INTEGRATION_MANAGE)`; **registration, mapping, schedule, enabling, sync runs, history, conflicts**: `@Permission(INTEGRATION_SOURCE_*)`. No class-level rule; the service enforces the field line from the caller's live access |

**Privilege escalation is closed at every door**: role creation / editing, policy authoring and attachment (`PolicyAccessService`: only within the permissions the caller holds itself; never on a protected role),
user-role assignment (`AssignmentBoundaryService`: a role can be handed out only by someone who holds every permission it grants) and user creation (the same boundary). A **SYSTEM_ADMIN** (or any platform
administrator that is **not** SUPER_ADMIN) therefore cannot mint a role stronger than itself, cannot assign `SUPER_ADMIN`, cannot assign a business role, cannot grant itself anything (`CANNOT_CHANGE_OWN_ROLES`), and
may create / manage other SYSTEM_ADMIN accounts **only** because its own platform user-management permissions (`PLATFORM_ADMIN_*`) allow it.

**The `?scope=` request parameter** (`common/dto/requested-scope.decorator.ts`, declared on the list / picker query DTOs because the global validation pipe refuses unknown query parameters) is honoured for the
SUPER_ADMIN **only**; everybody else works in their own scope and a `scope` in the URL means nothing — it can never widen anybody's reach.

**Predefined roles are system-managed.** SUPER_ADMIN, SYSTEM_ADMIN and BUSINESS_ADMIN cannot be created, renamed or deleted; no other policy can be attached to or detached from SYSTEM_ADMIN / BUSINESS_ADMIN; their
system policy cannot be edited or deleted; their scope cannot be changed (`IamService.attachPolicyToRole` / `detachPolicyFromRole`, `PolicyAccessService.isProtectedRole`, `RoleService.update` / `remove`,
`isReservedRoleName` — §15).

### 4.1 Route-level scope guard (Phase 1, 2026-11-26)

Every staff route declares its administration area with `@RouteScope(...)` (`common/decorators/route-scope.decorator.ts`; class level, a handler's declaration wins). `RouteScopeGuard` is the **last** global guard
(`auth.module.ts`: Throttler → JwtAuth → CustomerAccess → PasswordChange → MfaEnforcement → Roles → Permission → **RouteScope**), so it only ever **adds** a refusal: `@Permission` / `@Roles` stay mandatory.

| Declaration | Meaning | Non-SUPER_ADMIN | SUPER_ADMIN |
|---|---|---|---|
| `SYSTEM` | System Administration only | System-scope callers only | only in the **System** active context |
| `BUSINESS` | Business Administration only | business callers only | only in the **Business** active context |
| `SHARED` | one route for both areas; the service decides per caller / per record | everyone | any context, **but one must be named** |
| `SELF` | the caller's own session / account / preferences / navigation, the customer portal | everyone | no context needed |

* **Active context** — what a SUPER_ADMIN's request says it is working in: header `X-CCB-Scope: system|business` (any route; CORS-allowed) or `?scope=` (routes whose DTO declares it); if both are sent they must agree.
  **Missing or invalid context → 403** (`ROUTE_SCOPE_CONTEXT_REQUIRED` / `ROUTE_SCOPE_CONTEXT_INVALID`); wrong area → 403 `ROUTE_SCOPE_MISMATCH`. Every other caller works in its own scope and the value is ignored.
* A staff route with **no** declaration is closed (`ROUTE_SCOPE_UNCLASSIFIED`); `@Public` routes and customer-portal sessions are not touched.
* `route-scope.classification.spec.ts` fails for an undeclared route, or for a `@Permission` route whose declaration contradicts its codes (all System codes → SYSTEM, all business codes → BUSINESS, otherwise SHARED/SELF).
* **Web client:** `api/axios.tsx` (`applyActiveContextHeader`) stamps `X-CCB-Scope` centrally on every authenticated call of a SUPER_ADMIN session, from the area the page works in (the URL), at send time; other sessions send nothing. The query cache is keyed per scope.
* **Service level (SUPER_ADMIN = its active context):** `withinActiveContext` (`common/security/actor.ts`) is applied to accounts (`UserService.findOne`, `UserRoleService` writes and role grants, `UserPermissionsService`), roles (`RoleService.assertVisibleTo`, `PolicyAccessService.loadRoleFor`) and policies (`assertPolicyVisibleTo`): a record of the other area is a 404 (403 for a write). Global Search narrows the SUPER_ADMIN to the active context (grants filtered to that area, IAM scope = the context; no context = no results).
* Role / user inline policies and the legacy role-permission tree are classified BUSINESS (their services never serve a System role or account). Business tables have no scope column (none is planned). E-mail ownership keeps its own area mask.

## 5. What each administrator sees

| | SYSTEM_ADMIN / another platform role (platform-only) | BUSINESS_ADMIN / business role | SUPER_ADMIN (cross-scope) |
|---|---|---|---|
| `GET /users`, `/users/:id`, user permissions, invitations | platform administrators only (never the SUPER_ADMIN's own account) | business users only | **platform scope** (default): platform administrators, the owner's account included; **`?scope=business`**: business users (list); one account by id, either scope |
| `GET /roles`, pickers, `/roles/:id` | platform roles only (never `SUPER_ADMIN`) | business roles only | the scope it names; the owner role is never offered in a **picker** (it is not handed out through the UI) |
| `GET /iam/policies…`, `iam/resources/with-actions` | platform policies; the platform ∪ common resources | business policies; the business ∪ common resources | the scope it names |
| `GET /iam/resources` (the system permission catalogue) | yes — `VIEW_POLICY` **and** the System scope | never (403, whatever it holds) | yes |
| Audit | `GET /audit-logs` (`PLATFORM_AUDIT_VIEW`) — the platform trail | `GET /business-audit-logs` (`BUSINESS_AUDIT_VIEW`) — the business trail; [AUDIT_SEPARATION.md](AUDIT_SEPARATION.md) | **both** trails (it holds both permissions) |
| Business data and operations | **none** (403 on every business route) | all that its permissions grant | all that its permissions grant — **except the 9 business-approval actions**, which it never holds (§7) |
| Platform configuration, SMTP, health, integrations | what its `PLATFORM_*` permissions grant (SYSTEM_ADMIN: all of them) | **none** | all of it |
| Invitations list | the platform administrators' | the business's (internal users', customers') | platform scope: the platform administrators' **and** the handover invitations of the business administrators it created; `?scope=business`: the business's |

## 6. Creating administrators and giving them roles

### 6.1 System administrators (platform accounts) — *System Administration → System administrators → Create system administrator*

* **Who**: the SUPER_ADMIN, or a platform administrator holding `PLATFORM_ADMIN_CREATE` (a SYSTEM_ADMIN does — it may create other SYSTEM_ADMINs, within the permissions it holds itself). A business administrator can neither
  reach nor use it.
* **How**: `POST /account-invitations/system-administrators` (`@Permission(PLATFORM_ADMIN_CREATE)`) — the **same invitation infrastructure** as every staff invitation (`AccountInvitationService.inviteStaff`: the same
  checks, single-use token whose hash is stored, e-mail event, audit). The page is the Users page in the platform scope (`/system-admin/users/create`); the wizard steps are **1 details → 2 additional platform roles →
  3 review → 4 send invitation** (or, for an installation with no e-mail, the temporary-password path).
* **The role is the API's choice**: the account **always** gets the protected `SYSTEM_ADMIN` role (`SystemAdminProvisioningService.ensureSystemAdminRole`, idempotent; a pre-existing ordinary role of that exact name is
  *not* adopted — the request is refused with a clear 409 until it is renamed, §15). The body may add `additionalRoleIds` — **platform roles only**; `SUPER_ADMIN`, a business role and an unknown id are refused, so no payload
  can mint a super administrator or give a platform account business access. The assignment boundary still holds the caller to roles whose permissions it holds itself. **No SUPER_ADMIN appears in a role dropdown**
  (the pickers never offer it).
* **The initial one — created in the Initial setup** (*System Administration → Initial setup*, section *Initial System Administrator*, before the business administrator's): `POST /setup/system-admin` (`@Roles(SUPER_ADMIN)` — a
  business administrator, a SYSTEM_ADMIN and a delegated role holding every Users permission are refused by the role guard before the handler runs). **No role dropdown and no policy dropdown**: the DTO has no `roleIds`, no policy
  field and no adoption flag, and a request carrying one is a 400 (`forbidNonWhitelisted`); the person's details are picked field by field, so nothing else of a request reaches the account. **Before any account exists the setup
  verifies the whole protected chain** through `SystemAdminProvisioningService` — the `SYSTEM_ADMIN` role found or created (never duplicated), its one system-managed `SYSTEM_ADMIN Policy` attached, and that policy really granting
  permissions (`grantedCodeCount > 0`; `status().permissionCount` for the read-only overview) — and only then creates the account (by the system on the super administrator's behalf, `SYSTEM_ACTOR`; the super administrator is
  named on the `SYSTEM_ADMIN_CREATED` audit row) holding that **one** role: SYSTEM_ADMIN → `SYSTEM_ADMIN Policy` → platform ∪ common permissions. A role that already carries the exact name without being system-managed is refused
  (409 `SYSTEM_ADMIN_ROLE_UNAVAILABLE`), never adopted; an empty system policy is a 409 `SYSTEM_ADMIN_POLICY_INCOMPLETE` (restart the API so the catalogue is synchronised). Delivery, retry and uniqueness are the business
  administrator's: invited by e-mail or with a temporary password that must be replaced at first sign-in; the same address again returns the account (nothing created twice); a different address is refused (**further** system
  administrators are created as above, under *System users*); a taken e-mail / mobile / employee code is `UserService.create`'s own 409. There is **no username** — CCB signs in by e-mail. The account's invitation is the super
  administrator's to resend, cancel, re-issue and re-address from the same page (`POST /setup/system-admin/:id/invitation/{resend,cancel,reissue}`, `PATCH /setup/system-admin/:id/email`, each checked to be an account that holds
  `SYSTEM_ADMIN`). The setup counts this step done only when a system administrator can **sign in** (ACTIVE) and the role check is ok, so the setup reads complete only when **both** administrators are active.
* **Copy from an existing platform administrator** reuses their platform **roles only** — never their password, e-mail or any personal detail — and lists platform administrators only; a role the caller may not hand out
  is left out and said so.
* **Sign-in**: by e-mail invitation (when SMTP is configured) or a temporary password that must be replaced at first sign-in — as for any account; no password is ever stored in plain text, logged or returned.

### 6.2 Business administrators — *created by the super administrator*

* **The initial one**: *System Administration → Initial setup* (sections *Platform configuration / E-mail configuration / Initial system administrator / Initial business administrator*): `POST /setup/business-admin` — **no role dropdown**; the API
  finds or creates the protected `BUSINESS_ADMIN` role and its system policy and assigns it (`BusinessAdminProvisioningService`, idempotent). Unchanged.
* **More**: `POST /setup/business-admins` (`@Roles(SUPER_ADMIN)`) — the same flow without the "one only" limit, the same automatic role. Its invitation is issued by the super administrator, which is what makes it a
  **handover invitation** (§13) — managed by the super administrator, not shown to the business.
* **After activation the account is the business's own.** The super administrator keeps the *invitation* (resend, cancel, send again — only while the account has not accepted) and may correct the address of a
  cancelled, not-yet-activated one; it can **not** edit the account's ordinary data, reset its password, change its roles or manage it as an internal user (`BUSINESS_ADMIN_ACCOUNT_OWNED_BY_BUSINESS`). A business
  administrator administers it from then on. (Recovery of a locked-out business administrator: add another one, or the maintenance tool — ON_PREMISE_SUPER_ADMIN.md.)
* **Internal users** are created by the BUSINESS_ADMIN (details → business roles → review → invitation), unchanged; the SUPER_ADMIN may also create them in its Business scope.

### 6.3 Rules for every account

* **`SUPER_ADMIN` is assigned in a controlled way**: only by a super administrator (or the system at boot / setup), never through `PLATFORM_ADMIN_EDIT` or any other permission; no picker offers it.
* **One account, one scope**: an account with a platform role cannot also receive a business role and the reverse (403 `MIXED_SCOPES`). An account that held both before this model is **identified by the read-only
  audit** and sorted out by an administrator by hand — nothing splits or changes it automatically (§16). A SUPER_ADMIN is cross-scope by design and is **not** such an account.
* **Edits and deletion**: a platform-only administrator reaches platform accounts only (403 for a business account, and the SUPER_ADMIN's own account is not found); a business administrator business accounts only; the
  initial SUPER_ADMIN can never be deleted, deactivated or locked out through the application; nobody changes their own roles.

## 7. Protection of SUPER_ADMIN and the limits of the business administrator

* **SUPER_ADMIN (role)**: a reserved name (look-alikes too — one mechanism for all of it, §15); cannot be created, renamed or deleted; only a super administrator may edit its record; nothing can be attached to it or detached; its system policy
  cannot be edited or deleted and is synced to **every active code except the business approvals** on every start (a code outside that set is stripped). **SUPER_ADMIN accounts** are invisible to, and untouchable by, anybody who is not a super administrator.
* **SYSTEM_ADMIN (role)**: reserved, predefined, platform by exact name; cannot be created, renamed, deleted or re-scoped; **its permissions are exactly its system policy** (platform ∪ common — nothing else can be attached or detached);
  holds **no business permission**, sees no business data, reaches no business route; cannot create or assign `SUPER_ADMIN`, cannot assign a business role, cannot grant itself anything.
* **BUSINESS_ADMIN** may not: hold a platform permission (the resolver drops them even if a policy lists one), see or touch platform accounts / roles / policies, read the platform audit trail, SMTP or its
  secrets, a reading source's or an integration source's connection values, a sync run's technical error text, the permission catalogue; grant beyond what it holds; rename / delete itself or lose its system policy. Its role and accounts are modified only by a business administrator
  (and, for the super administrator, only the creation and the invitation — §6.2).
* **SUPER_ADMIN's one retained limit — it never approves.** The cross-scope reach does **not** include the 9 business-approval actions (`BUSINESS_APPROVAL_ACTION_CODES`: tariff, billing-cycle, bill-run, registration, … approve / reject): the
  resolver drops them for the SUPER_ADMIN, the policy sync strips them, a workflow level cannot name it as an approver, and `assertNoBusinessApprovalForSuperAdmin` refuses them in any policy attached to it. This is the segregation-of-duties control
  that was already in place; it is **kept** — the three-level hierarchy widens what the owner can *administer*, not what it can *decide*. No break-glass, no `@Roles` bypass.

## 8. Database and the staged migration

* **Reused as they are**: `users`, `roles`, `user_roles`, `policies`, `policy_statements`, `role_policies`, `actions` / `screens` / `sub_modules` (seeded rows for the new codes), `audit_logs`. User-role assignments,
  business permissions, roles and policies are **neither deleted nor rewritten**.
* **New**: only `rbac_scopes` (§3). The new resources, actions, sub-modules and screens (`PLATFORM_ADMINISTRATORS`, `PLATFORM_AUDIT`, `PLATFORM_CONFIGURATION`,
  `PLATFORM_OPERATIONS`) and SUPER_ADMIN's grants of them are written by the **existing boot-time seeding** (`ensureResourceCatalog`, `ensureCriticalDefaults`, `syncAdministratorPolicy`) — idempotently, on the next
  API start, never by a migration. The BUSINESS_ADMIN policy does not change (the new codes are platform codes).
* **What the NEXT API START does** (boot-time seeding only — nothing in this work started the API, so none of it has happened yet; they are the documented effects of deploying this code):
  1. `SystemAdminProvisioningService` **creates the `SYSTEM_ADMIN` role and `SYSTEM_ADMIN Policy`** (platform ∪ common) if absent — find-or-create on the exact names, one transaction, audited
     (`PROVISION_SYSTEM_ADMIN_ROLE`); a pre-existing **ordinary** role named exactly `SYSTEM_ADMIN` is *not* adopted (`needs-adoption`, logged) — run the audit (§16) first and rename it;
  2. `ensureAdminPolicyGrants` **adds the business codes to `SUPER_ADMIN Policy`** (all but the approvals) and strips any approval code — this is what turns on the SUPER_ADMIN's Business Administration;
  3. `RbacScopeService.ensureProtectedScopes` records the two roles and two system policies in `rbac_scopes` once the table exists.
  No role, policy or assignment of the business is touched. BUSINESS_ADMIN accounts and roles keep exactly what they had.
* **The migration is STAGED, not applied**: `src/migrations-pending/1799200000000-AddRbacScopes.ts` creates the table (`CREATE TABLE IF NOT EXISTS`) and backfills only the protected platform rows: the roles `SUPER_ADMIN`
  and `SYSTEM_ADMIN` and their system policies `SUPER_ADMIN Policy` / `SYSTEM_ADMIN Policy` (each by exact name; a database that has no SYSTEM_ADMIN row yet simply matches nothing for it — the API records it itself once it exists).
  **BUSINESS_ADMIN stays a BUSINESS role (no row); no business role, policy or assignment is touched.**

  **Readiness review (2026-11-25, by reading only — it was never run, and neither was anything it relies on):**

  | Question | Finding |
  |---|---|
  | Does it touch business roles, policies or assignments? | **No.** It adds one table and writes up to four rows into it (SUPER_ADMIN, SYSTEM_ADMIN and their two system policies). No column is added to `roles`, `policies` or `user_roles`; no row of them is read for writing, rewritten or deleted; no permission changes; BUSINESS_ADMIN and every business role stay BUSINESS (no row). |
  | Idempotent? | **Yes**, and now also against a partial first run (MySQL DDL cannot be rolled back) and two API processes starting together: the table is one atomic `CREATE TABLE IF NOT EXISTS` (the earlier "does it exist?" check followed by a CREATE could race), and the backfill is `INSERT … ON DUPLICATE KEY UPDATE scope = scope` on the primary key — it re-writes nothing and, unlike `INSERT IGNORE`, does not swallow an unrelated error. |
  | Are only the intended platform roles / policies registered, and is SUPER_ADMIN protected? | **Yes, exactly and only those**: the roles matched on their **exact** names (`BINARY role_name IN ('SUPER_ADMIN','SYSTEM_ADMIN')`, live rows) and the system policies on their exact names **and** `is_system = 1`. A look-alike such as `super_admin` or `system_admin` is never registered. SYSTEM_ADMIN is thereby represented as a **PLATFORM** role; BUSINESS_ADMIN is not registered, so it remains BUSINESS. The API re-asserts the same rows on every start, so a backfill that finds nothing (a fresh database before the first seed, or before the SYSTEM_ADMIN role is provisioned) is harmless. |
  | Does the table match the entity? | **Yes** — same columns, the same composite primary key `(entity_kind, entity_id)`, the same index `IDX_rbac_scopes_scope (scope, entity_kind)`, `created_at datetime(6) DEFAULT CURRENT_TIMESTAMP(6)` — so development `synchronize` never alters it. It now also carries the `ENGINE=InnoDB DEFAULT CHARSET=utf8mb4` every other migration-created table has (it was the one without). |
  | Safe rollback? | **`down()` is now strict.** It drops the table only while it holds nothing but the protected rows (SUPER_ADMIN, SYSTEM_ADMIN and their system policies — which returns the installation to exactly what it was; the tolerant mode treats the two predefined roles by name). Once a platform role or policy exists it **throws** an error naming the count and this section. Before, it silently returned, so TypeORM recorded a rollback that never happened and the schema and its migration record disagreed; dropping the table would also have quietly turned every platform role and policy into a business one, visible to — and assignable by — the business administrator. |
  | Promotion order | The two staged migrations are **independent** (neither reads what the other creates): promote them together (the least surprising — both are pending at the same start and run in timestamp order) or one at a time. An older TypeORM refused a pending migration whose timestamp is older than the last one already executed; the installed one (0.3.31) has that check commented out (`node_modules/typeorm/migration/MigrationExecutor.js`), so promoting `1799100000000-AddEmailEventBindings` after this one is accepted — re-check it if TypeORM is upgraded. |
  | Auto-apply hazard | A file in `src/migrations/` runs at the **next start of any API process** (`DB_MIGRATIONS_RUN` defaults to true), `nest start --watch` included — which is why the file stays in `migrations-pending/` and nothing in this work moves it. |

  **Remaining caveats (not defects):** the review is by reading only — the DDL was never executed, not even against a clone; on a development machine with `synchronize` on, the entity creates the table itself before
  the migration ever runs (the migration then skips the CREATE and still backfills); `rbac_scopes` has no foreign keys by design.

  **To promote it** (a deliberate step — the dev server's `nest start --watch` applies `src/migrations/*` to the real local database within minutes, which is why it stays in `migrations-pending`):
  1. back up the database; 2. run it first against a **clone** and check that nothing but `rbac_scopes` appeared; 3. move **both** `1799100000000-AddEmailEventBindings.ts` and `1799200000000-AddRbacScopes.ts` to
  `src/migrations/` in the same step; 4. start the API (or `npm run migration:run`); 5. as SUPER_ADMIN, create the platform policies / roles of §9; 6. run `scripts/maintenance/audit-iam-rbac.ts` (§16).

  **Until then** the hierarchy works without the table: SUPER_ADMIN and SYSTEM_ADMIN are the platform roles (by exact name), platform roles / policies an administrator **creates** cannot be created (503 naming this
  migration), and the audit split names those two roles. (On a development machine with `synchronize` on, the entity may create the table by itself.)

  **Pending migrations: three — `1799100000000-AddEmailEventBindings`, `1799200000000-AddRbacScopes` and `1799300000000-RetirePlatformRolePolicyPermissions` (§8.1) — all staged, none executed.** The first two were
  already pending; the third retires the platform twins of the Roles / Policies permissions.
* Not part of this work: tenant management, `tenant_id`, SaaS multi-tenancy.

### 8.1 Retiring the platform twins of the Roles / Policies permissions — staged migration `1799300000000-RetirePlatformRolePolicyPermissions` (2026-11-25)

Roles and Policies are managed in both areas with ONE set of codes (§2), so the eight twins `PLATFORM_ROLE_VIEW/CREATE/EDIT/DELETE` and `PLATFORM_POLICY_VIEW/CREATE/EDIT/DELETE` — and the catalogue rows that hosted
them (resources `PLATFORM_ROLE` / `PLATFORM_POLICY`, screens and sub-modules `PLATFORM_ROLES` / `PLATFORM_POLICIES`) — are **retired in code** (`ACTION_CODES`, `resource-catalog.ts`, `seed-data.ts`, the controllers, the web).
**Nothing is hard-deleted by this work and no migration was executed**; the staged file (`src/migrations-pending/`, same procedure as §8) does the data side:

1. **Grants of a PLATFORM-scope managed policy are carried over** (the two system policies by exact name, plus every policy `rbac_scopes` lists as PLATFORM): a statement on the retired resource is re-pointed at `ROLE` /
   `POLICY` with its codes translated one for one, or merged into the policy's own statement for that resource (SUPER_ADMIN's policy held both families) and the retired one soft-deleted. A System role therefore keeps
   exactly the access it had; its reach does not grow (the shared codes are confined to the System roles and policies by the actor's scope).
2. **Everywhere else the retired codes are only removed**: a BUSINESS managed policy or an inline policy listing one held an **inert** grant (the resolver always dropped a platform-only code from a principal without a
   platform role), and translating it would hand a business role a permission it never effectively held. A statement left with no action is soft-deleted.
3. **The catalogue**: the eight `actions`, the two `screens` and the two `sub_modules` are marked `isActive = 0`; the two `resources` are **soft**-deleted — only after the check that no live statement still points at them.
   Every write is re-read and compared; a mismatch throws and rolls the migration back. Idempotent. `down()` re-activates the catalogue rows and restores no statement.

**What cannot work until it is applied** (the API itself starts and serves without it): a **custom** System policy that lists a retired code keeps an *inert* grant, so a custom System role that was given System role /
policy management through the twins cannot use those pages until the migration translates the grant (or somebody re-selects the Roles / Policies resource in the policy's editor); the predefined System roles are not
affected (SYSTEM_ADMIN's policy mirrors the catalogue on every start, SUPER_ADMIN resolves everything). If the API ever ran with the former seeds, the retired catalogue rows stay in the database: the policy editors already
ignore a resource the catalogue no longer defines, and the web draws no entry for a code it has no rule for, so the leftover is cosmetic (the legacy navigation catalogue still lists the two retired sub-modules).

### 8.2 The scope rename PLATFORM → SYSTEM (2026-11-25)

`RBAC_SCOPE.PLATFORM` (`'PLATFORM'`) became `RBAC_SCOPE.SYSTEM` (`'SYSTEM'`) everywhere the scope is a **value**: the type `RbacScope`, `workingScope` / `actorFrom` / `parseRequestedScope`, `RbacScopeService`, the services that
branch on it (`IamService`, `RoleService`, `UserService`, `PolicyQueryService`, `AccountInvitationService`), the global-search context (`iamScope` `'system'`), the web mirror (`REQUESTED_SCOPE.SYSTEM` = `'system'`, `?scope=system`),
the staged migrations and the maintenance script. **Behaviour is unchanged**: SUPER_ADMIN still works in either scope (SYSTEM by default, the scope its request names otherwise — through its fixed role), SYSTEM_ADMIN only in SYSTEM,
BUSINESS_ADMIN only in BUSINESS; nothing was added to or removed from any permission.

**Compatibility** (one constant, `LEGACY_SYSTEM_SCOPE_VALUE` in `common/constants/rbac-scope.constants.ts`; it is a spelling of SYSTEM, never a scope):
* **stored rows** — every READ of `rbac_scopes.scope` accepts SYSTEM *and* the legacy `PLATFORM` (`SYSTEM_SCOPE_STORED_VALUES`: `RbacScopeService`, the audit-trail SQL in `audit-scope.ts`, the retirement migration,
  `scripts/maintenance/audit-iam-rbac.ts`), so a table that already exists with legacy rows (TypeORM `synchronize` on a development machine can create it before the migration) classifies every role and policy exactly as before;
  every WRITE stores `SYSTEM`. The application does **not** rewrite legacy rows by itself — that is the staged migration's job, with approval;
* **`?scope=`** — `platform` still means SYSTEM (parse + DTO validation), so a cached client or a bookmark keeps working; the web never produces it.

**Staged migration `1799200000000-AddRbacScopes`** now backfills `SYSTEM` and, first, rewrites any legacy `PLATFORM` row of an already-existing table to `SYSTEM` (idempotent; the primary key makes a collision impossible). It is
still **not applied**. The real-database verification plan is [RBAC_MIGRATION_VERIFICATION_PLAN.md](RBAC_MIGRATION_VERIFICATION_PLAN.md).

**What still says "platform", and whether it must** (none of it is the scope's name; the rows below say what a rename would cost):

| Reference | Required? |
|---|---|
| `PLATFORM_ADMIN_*`, `PLATFORM_AUDIT_*`, `PLATFORM_CONFIG_*`, `PLATFORM_OPERATIONS_VIEW`, `PLATFORM_INTEGRATION_MANAGE` permission codes, their catalogue resources / sub-modules / screens (`PLATFORM_ADMINISTRATORS`, `PLATFORM_AUDIT`, `PLATFORM_CONFIGURATION`, `PLATFORM_OPERATIONS`) | **Yes, today** — the codes are stored in `policy_statements.actions`, in `actions` rows and in every session's grant set; renaming them needs a data migration of every policy plus a coordinated web change. They are permission names, not the scope. |
| `/platform/*` web routes, `GET /dashboard/platform`, the `app/(protected)/platform` folder | **Yes, today** — URLs (bookmarks, links, the route-permission table). Cosmetic; a rename needs redirects. |
| `platformScope` in `GET /auth/context` and the web store (persisted in the profile hint) | **Yes, today** — an API contract field; renaming it needs a compatible window (both names) so a signed-in session does not lose its navigation on upgrade. |
| Helper / variable names still saying "platform" — `Actor.platform`, `RbacScopeService.platform()`, the `ADMINISTRATION_*` sets, `isPlatformPolicy` (a local in `audit-scope.ts`) | **No** — internal identifiers with no stored form. The misleading helpers were renamed to System equivalents (`isSystemScopeActor`, `isSystemOnlyActor`, `isSystemProtectedRoleName`, `SYSTEM_PROTECTED_ROLE_NAMES`, `holdsSystemScopeRole`, `markSystemScope`, `isSystemScopeRole` / `isSystemScopePolicyId`, `systemRoleIds` / `systemPolicyIds`, `SystemEntities`, `SYSTEM_SCOPE_PERMITTED_ACTION_CODES` / `SYSTEM_SCOPE_ACTION_CODES`; web `useIsSystemScope` / `useIsSystemWorkingScope`, `isSystemScope`, `SYSTEM_ONLY` / `systemOnly`); these few remain. |
| `AUDIT_SCOPE.PLATFORM` / `AUDIT_AUDIENCE.PLATFORM` (`'platform'`), web `AuditLogScope`, `EMAIL_EVENT_OWNER.PLATFORM` (`'PLATFORM'`), web `EmailStudioScope` | **No** — separate vocabularies (which audit trail / which e-mail owner), code-only values never stored in a table. Candidates for the same follow-up pass. |
| API error-message and log text ("platform administrators manage …") | **No** — wording only; it changes API strings that tests and clients may read. |
| `LEGACY_SYSTEM_SCOPE_VALUE` (`'PLATFORM'`) and the `'PLATFORM'` in the two migrations / the maintenance script | **Yes, until no database holds a legacy row** — they are what make the rename safe; delete after the migration (or the one-line SQL in the verification plan) has normalised every database. |
| `user_login_history.platform` column, `process.platform`, the setup wizard's "platform" section | **Unrelated** — a device's operating system, Node's OS name, and a setup section. |

## 9. Suggested platform roles (examples — none is seeded)

The role boundaries follow the permission groups the platform routes already use. A SUPER_ADMIN or a SYSTEM_ADMIN (after §8) creates one **platform policy** per row and one **platform role** holding it; the policy editor offers
platform ∪ common resources only. These narrower roles are for platform staff who should hold *less* than a SYSTEM_ADMIN (which holds all of platform ∪ common). `ACCOUNT` (own settings) is common and may be added to any of them.

| Platform role | Platform permissions (resource → actions) | What it can do |
|---|---|---|
| Platform Configuration Admin | `PLATFORM_CONFIG` view + manage; `EMAIL_PLATFORM` manage | system settings, branding, authentication / security policy, SMTP and test mail, the module catalogue, platform e-mail templates |
| Infrastructure Admin | `PLATFORM_OPERATIONS` view + `PLATFORM_INTEGRATION_MANAGE`; `READING_SOURCE_CONNECTION` manage + test; `PLATFORM_CONFIG` view | system health, background jobs, application information, the integration sources, the connection of each reading source |
| Platform Auditor | `PLATFORM_AUDIT` view + export; `PLATFORM_OPERATIONS` view | read-only: the platform audit trail and the system health |
| Platform Access Administrator | `PLATFORM_ADMIN` view / create / edit / reset password; the shared `ROLE` view / create / edit and `POLICY` view (they reach System roles and policies only) | platform administrator accounts and their roles — only within the permissions it holds itself, and never `SUPER_ADMIN` |

## 10. Frontend (one shell, two scopes)

* **Scope flags**: `GET /auth/context` returns `platformScope` (the session holds a platform role) **and** `businessScope` (it is not platform-only: every non-platform session, and the SUPER_ADMIN). The store keeps both with the
  profile hint; `useIsSystemScope()`, `useIsBusinessScope()` and `useIsCrossScope()` (both) decide which **parents** the sidebar draws — never a role name in a gate. UX only — the API enforces the scope.
* **One sidebar, two top-level parents** (`components/navigation/AdminParentGroup.tsx` draws the parent row — an expandable heading, never a page, never a breadcrumb crumb; `lib/navigation/admin-parents.ts` names the two;
  `components/admin-console/ConsoleSidebar.tsx` = `ConsoleMenu` and `components/dashboard/business-sidebar.tsx` = `BusinessMenu` each draw what stands under theirs, both inside the shared `AppSidebarFrame`):
  * **System Administration** (parent) → the console's existing groups and pages: *Platform overview*, **System administrators**, **System roles**, **System policies**, Invitations, Security settings, **System audit logs**,
    Integration infrastructure (integration sources / reading-source connections), Monitoring (health / background jobs / application), System administration (global settings, e-mail / SMTP …) — `CONSOLE_NAV_GROUPS`, unchanged.
  * **Business Administration** (parent) → the catalogue-driven business modules with their sub-modules and screens (Meter Operations' pages included), as the catalogue and the Policy grants make them — unchanged.
  * **SYSTEM_ADMIN** sees the first parent only, **BUSINESS_ADMIN** (and every business user) the second only, the **SUPER_ADMIN exactly these two, System first, in both shells** — not a flat list, no switcher. A parent
    is drawn **only while it holds at least one permitted entry** (never an empty parent), an inaccessible child is hidden, and the parent holding the current page is open (a lone parent is open by default; the choice is
    kept per user, `STORAGE_KEY.NAV_PARENTS_OPEN`). The parents add no page, route or permission: the existing Parent → Child → Sub-child model, routes, labels, icons and order are untouched, and direct URLs and breadcrumbs
    still follow the route rules.
  * No entry is listed twice for the SUPER_ADMIN: the console's System attributes / Lookup values are left out of the business parent; Users / Roles / Policies appear once per scope — **System administrators / System roles /
    System policies** (platform scope) under System Administration and **Internal users / Business roles / Business policies** (business scope, links `?scope=business`) under Business Administration. The business parent
    also lists **Invitations** (`/system-admin/invitations`) next to Users for whoever holds `VIEW_USER`, and the **Business dashboard** at `/business-dashboard` (`/` is the Platform overview for the SUPER_ADMIN). The catalogue's
    "System Admin" module — the business's own administration module — is labelled **Administration** in the business parent (it was "System Management"), so no *System* module is shown inside Business Administration.
  * Each entry is drawn only when its route rule (`lib/constants/route-permissions.ts`) / catalogue permission is met — the same rule the page is guarded by — so a Platform Auditor sees *System audit logs* and not the
    settings, and a view-only role sees no enabled Save (§14). Hiding is a courtesy: the API and the route guard refuse what the session does not hold.
* **System vs. Business Roles and Policies** (separate screens, one engine): *System Administration → System roles* and *→ System policies* open the shared Roles / Policies pages in the **platform** scope (PLATFORM roles only,
  PLATFORM + permitted COMMON codes only; the SUPER_ADMIN and the predefined roles are protected; a SYSTEM_ADMIN cannot assign SUPER_ADMIN); *Business Administration → Business roles* and *→ Business policies* open the same pages in the
  **business** scope (BUSINESS roles, BUSINESS + COMMON codes, bounded delegation). The lists, the pickers and the assignment checks are scope-isolated by the API (§4, §6) — there is no second table, screen engine or permission set,
  and the SUPER_ADMIN's cross-scope reach (an explicit exception by the protected role name, §1) does not widen either scope's boundary.
* **Shells**: there are still two page chromes (the console's and the business application's), because the pages are styled for them; the **area of the page** picks the chrome for the SUPER_ADMIN (`/platform/**` and
  `/system-admin/**` without a business scope → console; business pages and `/system-admin/** ?scope=business` → business) — no switcher, no remembered choice. A SYSTEM_ADMIN opening a business URL is sent to the platform dashboard.
* **Working scope** (`hooks/useWorkingScope.ts`, `lib/navigation/requested-scope.ts`): the SUPER_ADMIN's page works in the scope its URL names (`?scope=business`; the platform's when none, and for a page of the same area that
  does not repeat it, the last one named — kept in memory only, never stored). The HTTP client adds `?scope=` to the few endpoints that read it (the lists, pickers and creates of Users, Roles, Policies, Invitations), the query cache keeps
  one entry per scope, and the page subtree is keyed by it, so changing scope never shows the other scope's data. Everybody else's working scope is their own and the URL parameter is ignored.
* **Route rules**: the `/platform` area needs a platform administrator (`platformOnly`; SUPER_ADMIN included); each page then needs its `PLATFORM_*` permission; an unlisted `/platform` page falls back to SUPER_ADMIN only. The Create
  Role / Edit Role pages are the business side's (the BUSINESS_ADMIN **or the SUPER_ADMIN** — their `/role-permissions/*` calls are `@Roles(BUSINESS_ADMIN, SUPER_ADMIN)`) **or** a platform-scope session holding the same `CREATE_ROLE` / `EDIT_ROLE` (route rule `businessAdminOrPlatformAnyOf`; it uses `POST /roles` and
  `PATCH /roles/:id`) — the page then works in its scope. A business user who merely holds the code is refused. Buttons and queries use `hooks/useScopedPermission.ts` (ONE code per Role / Policy action; only user accounts keep a platform twin, `PLATFORM_ADMIN_*`) and `hooks/usePlatformAccess.ts`.
* **Platform Permissions page**: not built — the permission catalogue is shown inside the platform policy editor (`GET /iam/resources/with-actions`, scoped) and by `GET /iam/resources` (`VIEW_POLICY` and the System scope).

## 11. Bootstrap and the first SUPER_ADMIN

Unchanged and still the only way in (see [BOOTSTRAP_AND_HANDOVER.md](BOOTSTRAP_AND_HANDOVER.md)): the first SUPER_ADMIN is created on the first-launch page (one-time derived setup token), by the maintenance tool, or
from the environment — never with a default permanent password; the **initial** SUPER_ADMIN can never be deleted or locked out; the platform setup (`/platform/setup`, `@Roles(SUPER_ADMIN)`) creates the initial
BUSINESS_ADMIN **by the API on the administrator's behalf** (no role field in the request) and, once there is one, further business administrators (§6.2). System administrators are created as in §6.1; the first-launch path needs no scope table
and never creates a SYSTEM_ADMIN.

## 12. Open items and known gaps

* **Verification record (2026-11-25, an isolated copy of both projects on another drive — no real API, database or migration was touched):** API `tsc --noEmit` (the full and the production-build config) 0 errors; the full API jest suite
  227 / 230 suites and 4720 / 4723 tests pass — the three failures are the e-mail event specs (`email-event-binding.service`, `email-event-controller-permission`, `email-ownership.service`) that belong to the staged
  `1799100000000-AddEmailEventBindings` feature and are unrelated to RBAC; API ESLint on the changed files 0 errors; web `tsc` 17 errors, all in files outside this work (charts, `communityService`, `EmailTemplatesSettingsMenu`); web
  vitest 921 / 922 (the one failure is `loading-state.test`, an untracked `ReadingSourcesListPage`); web ESLint on the changed files 0 errors; `next build` compiled; and a browser run (Playwright, EVERY API call stubbed) checked the two-parent
  sidebar, RTL / Arabic, breadcrumbs, typed-URL refusals (64 checks) and the Roles / Policies pages of SUPER_ADMIN, SYSTEM_ADMIN, BUSINESS_ADMIN, a delegated business role, a custom System role, a Platform Auditor and a stale
  retired-twin grant (21 checks) — all passed. **Not done:** any real-HTTP or database run (no API process, no clone, no migration executed), so the staged migrations' SQL is verified against an in-memory stand-in only.
* **The migration is not applied**: until it is promoted, platform roles and policies other than SUPER_ADMIN and SYSTEM_ADMIN (and their system policies) cannot be created.
* **`1799300000000-RetirePlatformRolePolicyPermissions` is staged, not applied** (§8.1): until it is promoted, a custom System policy that lists a retired `PLATFORM_ROLE_*` / `PLATFORM_POLICY_*` code keeps an inert grant, and
  any retired catalogue row the API created earlier stays in the database (cosmetic).
* **First start after deploying the hierarchy** provisions `SYSTEM_ADMIN` and widens `SUPER_ADMIN Policy` (§8) — plan for it; an existing ordinary role named exactly `SYSTEM_ADMIN` blocks the provisioning until renamed (audit §4).
* **SUPER_ADMIN's Business Administration is permission-granted, not tested**: it holds every business code but the approvals; nothing in this work compiled or exercised a business route as the SUPER_ADMIN.
* **MFA enforcement** (`MFA_ENFORCE_FOR_SUPER_ADMIN`) still names SUPER_ADMIN only; a SYSTEM_ADMIN is not covered by that switch.
* **Audit of the SUPER_ADMIN's business actions**: rows of business modules are in the business trail whoever wrote them; for the *shared* (actor-classified) modules the trail follows whether the **actor** holds a platform role,
  so the SUPER_ADMIN's changes to shared configuration are in the platform trail ([AUDIT_SEPARATION.md](AUDIT_SEPARATION.md)). Tagging an action with the scope it was made in would need a stored column — not built.
* **A page opened without `?scope=`** by the SUPER_ADMIN after a reload works in the platform scope; entity pages (one account / role / policy by id) are unaffected, collection pages (lists, create) follow the platform default.
* **Not in the web yet**: the business-scope Invitations page is wired from the sidebar only (no per-user link); the Roles view / policy pages still derive some wording from the session, not the page's scope.
* ~~A platform role that holds `PLATFORM_CONFIG_VIEW` without `…_MANAGE` still sees enabled Save buttons~~ — **fixed in the code (§14)**, as were the Module Catalogue, the test e-mail and the Lookup Values pages; still not rendered or run.
* No platform page in the web offers an **Export**: the API route `GET /audit-logs/export` is gated by `PLATFORM_AUDIT_EXPORT`, but the Audit logs page was designed without an export button, so there is nothing to
  gate. A button added later must be shown only with that code.
* `GET /iam/policies/role-counts` and `/attached-role-counts` are not scope-filtered (ids and counts only).
* `IamService.updatePolicy`'s approval-only check for SUPER_ADMIN is still by role name; system-scope attribute edits are open to the two predefined platform roles by exact name (`AttributeService`: SUPER_ADMIN and SYSTEM_ADMIN); `/platform/integrations/reading-sources/new`
  and the setup stay SUPER_ADMIN-only.
* `rbac_scopes` is polymorphic (no foreign keys, by design): a hard-deleted role would leave a harmless row.
* The Arabic text of the new labels is not native-reviewed.

## 13. Invitations — one module, scope-aware (updated for the final hierarchy; code and documentation only, nothing run)

There is **one** invitation mechanism: the `account_invitations` table, `AccountInvitationService`, `/account-invitations`, the public validate / accept routes, the 24-hour single-use token (only its hash is stored),
the send limits, the audit rows and the e-mail events. **None of that changed** — no new table, permission code, e-mail event or template. What exists on top is a **derived classification** that decides who may
*see* and who may *manage* an invitation, and two **creation doors** that feed the same mechanism (§6):

| Kind (`INVITATION_KIND`) | The account it is for | Owned by | E-mail event |
|---|---|---|---|
| `PLATFORM_ADMINISTRATOR` | a staff account that holds a **platform role** (SYSTEM_ADMIN, another platform role, or SUPER_ADMIN) | PLATFORM | `STAFF_INVITED` |
| `INITIAL_BUSINESS_ADMIN` | **the first business administrator** — the lowest-id live holder of `BUSINESS_ADMIN` that holds no platform role. The super administrator's handover of the installation; it stays "the initial one" after it accepts, which keeps its accepted invitation in the platform's list as history | PLATFORM | `STAFF_INVITED` (same event, same template) |
| `ADDITIONAL_BUSINESS_ADMIN` | a **later** business administrator whose invitation was **last issued by a platform administrator** (the super administrator adding another one, §6.2) — a handover, like the initial one. A business administrator the *business* invited is not this kind | PLATFORM | `STAFF_INVITED` (same event, same template) |
| `BUSINESS_USER` | any other staff account — the customer organisation's own internal users (a business administrator the business added included) | BUSINESS | `STAFF_INVITED` (same event, same template) |
| `CUSTOMER` | a customer-portal account | BUSINESS | `CUSTOMER_INVITED` / `CUSTOMER_DEPOSIT_INVITED` |

The kind is **derived at read time** from the account's roles and, for a business administrator, from who issued its invitation (never stored, so a role change can never leave it stale), with one set of predicates
(`ownership()` in `AccountInvitationService`) shared by the list's visibility rule, the kind filter, the summary and the kind shown on each row, so "what a row is called" and "who may see it" cannot disagree. A **platform role
wins**: an account that also holds a business role (a mixed-scope account, §16) is the platform's. Each row carries `kind`, `owner` (PLATFORM / BUSINESS) and `actions` (resend / cancel / reissue — what *this caller* may do).

**Who sees what** (`GET /account-invitations`, scope-aware — `AccountInvitationService.list`, the working scope decides):

| Caller | Sees | Never sees |
|---|---|---|
| **SUPER_ADMIN**, platform scope (`PLATFORM_ADMIN_VIEW`) | `PLATFORM_ADMINISTRATOR` + `INITIAL_BUSINESS_ADMIN` + `ADDITIONAL_BUSINESS_ADMIN`, every status | the business's internal users' and its customers' invitations (those are `?scope=business`) |
| **SUPER_ADMIN**, `?scope=business` (`VIEW_USER` / `VIEW_CUSTOMER`) | `BUSINESS_USER` and `CUSTOMER` | the platform's kinds (they are in the platform scope) |
| **SYSTEM_ADMIN / another platform role** (`PLATFORM_ADMIN_VIEW`) | `PLATFORM_ADMINISTRATOR` (never the owner's own) | the handover invitations (the super administrator's, like the setup they come from) and everything of the business |
| **BUSINESS_ADMIN / a business role** (`VIEW_USER`, `VIEW_CUSTOMER`) | `BUSINESS_USER` and `CUSTOMER` | any platform administrator's invitation and every handover invitation |

**Statuses and actions** (the rules are the server's; the page mirrors them): statuses are **Pending / Accepted / Expired / Cancelled** (a pending invitation past its expiry reads *Expired*); filters All / Pending / Accepted /
Expired / Cancelled. **Resend** — a **pending or expired** invitation only: the old token is invalidated, a new link valid for 24 hours is sent, and only a cooldown and a cap limit it; **Cancel** — a **pending** invitation only: the token
stops working at once, the account, its audit trail and its history are kept, nothing is deleted, an accepted invitation is never touched; **Send again** (reissue) — a cancelled **handover** invitation, the super administrator's. A second
*active* invitation for the same account cannot exist: there is one row per account, so a re-send re-opens it with a new token rather than adding one (an account that already accepted is refused, 409).

**Who manages what** (resend, cancel, send-to-existing-account):

* `PLATFORM_ADMINISTRATOR` — a platform administrator, through the account rules (`PLATFORM_ADMIN_EDIT`, plus `PLATFORM_ADMIN_RESET_PASSWORD` to send a link, a platform-only actor on a platform account only, SUPER_ADMIN accounts only by a
  super administrator, the assignment boundary). A business caller is refused by the same account rules (`BUSINESS_ACTOR_PLATFORM_TARGET`).
* `INITIAL_BUSINESS_ADMIN` / `ADDITIONAL_BUSINESS_ADMIN` — **a super administrator alone**, from either door: the Initial setup page (`/setup/business-admin/:id/invitation/*`, `@Roles(SUPER_ADMIN)`) or the Invitations page (the generic **cancel**
  delegates to the setup's own `cancelForInitialAdministrator`, and the generic **resend** applies the same `assertPlatformAdministrator` rule, so the rule is held in one place). A business administrator, a delegated role with every Users
  permission, or a SYSTEM_ADMIN is refused with `PLATFORM_ADMIN_ONLY`. `isPlatformHandover(userId)` is the one test. Only the *invitation* is reachable — the account is never edited, deactivated or deleted through it, and once it accepts it is the business's.
* `BUSINESS_USER` / `CUSTOMER` — the business: `EDIT_USER` + `RESET_USER_PASSWORD` (staff), `EDIT_CUSTOMER`, with the super-administrator rule and the assignment boundary unchanged. The SUPER_ADMIN reaches them in its Business scope.
* **What the SUPER_ADMIN's view of a business administrator's invitation covers, and what it does not**: *safely supported* = recipient, kind, owner, dates, status, delivery state, and the three invitation actions above. Not supported
  on purpose: any ordinary-account management through an invitation (no edit, no password reset, no role change), and a business administrator **added by a business administrator** is the business's own invitation (not visible to the platform side).
* **Known limit:** whether an additional business administrator is the platform's or the business's is derived from *who last issued its invitation* (`created_by`) — so if a business administrator **re-sends** an invitation the
  super administrator issued (it cannot: a handover invitation is refused to it, `assertMayIssueStaffLink`), the owner would flip; storing the creator at creation would need a column and is not built.
* The Initial setup page's own routes accept **any holder of `BUSINESS_ADMIN`** (the page lists them all) — all of them are invitation-only actions for a super administrator.
* The **initial system administrator's** invitation is a `PLATFORM_ADMINISTRATOR` one (it is derived from the role the account holds), so the Invitations page already manages it under the platform-administrator rules above; the Initial
  setup page adds the super administrator's own routes for it (`/setup/system-admin/:id/invitation/*` and `/email`, `@Roles(SUPER_ADMIN)`, each refusing an account that does not hold `SYSTEM_ADMIN` — a business administrator's id on
  a system route is a 404, and the other way round), over the same `AccountInvitationService` methods the business administrator's use.

**What a platform-only administrator may read of the business's invitations — status only, and only because it is safe.** `GET /account-invitations/business-summary` (`PLATFORM_ADMIN_VIEW`, platform-side callers) returns **five
numbers** — pending, accepted, expired, cancelled, and live invitations whose e-mail did not go out — for the business's internal-user invitations (the handover invitations are not counted). It carries no name, address, account id, inviter or delivery
text, so it reveals *whether the business's invitations are flowing* (the mail server is the platform's) without revealing *who the business invites* (the Users list withholds the business's staff from the platform on
purpose). A row-level view was deliberately **not** built: it would hand the platform administrator the business's staff list. Customers' invitations are not summarised (they are not one of the three kinds).

**Delivery errors**: the mail server's own words (host, port, account name, the server's reply) are shown to a **platform** caller only. A business caller reads one fixed sentence (`DELIVERY_FAILED_FOR_BUSINESS`), on
the list, on a send / resend result and on a cancel result; the fact that the delivery failed, the status and the dates stay visible.

**Where it lives (web):** *System Administration → Security and access → Invitations* (`/platform/internal/invitations`; route rule `PLATFORM_ADMIN_VIEW` — `CREATE` / `EDIT` alone do not open it, they could not read the list) and
*Business Administration → System Admin → Invitations* (`/system-admin/invitations`; route rule `VIEW_USER`) — **the same list component**, working in the scope of the page. Columns: **Recipient, Invitation for (kind), Scope (owner),
Status, Created, E-mail (delivery, last attempt), Sends, Invited by, Available actions**; filters: kind (the kinds of the scope), status, search; the pending count on the platform entry (always the platform's, whatever scope the page works in);
the status-only business summary strip in the platform scope; Resend / Cancel act on the ticked rows and are drawn only with the edit permissions, and a row offers only what the server says (`actions`). The BUSINESS_ADMIN's earlier
door is unchanged — the invitation card on each business user's page and the Users wizard.

## 14. Permission-based UI on the platform pages (added 2026-11-25; UX only — the API checks every request and stays the boundary)

A page opens with its **view** permission (route rule, `lib/constants/route-permissions.ts`); its write controls are drawn or enabled only with the matching **write** permission. A view-only role sees no control that
the API would refuse.

| Page | View | Create / Edit / Delete / Reset / Export | Mechanism |
|---|---|---|---|
| Platform administrators `/system-admin/users` (+ view, wizard) | `PLATFORM_ADMIN_VIEW` | Create `…_CREATE`, Edit `…_EDIT`, Delete `…_DELETE`, Reset password `…_RESET_PASSWORD` | `useUserPermission` (the business code **or** its platform twin) — already in place |
| System roles / System policies (platform scope) `/system-admin/roles`, `/policies` | `VIEW_ROLE`, `VIEW_POLICY` (the same codes as the business side) | Create / Edit / Delete: the matching `CREATE/EDIT/DELETE_ROLE` / `…_POLICY` — the session's scope decides what is reached | `useRolePermission`, `useCanWriteRole`, `usePolicyPermission` — already in place |
| **Invitations** | platform scope `PLATFORM_ADMIN_VIEW`; business scope `VIEW_USER` | platform: Resend `PLATFORM_ADMIN_EDIT` **and** `PLATFORM_ADMIN_RESET_PASSWORD`, Cancel `PLATFORM_ADMIN_EDIT`; business: `EDIT_USER` (+ `RESET_USER_PASSWORD` to resend) / `EDIT_CUSTOMER`; a handover invitation only for the super administrator | no checkbox column and no Resend / Cancel without them; each row offers only what the server's `actions` say; a notice says the page is view-only |
| **General, Notifications, Security, Mail server** `/platform/settings/*` | `PLATFORM_CONFIG_VIEW` (or `…_MANAGE`) | every Save, Cancel, "Remove logo", "Clear stored password": `PLATFORM_CONFIG_MANAGE`; **Send a test e-mail**: `PLATFORM_CONFIG_MANAGE` | `PlatformConfigAccess` provides the existing `SettingsAccessContext`, so every `SettingsFormCard` on the page turns its fields into a disabled fieldset and drops its Save strip, with a view-only notice; the test-e-mail card is not drawn |
| **Module catalogue** `/platform/product/modules` | `PLATFORM_CONFIG_VIEW` (or `…_MANAGE`) | availability switches and the editor: `PLATFORM_CONFIG_MANAGE` | switches disabled and editor buttons not drawn in the cards, the list and the details panel (`CatalogRowActions.readOnly`); notice |
| **Lookup values** `/system-admin/lov-master` (common codes) | `LOV_VIEW` | Add label `LOV_CREATE`; Edit / Save / bulk enable-disable `LOV_EDIT`; Add value `LOV_CREATE`; move a label to a module `LOV_MODULE_ASSIGN` | `usePermission` per control; a role that may only add edits its new rows and sees saved ones read-only. **These pages had no write-permission check at all before** (only the route's `LOV_VIEW`) |
| Business parameters `/system-admin/attributes` (common) | `VIEW_ATTRIBUTE` | `EDIT_ATTRIBUTE` | `useCanManageAttributes` — already in place |
| Audit logs | `PLATFORM_AUDIT_VIEW` | **Export**: `PLATFORM_AUDIT_EXPORT` on the API; the page has **no export button** | nothing to gate |
| System health, application information, background jobs, platform overview | `PLATFORM_OPERATIONS_VIEW` | none — read-only (refresh only) | — |
| Integration-source connections (`/platform/integrations`), reading-source connections, platform e-mail templates | `PLATFORM_INTEGRATION_MANAGE`, `READING_SOURCE_CONNECTION_MANAGE`, `EMAIL_PLATFORM_MANAGE` | the same single code | manage-only: the page opens only with it, so there is no read-only variant. The integration page shows a platform-only session the registered list and each connection's state and health; registering, mapping, scheduling and syncing are the business's (`/system-admin/integrations`, `INTEGRATION_SOURCE_*`) |
| Initial setup | the super administrator (the API gates it by role) | — | `SUPER_ADMIN_ONLY` route rule |

## 15. Reserved role names — the one mechanism (reviewed 2026-11-25)

Every reserved-name check is exactly one of three questions, documented at the top of `common/security/administrator-roles.ts`:

1. **Identity** — *is this stored role the protected one?* → `isAdministratorRoleName` / `isSystemAdministratorRoleName` / `isBusinessAdministratorRoleName` (and the combinations `isSystemProtectedRoleName`,
   `isSystemManagedRoleName`): an **exact** string match. A stored `super_admin`, `Super_Admin`, `system_admin` or `SÜPER_ADMIN` is an **ordinary business role**: it holds no platform power, is not protected, and is never classified
   as a platform role (the platform scope is the two exact predefined names plus the scope registry's rows — never a guess from a name). The SUPER_ADMIN's cross-scope exception and the SYSTEM_ADMIN's platform status are granted to
   **these identities only**. The one thing identity cannot do is protect you from a role that carries `SYSTEM_ADMIN` **exactly** but was created before the name was reserved: it *is* the platform role by name — which is why the audit reports it (section 4) and the
   API will not provision the predefined role over it.
2. **Lookup** — *find the protected role in the database* → the database compares names case- and accent-insensitively, so a by-name lookup is either `exactRoleName(name)` (a `BINARY` comparison in the query) or reads
   the candidates and keeps the exact one — never "the first row the database returns".
3. **Collision** — *may a role be created or renamed into this name?* → `isReservedRoleName` (`canonicalRoleName`: NFKD, accents and invisible characters stripped, trimmed, upper-cased; the reserved set is
   `PREDEFINED_ROLE_NAMES` = SUPER_ADMIN, SYSTEM_ADMIN, BUSINESS_ADMIN), used by `RoleService.create` / `update` and the permission-tree editor. Deliberately a little broader than 1 and **deliberately not fuzzy**: no edit distance, no substring, no separator folding, no look-alike alphabet table — a name is reserved
   only when, once normalised, it **equals** a reserved name, so `Super Admin Assistant`, `SUPER-ADMIN` and `Billing Admin` stay ordinary names.

**What the review found and fixed** — by-name lookups that trusted the first row the database returned, so a look-alike row could stand in for the real role: `UserRoleService.activeAdministratorIds` (it decides *who the
initial administrator is*, i.e. which account is protected) and `lockActiveHolders` (which holders are locked), `SetupService.createInitialSuperAdmin` (it could wrongly refuse the first launch), `RoleService.findByName`,
and `PlatformDashboardService.countActiveSuperAdmins` (it counted look-alike holders as super administrators) — all now exact. `MfaEnforcementGuard` used its own `includes(...)`; it now uses the shared check. The other
sites were already exact (`RbacScopeService`, `IamService.syncAdministratorPolicy`, `RolePermissionsService`, the audit split, the user / role / policy list filters, the maintenance tool, the staged migration). One by-name lookup was
left as it is on purpose: the first-start seed (`BootstrapService`, `findOrCreate` on the role name) runs only on a database that has never held a user, where no look-alike can exist. Because
`roles.role_name` is unique and MySQL's default collations are case- and accent-insensitive, a case or accent variant is not expected to coexist with the real SUPER_ADMIN row (unverified — no database was queried); a look-alike that does
exist (a full-width or composed spelling, or one that predates the guards) is reported by `scripts/maintenance/audit-iam-rbac.ts`, section 4 (`isReservedRoleNameLookAlike`) — it is **not renamed automatically**.

## 16. Mixed-scope accounts — identification and remediation (read-only)

The API refuses to create an account that holds a platform role **and** a business role (§6), so such accounts can only predate the scopes. **`scripts/maintenance/audit-iam-rbac.ts`**, section 5, finds them — it runs
inside a `READ ONLY` transaction, reads `user_roles`, `roles` and (when it exists) `rbac_scopes`, lists each account with the roles of each scope, and prints the remediation below. **It changes nothing**: no
assignment, no account split, no deletion. Before the staged migration is applied it recognises SUPER_ADMIN and SYSTEM_ADMIN (exact names) as the platform roles; after, every role of the registry.
**An account that holds `SUPER_ADMIN` is exempt** — the owner is the one cross-scope identity, explicitly authorised for both scopes, so it is not an unauthorised mix; if such an account also holds a business role the audit lists it
in an *information* note (the extra role is redundant, never a privilege problem) and does **not** count it as a finding. Section 4 of the same audit additionally reports a role that carries `SYSTEM_ADMIN` / `BUSINESS_ADMIN`
exactly without being system-managed.

```
cd "CCB API"
APP_ENV=<env> npx ts-node -T -r tsconfig-paths/register scripts/maintenance/audit-iam-rbac.ts      # exit code 2 = something was found (usable as a deploy gate)
```

**How such an account behaves today:** it is a **platform** account everywhere — the permission resolver drops every business permission for a principal that holds a platform role, so its business roles grant nothing; it is
hidden from the business administrator's Users list; its invitation is the platform's (§13); nobody can add the mix again (403 `MIXED_SCOPES`), only remove from it.

**Remediation — carried out by an administrator, account by account** (a platform administrator does it under *Users*; a business administrator is refused on an account that holds a platform role). The recommended end state is
**separate accounts**: a **SYSTEM_ADMIN (platform) account** for System Administration and a **business account** for Business Administration, each with its own e-mail address. The **history is preserved** — the audit trail, the
invitations and the account's earlier activity stay as they are; only role assignments change, one role at a time. An account must keep at least one role, so remove the roles of **one** scope:

1. *the person administers the platform only* → remove the account's **business** role(s); the account stays a platform administrator (SYSTEM_ADMIN);
2. *the person works in the business only* → remove the account's **platform** role(s) — only a super administrator may, and the initial and the last active SUPER_ADMIN are protected; the account then becomes an
   ordinary business user, managed by the business administrator from then on;
3. *the person needs both* → **two accounts with two different e-mail addresses**: keep this one for one scope and have the *other* scope's administrator create an account for the other (the super administrator or a
   SYSTEM_ADMIN invites a system administrator; the business administrator invites the business user). Never merge them back.

Run the audit again afterwards: section 5 must read *clean*.
