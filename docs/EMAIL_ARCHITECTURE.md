# E-mail architecture — who owns what

> **Status (2026-11-24, final model).** Implemented in the API (`src/modules/email-template`) and the web app **in code and documentation only**: after the "no tests" instruction nothing was compiled, run or
> rendered, and the module's specs (`email-ownership.service.spec`, the e-mail controller specs) were **not updated** for the final model below. Read with [ROLE_RESPONSIBILITIES.md](ROLE_RESPONSIBILITIES.md),
> [EMAIL_EVENT_ASSIGNMENTS.md](EMAIL_EVENT_ASSIGNMENTS.md) (the event catalogue and the assignment table) and [INVITATIONS_AND_EMAIL_TEMPLATES.md](INVITATIONS_AND_EMAIL_TEMPLATES.md).

There is **one** mail system: one SMTP connection, one template store, one event catalogue, one dispatch path. Ownership only decides **who administers what is said through it**. Nothing was duplicated.
**The two sides are strictly separate — System Administration and Business Administration — and a permission alone never reaches across** (2026-11-25). The access of a request is the caller's permissions **masked by the administration
area the request works in** (`workingScope`, the same rule as Users, Roles and Policies): a SYSTEM_ADMIN works in the System area and reaches System e-mail only, a BUSINESS_ADMIN (or a business role) in the Business area and reaches Business
e-mail only, and the **SUPER_ADMIN — cross-scope — reaches the side of the area its request names** (`?scope=system|business`, System when none): in System Administration System templates and events only, in Business Administration
Business ones only, never both at once, although it holds both sets of permission codes. Only the SUPER_ADMIN can choose its area; for everyone else the request's scope is ignored. The e-mail branding (`/email-templates/settings`) is a
System Administration surface: refused in the Business area.
Business e-mail is sent through the one global SMTP connection. *(Updated 2026-11-25 for the three-level hierarchy; nothing in the e-mail module's ownership logic or catalogue was changed — see "Limits" below.)*

## Who owns what

| | PLATFORM side — SYSTEM_ADMIN (and the SUPER_ADMIN) | BUSINESS side — BUSINESS_ADMIN (and the SUPER_ADMIN) |
|---|---|---|
| SMTP connection, credentials, validation (`Platform → Mail server`: `GET /smtp-settings` `PLATFORM_CONFIG_VIEW`, save and test `PLATFORM_CONFIG_MANAGE` — platform permissions only a platform role holds; the password is never returned) | **owns** | never sees it, never sees a mail-server error |
| Global delivery defaults, e-mail branding (company name, logo, colours, footer) — `GET/PUT email-templates/settings` | **owns** (`EMAIL_PLATFORM_MANAGE`) | — |
| System / authentication / account / security templates and events (staff invitation, invitation resent / expired, account activated, password recovery) | **owns** | cannot see, edit, assign, preview or test (403) |
| Business templates and events — customer invitation (with and without security deposit), customer activation link (with and without deposit), approval overdue, approval escalated, and the reserved registration / billing / **service-agreement** / meter / field-operation / approval-request events | **no access** (403) | **owns** (`EMAIL_TEMPLATE_*`, `EMAIL_EVENT_*`) |
| Which business events exist (the supported events) | code (`email-events.ts`) | — (events are never created from a screen) |
| Notification preferences | — | per-user Settings → Notifications and the system switch, unchanged (business events and their templates are the BUSINESS_ADMIN's) |

### How ownership is decided

* **An event** carries its owner where it is defined: `owner: EMAIL_EVENT_OWNER.PLATFORM | BUSINESS` on its `EmailEventDefinition` (`email-events.ts`) — PLATFORM is the System side (the scope was named PLATFORM until 2026-11-25). A new event states it in one line.
  System: `STAFF_INVITED`, `INVITATION_RESENT`, `INVITATION_EXPIRED`, `ACCOUNT_ACTIVATED`, `PASSWORD_RECOVERY_REQUESTED`. Business: every other event (customer, workflow, billing, meters, field operations).
* **A template** belongs to exactly one side. A built-in one by the events that send it: it is System's when it is the default of, or assigned to, a System event; Business's when it is the default of, or assigned to, a business event (and no System
  event). A custom one by the **scope stamped on it when it was created** (`email_templates.scope`, SYSTEM or BUSINESS, written by `EmailTemplateScopeService` — the creator's area, never the request body's); an event that uses it still wins.
  A template that is neither (no event, no stamp) is **unclassified**: it is kept, but it is in neither side's list and neither side can open, edit or assign it (403) — there is no "open to either side" any more.
* **The column** is added by `src/migrations/1799400000000-AddEmailTemplateScope.ts` (applied to the LOCAL development database on 2026-11-26 — promote it with the release elsewhere; reversible; adds one nullable column and an index, touches no row). On a database it has not reached everything works: the built-in templates are classified by their
  events, a custom template is unclassified, and only **creating a NEW template** answers 503 naming the migration. At the first start after it, the API stamps the built-ins (`backfillBuiltIns`, idempotent, never overwrites a set scope).
  **Existing custom templates are never guessed** (on the local database the two test templates `ASCCAC` and `TEST` were classified SYSTEM from the only evidence there was: both were created, by the SUPER_ADMIN, before any Business e-mail route or permission existed — 2026-11-24): the read-only query `SELECT id, template_key, locale, name, updated_by FROM email_templates WHERE scope IS NULL AND is_system = 0` lists them; give one a scope on purpose with
  `UPDATE email_templates SET scope = 'BUSINESS' WHERE template_key = '<KEY>' AND scope IS NULL` (or `'SYSTEM'`), or leave it unclassified.
* The caller's access is read from the live permission set once per request (`EmailAccess`): `platform` ⇔ holds `EMAIL_PLATFORM_MANAGE` (the SYSTEM_ADMIN and the SUPER_ADMIN, through their system policies); `business` ⇔ holds any
  business e-mail code (the BUSINESS_ADMIN, the roles it delegates them to — and, since the three-level hierarchy, the SUPER_ADMIN, whose policy now holds every code but the approvals). A caller holding both is unbounded —
  **the SUPER_ADMIN is now that caller**; the SYSTEM_ADMIN and the BUSINESS_ADMIN are each bounded to their own side.

### Permissions (resource `EMAIL_TEMPLATE`, delegable — and `EMAIL_PLATFORM`, platform roles only)

| Code | Grants |
|---|---|
| `EMAIL_TEMPLATE_VIEW` | list / read the business templates, their versions, preview |
| `EMAIL_TEMPLATE_MANAGE` | create, edit, switch on / off, reset, restore a business template; send yourself a test |
| `EMAIL_EVENT_VIEW` | list the business events, a preview, the assignment history |
| `EMAIL_EVENT_ASSIGN` | choose the template a business event sends, switch an optional event on or off, send yourself an event test |
| `EMAIL_PLATFORM_MANAGE` | everything above for **platform** events and templates, the branding and the global defaults |

Every route names its business permission **or `EMAIL_PLATFORM_MANAGE`**, and the service then decides by the **owner** of the event or template **and by the request's area** (`EmailOwnershipService`): System Administration reaches the System events
and templates only; Business Administration the business ones only — also for the SUPER_ADMIN, which holds both codes but works in one area per request. There is no role gate and no break-glass. The BUSINESS_ADMIN holds the four
business codes through its catalogue-derived system policy; `EMAIL_PLATFORM_MANAGE` can be held by a platform role only (the SYSTEM_ADMIN and the SUPER_ADMIN do), and a SYSTEM_ADMIN holds no business code.

## The flow

1. **SUPER_ADMIN configures SMTP** once (host, port, TLS, account, from-address; test). It is the only connection.
2. **BUSINESS_ADMIN configures the business templates** in `/system-admin/email-templates` (the same studio as the platform's, with the platform parts left out: no branding, no system templates) and chooses which
   template each business event sends in the studio's *Event assignments* screen.
3. **A business event happens** — for example a customer's registration is approved → `CUSTOMER_INVITED` (or `CUSTOMER_DEPOSIT_INVITED` when a security deposit is raised; `CUSTOMER_ACTIVATION_LINK` when the invitation
   system does not handle the customer).
4. The raising service calls `EmailDispatchService.sendForEvent(code, values)` — it names the **event**, never a template key.
5. The dispatcher resolves the event's **assigned template** (the `email_event_bindings` row, else the event's built-in default), in the recipient's language, falling back to English and then to the shipped words.
6. The message is rendered (sanitised, escaped, branded) and **sent through the global SMTP connection**. A required value that is missing or blank means nothing is sent.
7. **Delivery is recorded** in the existing task-run log (`email:<purpose>`, with the event code and the outcome `sent` / `failed` / `skipped`; only the recipient's domain is kept), and assignment changes and test
   sends are written to the existing audit log (`email_event_bindings`, `email_templates`). The Event assignments screen shows the last day's sent / failed counts.

Billing events (`BILL_GENERATED`, `PAYMENT_RECEIPT`), the **service-agreement** events (`SERVICE_AGREEMENT_ACTIVATED`, `_SUSPENDED`, `_TERMINATED`; module `SERVICE_AGREEMENTS`) and the registration, meter and field-operation
events are **reserved contracts**: they have an owner (BUSINESS), a variable contract and a sample today but nothing raises them yet, so they cannot send and no template can be assigned. Adding an event is one registry entry.

## Protection of required values and validation

* A template may only use placeholders its event supplies (existing): saving, restoring or assigning one that does not is refused (400, naming the placeholder and the event). A preview or test tied to an event
  refuses the same.
* **New:** a **mandatory** event's required values — the link or reference its recipient needs (`invitationLink`, `recoveryLink`, `activationLink`, `signInLink`, `customerReference`, `depositAmount`) — **must stay in
  the message**. A template that drops one is refused when it is created, edited, restored or assigned, in every language of the template (`missingProtectedPlaceholders`, `email-event-binding.service.ts`). An
  optional event may be worded freely. The shipped templates all satisfy this (a unit spec checks every language of every mandatory event).
* Mandatory events cannot be switched off; reserved events cannot be assigned; the HTML sanitizer must be installed to save.
* A test e-mail goes to the signed-in administrator's **own** address only. **A mail-server error is shown to a platform-side administrator only (SYSTEM_ADMIN, SUPER_ADMIN)**; the BUSINESS_ADMIN gets "ask the platform administrator to check the e-mail (SMTP)
  configuration" — an SMTP error can name a host, a port or an account.

## Invitations — ownership and its one limit (reviewed 2026-11-25; code and documentation only)

**The agreed model, and what the code does — it matches, and nothing was changed to make it so:**

| Invitation | Event sent | Template | Owner of the event / template | SMTP |
|---|---|---|---|---|
| a **system administrator / platform administrator** invited (SYSTEM_ADMIN, another platform role) | `STAFF_INVITED` (first send), `INVITATION_RESENT` (a later send) | `STAFF_INVITATION` (the built-in default, or the one a platform administrator assigned) | **PLATFORM** | the one global connection, **platform-owned** |
| the **initial BUSINESS_ADMIN** invited (by the SUPER_ADMIN, from the Initial setup page) | the same | the same | **PLATFORM** | the same |
| an **additional BUSINESS_ADMIN** invited (by the SUPER_ADMIN, `POST /setup/business-admins`) | the same | the same | **PLATFORM** | the same |
| an **additional internal user** invited (by the business administrator) | the same | the same — the existing staff invitation template, **reused** | **PLATFORM** (the business administrator triggers the send; it neither sees nor edits the template) | the same |
| a **customer** invited | `CUSTOMER_INVITED` / `CUSTOMER_DEPOSIT_INVITED` | `CUSTOMER_INVITATION` / `CUSTOMER_DEPOSIT_INVITATION` | **BUSINESS** | the same |

Why this is how it works: `AccountInvitationService` names an event with `invitationEventCode({ deposit, isNew, staff })` — it takes **no account scope**, so every staff invitation is `STAFF_INVITED` whoever is invited
and whoever invites; the dispatcher then resolves that event's one assigned template. `STAFF_INVITED`, `INVITATION_RESENT`, `INVITATION_EXPIRED` and `ACCOUNT_ACTIVATED` are **platform-owned** (`owner: PLATFORM` in
`email-events.ts`) — a decision of the earlier model that this review **did not change**: no requirement in the six items conflicts with it. The SMTP connection, its credentials and its validation stay platform-owned
(`PLATFORM_CONFIG_*`); a business caller is never shown the mail server's own words — as of this review that includes the **delivery error of an invitation** (list, send, resend and cancel results): it reads one fixed
sentence (`DELIVERY_FAILED_FOR_BUSINESS`), exactly as a test e-mail does (`SMTP_ERROR_FOR_BUSINESS`). No event, template, permission code or service was added or duplicated; the spec
`account-invitation-scope.spec.ts` pins the set of invitation events and their owners.

**The one limit — the event architecture cannot make the three kinds of staff invitation differ.** An event is bound to **one** template, with no condition on the recipient's kind or scope, and the invitation module
sends the **same** event for all three. Therefore:

1. the system-administrator, initial / additional business-administrator and internal-user invitations **cannot have different wording or different templates**: any distinction would need a new event per kind — which the model
   forbids, and which would also be a second place to keep the same message — or a condition-aware event binding, which does not exist. **This limit is documented, not worked around: the ownership of `STAFF_INVITED` was deliberately
   not moved to make the invitation hierarchy easier — `STAFF_INVITED` stays the one event for every staff invitation, platform-owned, and is reused for internal-user invitations;**
2. the BUSINESS_ADMIN **cannot customise** the internal-user invitation e-mail (nor see it): it belongs to the platform, so a change a platform administrator makes to the staff invitation template changes all three at once;
3. the follow-up messages — `INVITATION_RESENT`, `INVITATION_EXPIRED`, `ACCOUNT_ACTIVATED` — are one event each, **shared by staff and customers** and platform-owned, so even a customer's follow-up comes from a platform
   template while the customer's *first* invitation is the business's;
4. the "e-mail is not configured" banner on the invitation screens reads **environment variables only** (`MailService.isConfigured()`, kept as it was by the earlier SMTP work), so an installation whose SMTP is stored
   only as the platform's database override can read "not configured" there although mail works (the check is configuration-only in any case: it never opens a connection);
5. a customer-side flow that is not an invitation (`CustomerService.issueActivationEmail`) still returns the mail server's error text to its staff caller — customers are outside the three invitation kinds and this review.

None of these is worked around, because every workaround would change ownership or add an event, template or permission code. If a distinction is ever required, the decision to take is a *second* staff invitation
event with its own owner — a deliberate, separate change.

## What the BUSINESS_ADMIN is shown

`GET email-events` returns the business events only, each offering the **business** templates only; `GET email-templates` returns the business templates only (and the unassigned ones); a platform template or event
answers **403** on every route (read, edit, activate, reset, versions, restore, assign, preview, test, history) for a business-only caller. Creating a template with a platform key is refused. A **platform-only** administrator
(SYSTEM_ADMIN) is shown the mirror image: the platform events and templates only, and a business event or template answers **403** ("the platform administrator has no access to business e-mail"). The **SUPER_ADMIN** holds both sides'
permissions and so is shown both.

## Routes

`email-templates`: `GET meta`, `GET/PUT settings` (platform), `POST preview`, `POST test-send`, `GET /`, `POST /`, `GET/PATCH :id`, `PATCH :id/active`, `POST :id/reset`, `GET :id/versions`,
`POST :id/versions/:versionId/restore`. `email-events`: `GET /`, `PUT :code/binding`, `POST :code/preview`, `POST :code/test-send`, `GET :code/history`. Unchanged paths and bodies; the only additions are `owner` on each
event in the list and the ownership checks.

## Web

* Platform console: `/platform/settings/email-templates` (SUPER_ADMIN, unchanged place and look).
* Business area: `/system-admin/email-templates` — `EmailTemplatesStudio scope="business"`; menu entry **E-mail Templates** under System Administration (sub-module `EMAIL_TEMPLATES`, seeded on the next start;
  visible with `EMAIL_TEMPLATE_VIEW`); route gate `EMAIL_TEMPLATE_VIEW` or `EMAIL_EVENT_VIEW`.
* Everything on the screen is gated by **permissions** (`useEmailAdminAccess`), not by role name: read-only roles see a disabled form; the branding entry exists only for the platform administrator.

## Migration status

**One:** `1799400000000-AddEmailTemplateScope` (above; applied to the local development database). The migration that creates the event-assignment table, `src/migrations-pending/1799100000000-AddEmailEventBindings.ts`, is **staged and not applied** (it belongs to the e-mail
event-assignment work and needs approval; it would run on the next start of a `--watch` API if moved into `src/migrations`). Until it is applied, events send their built-in template and **assigning a template to
an event answers 503 for everyone, the BUSINESS_ADMIN included**; editing templates works regardless. Nothing in this change depends on, edits or duplicates that migration — and **the API does not
depend on it either** (reviewed 2026-11-24: additive, idempotent, matches the entities; the task run log records every run without its three e-mail columns until it is applied — see
[EMAIL_EVENT_ASSIGNMENTS.md](EMAIL_EVENT_ASSIGNMENTS.md) §5).

## Limits

* The Arabic text added for the business studio reuses existing strings; no new Arabic text was written.
* Staff invitations are platform-owned (one template serves every staff invitation — platform administrators, the initial business administrator and internal users alike); the exact consequences are listed under
  "Invitations — ownership and its one limit" above and in [PLATFORM_RBAC.md](PLATFORM_RBAC.md) §13.
* No business-level notification recipient list exists; recipients are decided by the service raising each event.
