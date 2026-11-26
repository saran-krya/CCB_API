# E-mail events and template assignments

Status: **implemented, migration staged (not applied)**. Written 2026-11-24. This extends the Email Templates module described in `INVITATIONS_AND_EMAIL_TEMPLATES.md`; read that first for the templates themselves (storage, sanitising, branding, versions).

## 1. What it is

Every e-mail the system sends is raised by a named **event** (`STAFF_INVITED`, `PASSWORD_RECOVERY_REQUESTED`, …). Events are defined **in code** — they describe a business moment and the values it can fill in. What an administrator controls, **in the database and on screen**, is *which template an event sends* and, for optional events, *whether it is on*. A workflow no longer picks a template; it says what happened:

```
workflow  →  EmailDispatchService.sendForEvent(eventCode, recipient, variables)
               ├─ catalogue        which event, which values it supplies (code)
               ├─ assignment       which template key it sends, on or off (table email_event_bindings)
               ├─ resolution       assigned + language → assigned + English → default + language → default + English
               ├─ rendering        branding, sanitising, placeholders, right-to-left (unchanged renderer)
               └─ MailService.send the one delivery path (unchanged) — records event code, template key, outcome
```

Nothing here is a second delivery mechanism: `MailService` still sends, `TemplateRenderer` still renders, `EmailTemplateService` still stores templates.

**Success case:** an administrator creates a custom template, assigns it to an event (Email templates > Event assignments, or "Assign to event" in the editor), previews and test-sends it, and the next time the workflow runs it sends that template in the recipient's language — with no change to the application.

## 2. The event catalogue (`src/modules/email-template/email-events.ts`)

Each event has: `code`, module, English label and description (the web application translates both by code), audience, `variables` (`name`, required or optional, description, a sample per language), `defaultTemplateKey`, `mandatory`, `reserved`, an optional notification-policy category, and the label its mail has always carried in the send log (`mailPurpose`, unchanged).

### Raised today (11) — each is assigned its own built-in template until an administrator changes it

| Event | Module | Default template | Mandatory | Values (✱ = required) |
|---|---|---|---|---|
| `STAFF_INVITED` | Accounts | `STAFF_INVITATION` | yes | firstName, lastName, email, invitedBy, invitationLink✱, expiryTime |
| `CUSTOMER_INVITED` | Accounts | `CUSTOMER_INVITATION` | yes | same as staff |
| `CUSTOMER_DEPOSIT_INVITED` | Accounts | `CUSTOMER_DEPOSIT_INVITATION` | yes | invitation values + customerReference✱, depositAmount✱ |
| `INVITATION_RESENT` | Accounts | `INVITATION_RESENT` | yes | invitation values |
| `INVITATION_EXPIRED` | Accounts | `INVITATION_EXPIRED` | no | firstName, lastName, email, invitedBy |
| `ACCOUNT_ACTIVATED` | Accounts | `ACCOUNT_ACTIVATED` | no | firstName, lastName, email, invitedBy, signInLink✱ |
| `PASSWORD_RECOVERY_REQUESTED` | Security | `PASSWORD_RECOVERY` | yes | firstName, email, recoveryLink✱, expiryTime |
| `CUSTOMER_ACTIVATION_LINK` | Customers | `CUSTOMER_ACTIVATION` | yes | customerName, customerReference, activationLink✱, expiryTime |
| `CUSTOMER_DEPOSIT_PAYMENT_LINK` | Customers | `CUSTOMER_SECURITY_DEPOSIT` | yes | customerName, customerReference✱, depositAmount✱, activationLink✱, expiryTime |
| `WORKFLOW_SLA_BREACHED` | Approvals | `WORKFLOW_SLA_BREACH` | no | workflowTypeLabel✱, businessObjectId✱, levelNumber✱, slaDueTime✱ |
| `WORKFLOW_ESCALATED` | Approvals | `WORKFLOW_ESCALATION` | no | workflowTypeLabel✱, businessObjectId✱, fromLevel✱, toLevel✱, newSlaDueTime✱ |

`companyName` and `buttonColor` are the branding's: every event can use them, and they are always filled by the branding, never by the caller.

### Reserved (8) — a contract only

`REGISTRATION_SUBMITTED`, `REGISTRATION_REJECTED`, `BILL_GENERATED`, `PAYMENT_RECEIPT`, `METER_READING_ANOMALY`, `MISSING_DTU`, `FIELD_INSPECTION_REQUESTED`, `APPROVAL_REQUESTED`. Nothing raises them. `sendForEvent` on one **never sends** (it records a skip), the screen shows them as "Reserved", and no template can be assigned. Their value lists name placeholders that do not exist yet; they become supported placeholders when an event is switched on in a later release.

### Mandatory and optional

A **mandatory** event cannot be switched off — an invitation, a password reset or an activation link that silently never arrives would lock people out. The service forces it on, ignores a stored `is_enabled = 0`, and the API refuses to store one. An **optional** event can be switched off; `sendForEvent` then skips, records the reason and returns `skipped`.

The staff approval notices (`WORKFLOW_SLA_BREACHED`, `WORKFLOW_ESCALATED`) keep their **notification policy** (the system switch and each approver's own preference, `NotificationPolicyService`). Customer and transactional events have no policy and cannot be blocked by a staff preference.

## 3. Dispatch and resolution (`EmailDispatchService`)

`sendForEvent(eventCode, { to, locale?, userId? }, variables, { policyChecked? })` **never throws** — a caller's business action (an approval, a registration) must not fail because an e-mail could not be sent. It returns `{ sent, skipped?, error?, eventCode, templateKey? }`.

1. Unknown event → failure. Reserved event → skip (recorded).
2. Recipient with no usable address → failure, nothing sent.
3. Required value missing or blank → **fails safely** (nothing is sent, the failure names the value). An optional value that is missing renders blank and is logged as a warning.
4. Optional event switched off → skip, reason recorded.
5. Staff event with a notification policy → the policy is asked (unless the scheduler already did, `policyChecked`).
6. Template resolution, first usable wins: **assigned + recipient's language → assigned + English → event default + recipient's language → event default + English → clear failure.** A candidate is skipped when it is inactive, missing, or uses a value the event does not supply (it would go out with a blank). The pure function is `resolveTemplateChain` (`email-template-resolution.ts`); dispatch, preview, test-send and the admin list all use it, so what the screen shows is what is sent.
7. Branding is applied, `MailService.send` delivers, and the **task run log** records the event code, the template key and the outcome (`sent` / `failed` / `skipped`). Failures and skips that happen before the mail service is reached are recorded by dispatch itself.

Existing senders now go through it: password recovery, staff/customer invitations (send, resend, expiry, activation), the customer activation links (with and without a deposit) and the workflow SLA/escalation notices. Their wording, subjects, recipients, locale handling and audit/log behaviour are unchanged.

### The four messages that used to be built in code

Customer activation, customer activation with Security Deposit, approval overdue and approval escalated were fixed strings in `src/mail/templates/`. They are now **stored system templates in English and Arabic** (`CUSTOMER_ACTIVATION`, `CUSTOMER_SECURITY_DEPOSIT`, `WORKFLOW_SLA_BREACH`, `WORKFLOW_ESCALATION`): branded like every other message, right to left in Arabic, editable and versioned like the rest. The English sentences are the old ones word for word (guarded by `template-renderer.spec.ts`); the Arabic was written for this release and **has not been reviewed by a native speaker**. The old files (and the unused `MailService.sendTemplate`) were removed; the SMTP *Send test e-mail* is a plain non-event message and stays as it was.

## 4. Assignments (`email_event_bindings`)

One row per event: `event_code` (unique), `template_key`, `is_enabled`, `updated_by`, timestamps. The template is bound **by key**, not by id or version, so editing or restoring a template changes what the event sends without touching the assignment. Any template can be assigned — built-in or custom — if it is compatible.

* **Compatibility** — a template may use only the values its event supplies (plus the branding's). Assigning an incompatible template is refused with a message naming each value and event. The same check runs when a template that is *assigned to* (or is the built-in default of) an event is created, edited or restored, so a change can never break a running workflow; preview and test-send use the event's own samples and the same rule. A template shared by several events must suit all of them.
* **Writes** are one transaction under a row lock, audited (`email_event_bindings` / `EMAIL_EVENT_BINDING_CHANGED`, with before and after, never any recipient data) and retried once on a duplicate-key race between two administrators or two API instances.
* **Cache** — the table is read at most once per 20 seconds per instance; a write invalidates the writing instance at once, and the others pick it up within the time to live. If the read fails the last good copy is used. Several API instances are safe: nothing relies on in-process state beyond that cache.
* **Table absent** — until the migration has run (or `synchronize` created it in development) every event uses its built-in default, enabled; reads work, and assigning answers `503` naming the migration. The web screen says so in a banner.
* **First start** — the service writes the missing identity rows (each event → its default template) without overwriting anything.

## 5. Migration — `1799100000000-AddEmailEventBindings` (NOT applied)

The file is staged at `src/migrations-pending/1799100000000-AddEmailEventBindings.ts`, which the migration loader does not read (it reads only `src/migrations/*`), so it is inert. It:

* creates `email_event_bindings` and seeds the eleven identity rows (`INSERT IGNORE`, so a re-run never overwrites an assignment);
* adds nullable `event_code varchar(80)`, `template_key varchar(60)`, `outcome varchar(20)` and the index `IDX_task_run_logs_event_code_started_at` to `task_run_logs` (skipped if that table does not exist);
* is idempotent (every step checks first). `down()` refuses to drop anything that holds data (a binding someone changed, or log rows with event data).

**Nothing has been run against any shared or production database.** To apply it on an environment, after a backup:

1. Move the file: `move "src\migrations-pending\1799100000000-AddEmailEventBindings.ts" "src\migrations\"`.
2. Start the API (with `DB_MIGRATIONS_RUN` on, the default) **or** run `npm run migration:run` with the migration account.
3. Open Email templates > Event assignments as SUPER_ADMIN: all eleven events show their built-in template.

Deploy order does not matter: an API without the table keeps sending built-in templates; a web build without the API feature shows no *Event assignments* entry (the events route answers 404).

### Review of the migration (2026-11-24, by reading — nothing was run)

* **Safe to apply, additive only.** It creates one table, seeds eleven rows with `INSERT IGNORE`, and adds three nullable columns and one index to `task_run_logs`. No existing row is changed; no column is dropped or retyped; no foreign key.
* **Idempotent.** Every step checks first (`hasTable`, `hasColumn`, the index in `information_schema`); a second run — or a run on a development database where `synchronize` and the API's first start already created everything (the state recorded above) — finds nothing to do and only records itself in `migrations`.
* **Ordering.** Its timestamp (`1799100000000`) is newer than the last migration in `src/migrations` (`1799010000000`), so TypeORM accepts it on every database that has run the others (an older TypeORM refused an older timestamp; the installed 0.3.31 no longer checks, but a newer timestamp keeps the order natural).
* **Matches the code.** `email_event_bindings` equals the `EmailEventBinding` entity column for column (`event_code varchar(80)` unique, `template_key varchar(60)`, `is_enabled tinyint default 1`, `updated_by int null`, `created_at` / `updated_at datetime(6)`); the three `task_run_logs` columns equal the `TaskRunLog` entity's. Engine and character set follow every other table.
* **Reversible without loss.** `down()` refuses to drop the table while an administrator has changed an assignment, and refuses to drop the log columns while any row holds a value.
* **Specs.** `add-email-event-bindings.migration.spec.ts` drives `up()` / `down()` against a fake query runner (no database) and finds the file in either folder.

### The API does not depend on it

* `email_event_bindings` absent → every event sends its built-in template, enabled; reads work; saving an assignment answers `503` naming the migration (unchanged, §4).
* `task_run_logs` without the three columns → **no run is lost and no screen breaks.** `TaskRunLogService` falls back, on the first "unknown column", to writing the row through an explicit column list (the e-mail event code, template key and outcome are simply not stored), logs the situation once, and tries the columns again every five minutes — so applying the migration takes effect without a restart. The Background Jobs list never selects the three columns (`TaskRunLogQueryService` reads an explicit column list), and the Event assignments counts say `statsAvailable: false` until they exist.
* So the migration is **required only to turn on** assigning a template to an event and the per-event counts — never to start, deploy or run the API.

### Why it is still staged

Moving the file into `src/migrations` is the only step left, and it is deliberately not taken here: any API start with `DB_MIGRATIONS_RUN` on (the default) — including a `nest start --watch` that reloads — would then run it against whatever database it points at. Promote it when you choose to, on a database you have backed up, with the three steps above.

**State of the local development database (`ccb`)** on 2026-11-24, read only: the table `email_event_bindings` (11 identity rows, none changed by an administrator), the three `task_run_logs` columns and the index **already exist**. The running API created them with development `synchronize` and its own first-start seeding, **not** through this migration — `migrations` still ends at `1799010000000`. The migration is therefore still pending there and, being idempotent, will find everything in place when it is applied. The four new templates (eight rows) were written by the same first start.

## 6. API (all `SUPER_ADMIN`, audited, no recipient data in any response)

| Route | Purpose |
|---|---|
| `GET /email-events` | Every event with its assignment, what each language would send now, the compatible templates, and the last 24 hours' counts. Also `assignmentsAvailable` and `statsAvailable` so the screen can say what is missing. |
| `PUT /email-events/:code/binding` | `{ templateKey?, isEnabled? }`. Validates the key exists and is compatible; refuses a reserved event and switching a mandatory event off. |
| `POST /email-events/:code/preview` | `{ locale, templateKey? }` — renders the real e-mail from the event's sample values (optionally a template that is not assigned yet). Nothing is sent or saved. 30 a minute. |
| `POST /email-events/:code/test-send` | The same message to the **signed-in administrator's own address only** (`[Test]` prefix, address masked in the answer). 5 a minute. Not counted in the event's figures. |
| `GET /email-events/:code/history` | The assignment changes of that event, newest first. |

`POST /email-templates/preview` and `/test-send` accept an optional `eventCode`, so the editor can preview a template as the event that sends it.

## 7. Screens (CCB_Web, `/platform/settings/email-templates`)

* **Page layout** — the header has a **Settings** menu (*Event assignments* and *Email branding*) and **+ New template**. The left card holds a search (press `/` to jump to it), the **All · System · Custom** tabs with their counts, and the messages under collapsible headings (icon, name, count); each message shows its state and *Used by N event(s)* or when it was last edited. The status filter of the earlier rail was replaced by those tabs.
* **Event assignments** (`?template=events`, opened from the Settings menu): events grouped by module in the shared `DataTable`; per event its description, audience, a **template selector listing only compatible templates** (with a hint where a language has no active version), an *Enabled* switch (locked, with a tooltip, for mandatory events), the last 24 hours (sent / failed), and *Preview*, *Send test* and *History*. Rows say when something is wrong: **No template** (some language would not be sent), **Fallback** (another template is sent in some language), **Off**, **Reserved**. Search, module and state filters; loading, empty, error and "not available on this server" states; English and Arabic, right to left, light and dark.
* **Template editor** — *Used by* chips (the events that send this template), **Assign to event**, a warning when several events share the template, a preview-as-event selector, only the values the using events supply are offered, the preview and test e-mail use the event's samples, and **Save is blocked** (naming the event and the value) when a change would break an event. The *Enabled* switch now also appears for a custom template that an event sends, and such a template is no longer a "Draft".
* **Password Recovery** appears in the template list under *Account*; the button the toolbar inserts links to the value of the message's own event (`{{recoveryLink}}` for a password reset, never `{{invitationLink}}`).

## 8. Tests

API: `email-events.spec.ts`, `email-template-resolution.spec.ts`, `email-dispatch.service.spec.ts`, `email-event-binding.service.spec.ts`, `email-event-admin.service.spec.ts`, `email-event-controller-permission.spec.ts`, `email-template.service.events.spec.ts`, `add-email-event-bindings.migration.spec.ts`, `mail/mail.service.events.spec.ts`, `task-run-log/task-run-log.service.events.spec.ts`, `account-invitation/account-invitation.events.spec.ts`, `customer/customer-activation-email.spec.ts`, `workflow/workflow-sla-notices.spec.ts`, plus the updated `password-recovery.service.spec.ts`, `account-invitation.service.spec.ts` and `template-renderer.spec.ts`.
Web: `lib/utils/email-event.util.test.ts`, `lib/utils/email-template.util.test.ts`.

## 9. Not covered / decisions left

* The eight reserved events have no trigger and no template; wiring each is a separate piece of work (it needs the business event, its values as real placeholders, and a built-in template).
* The Arabic wording of the four new templates and of the event labels and descriptions has not been reviewed by a native speaker.
* Assignments are global (one per event). There is no per-community or per-customer override, by design.
* The history shows administrators' changes, not individual deliveries. Each delivery is recorded in the task run log with its event code, template key and outcome (`task_run_logs`), and the Event assignments table counts them; the Background Jobs screen does not display those three fields yet.
