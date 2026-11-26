# Users with several roles — how it works

> **Status (2026-11-25).** The multi-role model (a user holds many roles; authorization is the union) has been in the application since October 2026 — `user_roles` was already many-to-many. This document
> records how it works, and the one thing added on 2026-11-25: **`PATCH /users/:id` accepts `roleIds`**, the complete set of roles a user should hold. Verified with the unit / HTTP specs, `tsc` and
> `eslint` (see §6); **not** run against a real database or in a browser.

## 1. The model

* **One table, many-to-many**: `user_roles` (`user_id`, `role_id`, `created_at`, `updated_at`, `deleted_at`), a **unique index on `(user_id, role_id)`**, foreign keys to `users` and `roles` (`ON DELETE CASCADE`).
  `users.role_id` no longer exists. Rows are **hard**-deleted (a soft-deleted row would keep the unique pair occupied and block re-granting).
* **Primary role** = the first row by `id` (assignment order). It is a display / JWT-compatibility notion only; **nothing that decides access reads it** — decisions use the whole set.
* **Who and when**: `created_at` is when the role was assigned; *who* assigned it is recorded in the audit log (`user_roles` module: `ASSIGN_ROLE` / `REVOKE_ROLE` rows with `performedBy`, the old and new
  role-id lists). There is **no `assigned_by` column** — adding one needs a migration, which was not made without approval (see §7).

## 2. Combined permissions (the union)

* A role's permissions are the **action codes** of its attached policies, its own inline policies, and — for the user — the user's inline policies. The effective set of a user is the **union over every role**
  (`IamService.getActionCodesGrantedByPoliciesForRoles`: three queries, never cached, deduplicated). A role that lacks a code never cancels a code another role grants. There are no deny statements.
* **Live on every request**: `JwtStrategy` re-reads `user_roles` each time and puts `roleIds` / `roleNames` on the principal, so adding or removing a role takes effect on the next request **with the same token**.
  A user whose roles were all removed, or who is disabled, is refused at once.
* **Guards**: `PermissionGuard` (deny by default) lets a staff request through when **any** live role grants **any** listed code; `RolesGuard` checks role **names** across all held roles. Nothing is hardcoded per role.
* **Scope is independent of the union**: one account holds the roles of **one RBAC scope** (platform or business) — mixing is refused (403 `MIXED_SCOPES`) — and the resolver drops every code outside the
  principal's scope. SUPER_ADMIN's protections (only a super administrator grants / touches it, never the last or the initial one) are in `UserRoleService` and apply to every path below.

## 3. What the web gets

* `GET /auth/context` → `profile.role` (primary), **`profile.roles`** (all, in order); `GET /auth/me/actions` → **the effective action codes** (the union). `POST /auth/login` returns tokens only — the shell then
  loads those two, so the response shape of login is unchanged.
* **Sidebar**: built from the full navigation catalogue (`GET /auth/me/nav-catalog`) filtered by the union of action codes (`isNavItemAuthorized`). An entry appears once however many roles grant its code, and
  there is no role picker and no switching. Buttons use the same codes (`usePermission`); the server decides every request.
* The legacy `profile.permissions` tree is still resolved for the primary role only; it is display data, never an authorization source.

## 4. Writing a user's roles

| Route | Body | Effect |
|---|---|---|
| `POST /users` | `roleIds` (required, non-empty, unique, positive integers) | validated (404 for an unknown id) **before** anything is written; user + roles + audit in **one transaction**; the response includes `roles` |
| `PATCH /users/:id` | `roleIds` **optional** | **left out: no role is touched.** Given: the **complete** set the user should hold afterwards (non-empty, unique — an empty list is a 400). Only the **difference** is written, in the **same transaction** as the details: roles to add first (`addRolesToUser`), then each role to remove (`removeRoleFromUser`). The response includes `roles` |
| `POST /users/:id/roles` | `roleIds` | additive and idempotent (what User Details > Permissions uses) |
| `DELETE /users/:id/roles/:roleId` | — | one role, idempotent |

The single stale `roleId` and any `password` are a 400 on every route. **Every rule of the add and remove writes applies to `PATCH` unchanged** (it calls them): only a super administrator grants SUPER_ADMIN or touches
a SUPER_ADMIN's roles; the BUSINESS_ADMIN role and account are the business's; one scope per account; **nobody changes their own roles** (a set equal to the current one is allowed, it writes nothing); the
assignment boundary (an actor hands out only roles whose permissions it holds); a user keeps at least one role; the last and the initial SUPER_ADMIN cannot be demoted. A refusal rolls the **whole** edit back, the
profile save included. Adding before removing means a swap never leaves the user with fewer roles than the final set.

## 5. Web

* **Create User**: the roles table (`RoleMultiSelect`) picks one or more; the first picked is the primary.
* **Edit User** (`/system-admin/users/edit/:id`): the same picker with the user's **current roles ticked**; tick more, untick some, save. `roleIds` is sent **only if the roles were changed**. Unticking every role is
  refused; on one's own account the picker is read-only with a note.
* **Users list**: every role, in grant order, in the Roles column. **User Details > Permissions** still adds and removes roles one change at a time.

## 6. Verification (2026-11-25)

* API: `user.service.spec` (108), `user-role.service.spec`, `user-role-dto.spec`, `user-controller-http.spec` (41), `live-role-authorization.spec`, `jwt.strategy.spec`, `roles.guard.spec`,
  `role-permissions-iam-dual-path.spec` pass; **new**: `setRolesForUser` (9 cases over an in-memory database that models the transaction and the locks), `update — with roleIds` (11) and `create` returning roles
  through the real `UserRoleService`, the DTO rules for `roleIds` on update, and the HTTP contract of `PATCH`. `tsc --noEmit`: no error in a file of this work. `eslint`: clean.
* Web: `EditUserRoles.test` (7: current roles ticked, details-only save sends no `roleIds`, complete set sent, last role refused, own account read-only), `role-picker.util.test`, `nav-permission-map.test`
  (combined-roles sidebar) pass; `tsc` shows only the 39 existing errors, none in these files.
* **Not verified**: a real MySQL (locks and the unique key are modelled, not exercised), a running API, a browser. The jest run needs `--runInBand` and `NODE_OPTIONS=--max-old-space-size=6144` on this machine
  (parallel workers run out of memory compiling the user / IAM modules).
* Failing for reasons **outside** this work (specs that still describe an earlier rule of the SUPER_ADMIN / BUSINESS_ADMIN split and the platform scopes): `permission.guard.spec` (`@BusinessOnly`),
  `iam.service.spec` (SUPER_ADMIN's permitted set, 2), `user-list-search.spec` (hiding SUPER_ADMIN accounts, 2), and `bootstrap.service.spec` (does not compile: 13 arguments for 14).

## 7. Limitations and risks

* **Lost update**: `PATCH` with `roleIds` is "make it exactly this". An edit form opened before another administrator added a role will, if saved with roles changed, remove that role. The form sends `roleIds` only
  when the roles were edited, which narrows the window; a version check would close it and was not added.
* **No `assigned_by` / `assigned_at` columns** — the audit log holds who and when (§1). A column would be a migration (`DB_MIGRATIONS_RUN` defaults to true, so it would run on the next API start).
* **Different data scopes per role are not modelled**: there is no per-role data scope beyond platform vs business; "scope" here means that.
* A role whose assignment predates a soft-delete grants nothing and is skipped by every read; `RoleService.remove` refuses to delete a role a user still holds.
* A cross-scope change (a business user to a platform administrator) cannot be made in one `PATCH` — the intermediate state would mix scopes. Create the other account instead (PLATFORM_RBAC.md §6).
