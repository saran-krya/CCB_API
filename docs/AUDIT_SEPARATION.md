# Audit separation — the platform trail and the Business Activity Audit

> **Status (2026-11-25, final three-level hierarchy).** Implemented in code and documentation only; nothing was compiled, run or tested, and the staged migration `1799200000000-AddRbacScopes` is **not applied** (see
> [PLATFORM_RBAC.md](PLATFORM_RBAC.md) §8). Companion: [ROLE_RESPONSIBILITIES.md](ROLE_RESPONSIBILITIES.md).
> **Who reads which trail (final):** the **SYSTEM_ADMIN** (and any platform role granted it) reads the **platform trail** only; the **BUSINESS_ADMIN** (and business roles granted it) the **Business Activity Audit** only; the **SUPER_ADMIN**
> — the cross-scope owner — holds both permissions (`PLATFORM_AUDIT_VIEW`/`_EXPORT` and `BUSINESS_AUDIT_VIEW`) and so reads **both** trails. The two routes, the split and the row classification below are unchanged — it is the *permission
> sets* that changed, and neither trail ever contains the other's rows.

## One table, two trails

`audit_logs` is append-only and written by every module. Nothing is ever rewritten or moved: the split is a **read-side filter** (`src/audit/audit-scope.ts`), part of the base query of every read — list, detail,
filter options, recent activity, export — so a filter, a search or an id lookup can never reach a row of the other trail (a row of the other trail is a 404, like one that does not exist).

| | Platform trail | Business Activity Audit |
|---|---|---|
| Route | `GET /audit-logs`, `GET /audit-logs/:id`, `GET /audit-logs/export` | `GET /business-audit-logs`, `GET /business-audit-logs/:id` (no export) |
| Permission | `PLATFORM_AUDIT_VIEW` (read), `PLATFORM_AUDIT_EXPORT` (export) — **platform** permissions | `BUSINESS_AUDIT_VIEW` — a **business** permission (the BUSINESS_ADMIN holds it and may delegate it, e.g. to an auditor role) |
| Read by | SYSTEM_ADMIN, SUPER_ADMIN and any platform role granted them (a Platform Auditor) | the BUSINESS_ADMIN, the SUPER_ADMIN and the business roles granted `BUSINESS_AUDIT_VIEW` — never a platform-only administrator (SYSTEM_ADMIN, Platform Auditor) |
| Holds | sign-ins, lock-outs and other security events, the first-launch setup, the global security policy, the mail server, branding, the module catalog, integration sources, the permission catalogue, platform administrators, platform roles and policies, and what a platform administrator changed in shared configuration | what the organisation's people did to customers, communities, properties, units, meters and readings, tariffs, billing, agreements, registrations, its own users, roles and policies, business e-mail and reading sources |
| Never holds | any business row | any platform row — no security event, setup, SMTP, platform administrator, platform role or policy |

## How a row is assigned to a trail

By its **module** (`audit_logs.module_name`), and for the modules both sides write, by **who or what the row is about**:

| Audience | Modules | Rule |
|---|---|---|
| PLATFORM | `security`, `setup`, `security_policy`, `smtp_settings`, `app_branding`, `module_catalog`, `integration_sources`, `actions` | platform trail only |
| BUSINESS | communities, properties, units, customers, registrations, cooling agreements, meters, readings, SFTP, field inspections, tariffs, billing cycles, bill runs, billing management, role inline policies, user inline policies, role permissions (and the retired `developments`, `phases`, `providers`) | business trail only |
| SUBJECT_USER | `users`, `user_roles` | `entity_id` is the account: platform trail when that account **holds a platform role**, business trail otherwise |
| SUBJECT_ROLE | `roles`, `role_policies` | `entity_id` is the role: platform trail for a **platform role**, business trail otherwise |
| SUBJECT_POLICY | `policies` | `entity_id` is the policy: platform trail for a **platform policy**, business trail otherwise |
| ACTOR | `attributes`, `lov`, `email_templates`, `email_event_bindings`, `reading_sources`, `account_invitations` | shared configuration: platform trail when the account that did it (`performed_by`) **holds a platform role**; business trail otherwise (a row with no account — the system — goes to the business trail) |

* A **platform role** is `SUPER_ADMIN` or `SYSTEM_ADMIN` (exact names) or, once the `rbac_scopes` table exists, a role recorded there; a **platform policy** is the system-managed `SUPER_ADMIN Policy` / `SYSTEM_ADMIN Policy` or one
  recorded there. Without the table the SQL names the two predefined roles and their policies alone (`:...auditPlatformRoles`, `:...auditPlatformPolicies`) and never mentions `rbac_scopes`, so every audit read still works on a
  database the staged migration has not reached.
* **The SUPER_ADMIN's own actions** are classified by the same rules: a row of a **business module** is in the business trail whoever wrote it; a row **about** an account / role / policy follows the *subject*; for the **shared (ACTOR)
  modules** the trail follows whether the account that did it holds a platform role — so what the SUPER_ADMIN changes in shared configuration (attributes, lookup values, e-mail templates, reading sources, invitations) lands in
  the **platform** trail even when it was done in its Business Administration. **Documented limit:** tagging an action with the scope it was made in would need a stored column on `audit_logs` (a migration), which this work does
  not add; the SUPER_ADMIN reads both trails, so nothing is hidden from it — but the BUSINESS_ADMIN does not see those particular rows in its trail.
* A **deleted** platform role / policy keeps its scope row, so the rows about it stay in the platform trail.
* **It fails closed**: a module nobody classified is in **neither** trail. `audit-scope.spec.ts` fails until a new module is classified — a module cannot silently appear in the wrong trail.

## Why the business administrator can read its own trail without reading the platform's

`BUSINESS_AUDIT_VIEW` is not in a platform-only role's allow-list (SYSTEM_ADMIN, Platform Auditor — the SUPER_ADMIN holds it because its permitted set is every code but the approvals) and no platform permission is in the BUSINESS_ADMIN's policy; the controllers are different routes with different permissions; and the business query
excludes every row that concerns a platform account, role or policy (`NOT EXISTS` on the same conditions the platform trail includes). The CSV export (it carries client addresses and user agents) exists on the
platform trail only.

## Frontend

`/system-admin/business-audit` (route rule `BUSINESS_AUDIT_VIEW`) and `/platform/audit/logs` (route rule `PLATFORM_AUDIT_VIEW`) share one viewer (`components/audit/AuditLogViewer.tsx`, `scope="business" | "platform"`);
each is requested only by a session holding the matching permission. A platform administrator's System Administration parent lists **System audit logs**; the Business Administration parent lists *Business Activity Audit* for whoever holds its permission —
the SUPER_ADMIN's sidebar lists both, each under its own top-level parent.
