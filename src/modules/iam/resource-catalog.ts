import { ACTION_CODES } from '../../common/constants/action-codes.constants'

/**
 * The reviewed, final Resource-to-Action mapping — every code in `bootstrap/seed-data.ts`'s ACTIONS
 * array maps to exactly one Resource below, EXCEPT one deliberately nav-visibility-only code
 * (VIEW_RESOURCE — see its own comment in seed-data.ts) which intentionally has no Resource mapping:
 * the system permission catalogue (`GET iam/resources`) belongs to System Administration — IamService.findAllResources refuses a business administrator (docs/PLATFORM_RBAC.md), independent
 * of whether a role holds this code. (The four POLICY codes were nav-only too until the BUSINESS_ADMIN
 * took over business role permissions — see the POLICY resource.) Every
 * other action is unambiguous and mapped — the mapping follows each action's existing `screenCode`
 * directly, collapsing the handful of confirmed duplicate-code screen
 * pairs (Meter Information/Inventory, Tariff Config/Approval, Billing Cycle/Approval, Registration
 * Requests/Approval) onto one Resource each, since those pairs were already established (via the
 * RBAC security assessment) to be two OR'd codes for the exact same underlying capability — the IAM
 * model's single-Resource, multi-action-code statement is a more faithful representation of that
 * than two parallel codes ever was.
 *
 * PERMISSION CONSOLIDATION (post-96-code count): within that same "two codes, one real capability"
 * pattern, 11 further codes were confirmed — via @Permission(...) decorator co-occurrence across
 * every controller, plus seed-data.ts's own descriptions explicitly calling them "an alternate to
 * X, the same underlying action" — to be the Tariff Config/Approval, Billing Cycle/Approval and
 * Registration Requests/Approval screen pairs' OWN View/Approve/Reject duplicates, never
 * independently meaningful. They were folded onto one surviving code each (see
 * 1792800000000-ConsolidateDuplicateActionCodes.ts for the exact before/after map, the data
 * migration, and the `isActive: false` retirement) — originally VIEW_USER → USER_OVERVIEW, LATER
 * corrected the other way (see 1792900000000-RenameUserOverviewToViewUser.ts): USER_OVERVIEW →
 * VIEW_USER, since USER_OVERVIEW was itself a tab-named survivor ("Overview" names a screen, not
 * the Users resource's View capability) — the two rows were swapped rather than renamed in place
 * (actions.code has the same unique index as actions.name), so the net, current state is VIEW_USER
 * active / USER_OVERVIEW retired, with every policy_statements reference migrated accordingly;
 * TARIFF_APPROVAL_VIEW and TARIFF_APPROVAL_QUEUE → TARIFF_VIEW; TARIFF_APPROVAL_APPROVE → TARIFF_APPROVE;
 * TARIFF_APPROVAL_REJECT → TARIFF_REJECT; BILLING_CYCLE_APPROVAL_VIEW → VIEW_BILLING_CYCLE;
 * BILLING_CYCLE_APPROVAL_APPROVE → BILLING_CYCLE_APPROVE; BILLING_CYCLE_APPROVAL_REJECT →
 * BILLING_CYCLE_REJECT; REGISTRATION_APPROVAL_VIEW → VIEW_REGISTRATION_REQUESTS;
 * REGISTRATION_APPROVAL_APPROVE → APPROVE_REGISTRATION_REQUEST; REGISTRATION_APPROVAL_REJECT →
 * REJECT_REGISTRATION_REQUEST. Retired codes are REMOVED from the arrays below (not merely marked
 * inactive here) so a fresh install never creates them and no new/edited Policy can ever select them
 * again. Each surviving code's stored Action.name is UNCHANGED (still its original, fully-descriptive
 * value, e.g. "View Tariff Detail") — `actions.name` has a DB-level unique index, confirmed the hard
 * way when an earlier draft of this migration tried renaming every survivor to a shared bare
 * "View"/"Approve"/"Reject" and failed outright. The simplified bare-verb labels the Policy editor
 * actually displays live purely in CCB_WEB (components/role/actionDisplayLabels.ts), a presentation
 * lookup keyed by these same 13 codes, never written back to the database.
 *
 * BROADER AUDIT (confirming the model is resource-based, not tab-based, beyond just these 11):
 * every OTHER action in every OTHER Resource below was checked — via the same @Permission(...)
 * decorator inspection, plus this codebase's own extensive PRIOR history of tab-consolidation work
 * for Billing Readiness/Bill Run (6 separate past migrations: CollapseBillingReadinessTabScreens,
 * RemoveBillingReadinessPropertyView, MoveRunBillingToBillingReadiness, and others — BILLING_READINESS_VIEW
 * is already "the single permission for the entire sub-module," merged from several prior
 * screen-level codes; BILL_RUN_VIEW stays separate because Bill Run Register and Billing Readiness
 * are genuinely different screens/capabilities, not a tab split of the same one) — and found no
 * further same-capability duplicates. (The Community / Property / Unit EDIT, DELETE and status codes were retired on 2026-11-23 —
 * those entities are read-only synced master data; see migration 1799010000000.) Status-style actions elsewhere stay separate,
 * by design — a sensitive capability kept apart from ordinary field edits, same pattern as
 * Approve/Reject being kept apart from View. METER_MAPPING is a deliberately narrower permission
 * carved out of METER_INVENTORY_EDIT (service-enforced: holding only METER_MAPPING can change which
 * unit a sub meter is mapped to, nothing else) — a real, enforced field-level boundary, not a UI
 * artifact. Genuinely distinct business permissions on the SAME resource (e.g. TARIFF_SUBMIT/
 * DEACTIVATE/REACTIVATE/DEPRECATE/NEW_VERSION, BILLING_CYCLE_RESUBMIT/EXPORT,
 * REGISTRATION_APPROVAL_DEPOSIT_MANAGE, LOV_MODULE_ASSIGN) were left untouched — none were ever
 * OR'd with anything as an "alternate code," each is its own capability, and must stay individually
 * grantable/revocable.
 *
 * DEAD CODE RETIREMENT (RBAC cleanup audit, 1793100000000-RetireDeadActionCodes.ts): a further,
 * separate check — not for same-capability duplicates but for codes with NO real capability behind
 * them at all — found CREATE_ATTRIBUTE/DELETE_ATTRIBUTE (attribute.controller.ts never had a
 * create/delete route or service method on either side) and EXPORT_BILLING_CYCLE (billing-cycle.
 * controller.ts never had an export route either, correcting this comment's own earlier "left
 * untouched as a distinct capability" claim above — it was never actually wired to anything).
 * Retired the same way as the 11 consolidated codes above (isActive: false, removed from these
 * arrays, stripped from any policy_statements that held them) since there is no survivor to fold
 * onto. Separately, METER_EXPORT (METER resource, below) was found to be a live, seeded, policy-
 * attachable code that gates NOTHING — meters/master-meters/export and /sub-meters/export only ever
 * checked METER_VIEW/METER_INVENTORY_EXPORT — so it was wired into both routes instead of retired
 * (a real capability with a missing guard, not dead weight).
 *
 * Resources are seeded idempotently via `ensureResourceCatalog` (IamService), the same pattern
 * ActionsService.ensureCriticalDefaults already uses for Actions — safe to re-run on every boot,
 * self-healing if a row's name/displayOrder drifts from this source of truth.
 *
 * `parentResourceCode` is display-grouping ONLY (see Resource entity's own doc comment) — METER
 * is METER_INVENTORY's parent purely so the Policy editor's resource picker can show them nested;
 * it has no effect on what a statement referencing METER_INVENTORY actually grants.
 */
export interface SeedResource {
  code: string;
  name: string;
  description?: string;
  parentResourceCode?: string;
  displayOrder: number;
  /** Every Action code from seed-data.ts's ACTIONS array that this Resource covers. */
  actionCodes: string[];
}

export const RESOURCES: SeedResource[] = [
  {
    code: 'USER',
    name: 'Users',
    description: 'Staff user accounts',
    displayOrder: 1,
    // VIEW_USER is the live "View" capability (confirmed via 1792900000000-RenameUserOverviewToViewUser.ts —
    // USER_OVERVIEW, which had been the surviving code since it was the one actually wired to real
    // routes, was itself a tab-named code ("Overview" names a screen, not a capability); the two rows
    // were swapped so the Resource's common View permission is properly named after what it does).
    // RESET_USER_PASSWORD is the "Manage sign-in access" dialog's permission — deliberately a sibling
    // of EDIT_USER here, not a child of it, since the Policy model has no concept of parent/child
    // grants within one Resource; parentActionCode in seed-data.ts only affects seeding ORDER, not
    // this Resource-level grouping.
    actionCodes: [ACTION_CODES.VIEW_USER, ACTION_CODES.CREATE_USER, ACTION_CODES.EDIT_USER, ACTION_CODES.DELETE_USER, ACTION_CODES.RESET_USER_PASSWORD],
  },
  {
    code: 'ROLE',
    name: 'Roles',
    // COMMON (administration-permissions.ts): one set of codes for the Roles of BOTH administration areas. Which roles a request reaches is decided by the administrator's own scope (System
    // administrator: the System roles; Business administrator: the Business roles; SUPER_ADMIN: both), never by the code — a role holds these only through a policy of its own scope.
    description: 'Role definitions and their attached policies — the roles of the administration area the holder works in (System or Business)',
    displayOrder: 2,
    actionCodes: [ACTION_CODES.VIEW_ROLE, ACTION_CODES.CREATE_ROLE, ACTION_CODES.EDIT_ROLE, ACTION_CODES.DELETE_ROLE],
  },
  {
    // The Policies that give roles their permissions — COMMON (administration-permissions.ts): the same codes serve System and Business administration, and the actor's own scope decides which
    // policies a request reaches. A holder may author and attach a policy only within the permissions it holds itself (PolicyAccessService, AssignmentBoundaryService) and never touch a
    // system-managed policy or a protected administrator role (SUPER_ADMIN / SYSTEM_ADMIN / BUSINESS_ADMIN).
    code: 'POLICY',
    name: 'Policies',
    description: 'Create, edit and delete policies and attach them to roles of the same administration area (System or Business) — only within the permissions the author holds',
    displayOrder: 27,
    actionCodes: [ACTION_CODES.VIEW_POLICY, ACTION_CODES.CREATE_POLICY, ACTION_CODES.EDIT_POLICY, ACTION_CODES.DELETE_POLICY],
  },
  {
    code: 'ATTRIBUTE',
    name: 'System Attributes',
    description: 'Global and scoped configuration attributes',
    displayOrder: 3,
    // CREATE_ATTRIBUTE/DELETE_ATTRIBUTE retired — no create/delete route or service method ever
    // existed (RBAC cleanup audit); see 1793100000000-RetireDeadActionCodes.ts.
    actionCodes: [ACTION_CODES.VIEW_ATTRIBUTE, ACTION_CODES.EDIT_ATTRIBUTE],
  },
  {
    code: 'TARIFF',
    name: 'Tariffs',
    description: 'Tariff configuration and Finance approval',
    displayOrder: 4,
    // TARIFF_APPROVAL_VIEW/QUEUE folded into TARIFF_VIEW; TARIFF_APPROVAL_APPROVE into TARIFF_APPROVE;
    // TARIFF_APPROVAL_REJECT into TARIFF_REJECT (confirmed OR'd duplicates of the same capability).
    actionCodes: [
      ACTION_CODES.TARIFF_CREATE, ACTION_CODES.TARIFF_SUBMIT, ACTION_CODES.TARIFF_EDIT, ACTION_CODES.TARIFF_DEACTIVATE, ACTION_CODES.TARIFF_REACTIVATE,
      ACTION_CODES.TARIFF_DEPRECATE, ACTION_CODES.TARIFF_NEW_VERSION, ACTION_CODES.TARIFF_VIEW, ACTION_CODES.TARIFF_APPROVE, ACTION_CODES.TARIFF_REJECT,
    ],
  },
  {
    code: 'WORKFLOW',
    name: 'Approval Workflows',
    description: 'Multi-level approval chain configuration (Tariff, Billing Cycle, Bill Run)',
    displayOrder: 5,
    actionCodes: [ACTION_CODES.WORKFLOW_VIEW, ACTION_CODES.WORKFLOW_MANAGE_APPROVERS],
  },
  {
    code: 'BILLING_CYCLE',
    name: 'Billing Cycles',
    description: 'Billing cycle configuration and Finance approval',
    displayOrder: 6,
    // BILLING_CYCLE_APPROVAL_VIEW/APPROVE/REJECT folded into VIEW_BILLING_CYCLE/BILLING_CYCLE_APPROVE/
    // BILLING_CYCLE_REJECT respectively (confirmed OR'd duplicates of the same capability).
    // EXPORT_BILLING_CYCLE retired — no export route or service method ever existed (RBAC cleanup
    // audit); see 1793100000000-RetireDeadActionCodes.ts.
    actionCodes: [
      ACTION_CODES.CREATE_BILLING_CYCLE, ACTION_CODES.BILLING_CYCLE_RESUBMIT, ACTION_CODES.BILLING_CYCLE_NEW_VERSION,
      ACTION_CODES.BILLING_CYCLE_DEPRECATE, ACTION_CODES.VIEW_BILLING_CYCLE, ACTION_CODES.BILLING_CYCLE_APPROVE,
      ACTION_CODES.BILLING_CYCLE_REJECT,
    ],
  },
  {
    code: 'BILL_RUN',
    // Confirmed via the Policy editor/sidebar mismatch audit: this ONE resource backs TWO distinct
    // sidebar screens under two different modules — Billing Management's "Bill Run Register"
    // (BILL_RUN_VIEW/SUBMIT/APPROVE) and Meter Management's "Billing Readiness"
    // (BILLING_READINESS_VIEW) — so "Bill Runs" alone left admins unable to find the resource that
    // actually grants the Billing Readiness screen. Renamed to name both; the underlying code/
    // actionCodes are unchanged, each individually still gated by its own existing action.
    name: 'Bill Runs & Billing Readiness',
    description: 'Bill run submission, review, and approval — also covers the Billing Readiness screen\'s own view action (BILLING_READINESS_VIEW)',
    displayOrder: 7,
    actionCodes: [
      ACTION_CODES.BILL_RUN_VIEW, ACTION_CODES.BILL_RUN_APPROVE, ACTION_CODES.BILL_RUN_SUBMIT, ACTION_CODES.BILLING_READINESS_VIEW,
      // BILL_RUN_HISTORICAL_SUBMIT/APPROVE: confirmed live in the database (isActive, 4 real role
      // grants: SUPER_ADMIN, CUSTOMER_SERVICE_EXECUTIVE, FINANCE, Cheif_Officer) but NOT present in
      // seed-data.ts's ACTIONS array and NOT referenced by any @Permission decorator anywhere in the
      // codebase — pre-provisioned grants for the "Historical / Missed Billing Cycle" feature that
      // was explicitly scoped as design-only (audit + plan, no implementation) earlier in this
      // project's history. Included here under BILL_RUN (the natural resource for a historical
      // variant of bill-run submit/approve) specifically to PRESERVE these roles' existing grants
      // through the migration (dropping them would violate the "preserve exact effective
      // permissions" requirement) — not because the underlying feature is confirmed built. If/when
      // the historical billing feature is actually implemented, its real routes should be
      // @Permission-decorated with these exact codes rather than inventing new ones.
      ACTION_CODES.BILL_RUN_HISTORICAL_SUBMIT, ACTION_CODES.BILL_RUN_HISTORICAL_APPROVE,
    ],
  },
  {
    code: 'COMMUNITY',
    name: 'Communities',
    displayOrder: 8,
    actionCodes: [ACTION_CODES.VIEW_COMMUNITY, ACTION_CODES.CREATE_COMMUNITY, ACTION_CODES.IMPORT_COMMUNITY],
  },
  {
    code: 'PROPERTY',
    name: 'Properties',
    displayOrder: 9,
    actionCodes: [ACTION_CODES.VIEW_PROPERTY, ACTION_CODES.CREATE_PROPERTY, ACTION_CODES.IMPORT_PROPERTY],
  },
  {
    code: 'UNIT',
    name: 'Units',
    displayOrder: 10,
    actionCodes: [ACTION_CODES.VIEW_UNIT, ACTION_CODES.CREATE_UNIT, ACTION_CODES.IMPORT_UNIT, ACTION_CODES.UNIT_MOVE_IN, ACTION_CODES.UNIT_MOVE_OUT],
  },
  {
    code: 'CUSTOMER',
    name: 'Customers',
    displayOrder: 11,
    actionCodes: [ACTION_CODES.VIEW_CUSTOMER, ACTION_CODES.CREATE_CUSTOMER, ACTION_CODES.EDIT_CUSTOMER, ACTION_CODES.DELETE_CUSTOMER],
  },
  {
    code: 'REGISTRATION_REQUEST',
    name: 'Registration Requests',
    description: 'Registration request lifecycle and approval, including deposit management',
    displayOrder: 12,
    // REGISTRATION_APPROVAL_VIEW/APPROVE/REJECT folded into VIEW_REGISTRATION_REQUESTS/
    // APPROVE_REGISTRATION_REQUEST/REJECT_REGISTRATION_REQUEST (confirmed OR'd duplicates of the
    // same capability). REGISTRATION_APPROVAL_DEPOSIT_MANAGE is NOT a duplicate — it's a distinct,
    // narrower capability already OR'd *alongside* (not instead of) EDIT_REGISTRATION_REQUEST, kept.
    actionCodes: [
      ACTION_CODES.VIEW_REGISTRATION_REQUESTS, ACTION_CODES.CREATE_REGISTRATION_REQUEST, ACTION_CODES.EDIT_REGISTRATION_REQUEST,
      ACTION_CODES.APPROVE_REGISTRATION_REQUEST, ACTION_CODES.REJECT_REGISTRATION_REQUEST,
      ACTION_CODES.REGISTRATION_APPROVAL_DEPOSIT_MANAGE,
    ],
  },
  {
    code: 'SERVICE_REQUEST_TICKET',
    name: 'Service Requests & Tickets',
    description: 'Not yet implemented as a feature — Resource reserved for the seeded placeholder Action',
    displayOrder: 13,
    actionCodes: [ACTION_CODES.VIEW_SERVICE_REQUESTS_TICKETS],
  },
  {
    code: 'REGISTRATION_DOCUMENT_RULE',
    name: 'Document Set Definition',
    displayOrder: 14,
    actionCodes: [ACTION_CODES.VIEW_REGISTRATION_DOCUMENT_RULES, ACTION_CODES.EDIT_REGISTRATION_DOCUMENT_RULES],
  },
  {
    code: 'LOV',
    name: 'List of Values',
    displayOrder: 15,
    actionCodes: [ACTION_CODES.LOV_VIEW, ACTION_CODES.LOV_CREATE, ACTION_CODES.LOV_EDIT, ACTION_CODES.LOV_DELETE, ACTION_CODES.LOV_MODULE_ASSIGN],
  },
  {
    code: 'METER',
    // Matches the sidebar's own "Meter Information" label exactly (was "Meters" — confirmed via the
    // Policy editor/sidebar mismatch audit as a genuine display-label mismatch: admins looking for
    // the resource backing the Meter Information screen couldn't find it under that name). Also
    // backs Daily Meter Readings' own view (METER_VIEW, reused across both screens).
    name: 'Meter Information',
    description: 'Meter Information and Daily Meter Readings viewing, plus meter export/mapping (collapsed from several duplicate-code screens)',
    displayOrder: 16,
    actionCodes: [ACTION_CODES.METER_VIEW, ACTION_CODES.METER_EXPORT, ACTION_CODES.METER_MAPPING, ACTION_CODES.METER_CREATE],
  },
  {
    code: 'METER_INVENTORY',
    name: 'Meter Inventory',
    parentResourceCode: 'METER',
    displayOrder: 17,
    actionCodes: [
      ACTION_CODES.METER_INVENTORY_VIEW, ACTION_CODES.METER_INVENTORY_EXPORT, ACTION_CODES.METER_INVENTORY_CREATE,
      ACTION_CODES.METER_INVENTORY_EDIT, ACTION_CODES.METER_INVENTORY_DELETE, ACTION_CODES.METER_ASSIGNMENT_RECORD_READING,
      ACTION_CODES.METER_EVENT_RECORD, ACTION_CODES.METER_EVENT_VERIFY,
    ],
  },
  {
    code: 'METER_READING',
    // Deliberately NOT "Meter Readings" (confirmed via the Policy editor/sidebar mismatch audit as a
    // confusing near-duplicate of "Meter Information," which is what actually grants VIEWING the
    // Daily Meter Readings screen via METER_VIEW) — this resource's one action only lets a role
    // approve/revoke individual readings, never view them on its own.
    name: 'Meter Reading Approvals',
    description: 'Approve or revoke approval of individual/bulk meter readings on the Daily Meter Readings screen — granting this alone does not grant viewing that screen; see Meter Information\'s METER_VIEW action for that',
    displayOrder: 18,
    actionCodes: [ACTION_CODES.METER_READING_APPROVE, ACTION_CODES.METER_READING_REPROCESS, ACTION_CODES.METER_READING_APPROVE_HIGH_RISK],
  },
  {
    code: 'SFTP_MONITOR',
    name: 'Meter Reading Operations',
    displayOrder: 20,
    actionCodes: [ACTION_CODES.SFTP_MONITOR_VIEW, ACTION_CODES.SFTP_MONITOR_TRIGGER],
  },
  // Meter reading sources, split by responsibility (docs/READING_SOURCE_RESPONSIBILITIES.md). The BUSINESS side (delegable, held by BUSINESS_ADMIN) registers a source
  // and owns its business settings: type, name, mapping, schedule, expected deliveries, retention, source <-> property associations, DTU / meter identifiers, run now,
  // monitoring and history, raw payloads and the provider meter master import (DTU / meter mapping). The PLATFORM side (READING_SOURCE_CONNECTION, SUPER_ADMIN alone, see
  // administration-permissions.ts) owns only what reaches another system or holds a secret: the connection (server address / URL, credentials, certificates, network
  // allow-list, webhook secret) and connection tests. One connection is entered once, by the platform administrator.
  {
    code: 'READING_SOURCE',
    name: 'Meter Reading Sources',
    description: 'Register meter reading sources and manage their business settings, mapping, schedule and meter identifiers; run them, watch what they deliver, read the raw payloads and import / resolve the provider meter master data. The connection (address, credentials) is a platform permission',
    displayOrder: 25,
    actionCodes: [
      ACTION_CODES.READING_SOURCE_VIEW,
      ACTION_CODES.READING_SOURCE_MANAGE,
      ACTION_CODES.READING_SOURCE_TRIGGER,
      ACTION_CODES.READING_SOURCE_RAW_VIEW,
      ACTION_CODES.READING_SOURCE_METER_IMPORT,
      ACTION_CODES.READING_SOURCE_METER_RESOLVE,
      ACTION_CODES.INTEGRATION_MONITOR_VIEW,
      ACTION_CODES.INTEGRATION_MONITOR_MANAGE,
    ],
  },
  // Integration sources (EPMS / PMS / ERP / CRM master-data feeds), split by responsibility (docs/INTEGRATION_RESPONSIBILITIES.md). The BUSINESS side (this resource: delegable, held by
  // BUSINESS_ADMIN) registers a source and owns how it is used: the entities it supplies, the field mapping, the ownership rules, the direction and schedule, enabling it, running a sync,
  // the sync history and the reconciliation of conflicts. The PLATFORM side is PLATFORM_INTEGRATION_MANAGE (resource PLATFORM_OPERATIONS, SUPER_ADMIN / a platform role): the connection
  // (base URL, credentials), the webhook secret, connection tests and health, and the technical error text. One connection is entered once, by the platform administrator.
  {
    code: 'INTEGRATION_SOURCE',
    name: 'Integration Sources',
    description: 'Register external-system integrations (EPMS, PMS, ERP, CRM) and manage how they are used: supported entities, field mapping, ownership rules, direction and schedule; run a sync, watch its history and reconcile conflicts. The connection (base URL, credentials, webhook secret) is a platform permission',
    displayOrder: 24,
    actionCodes: [ACTION_CODES.INTEGRATION_SOURCE_VIEW, ACTION_CODES.INTEGRATION_SOURCE_MANAGE, ACTION_CODES.INTEGRATION_SOURCE_SYNC],
  },
  // E-mail, split by ownership (docs/EMAIL_ARCHITECTURE.md; EMAIL_EVENT_OWNER in modules/email-template/email-events.ts). EMAIL_TEMPLATE is the BUSINESS side: the templates and the event
  // assignments of the business-owned events (customer, billing, workflow, operations mail). EMAIL_PLATFORM (SUPER_ADMIN alone, see administration-permissions.ts) is everything that
  // speaks for the platform: the system / authentication / account / security templates and events, the branding and the global defaults. The SMTP mail server is PLATFORM_CONFIG_VIEW / _MANAGE (below).
  {
    code: 'EMAIL_TEMPLATE',
    name: 'E-mail Templates',
    description: 'The wording of the business e-mail (customer, billing, workflow and operations mail) and which template each business event sends. The system, authentication and security e-mail and the SMTP connection are platform permissions',
    displayOrder: 28,
    actionCodes: [ACTION_CODES.EMAIL_TEMPLATE_VIEW, ACTION_CODES.EMAIL_TEMPLATE_MANAGE, ACTION_CODES.EMAIL_EVENT_VIEW, ACTION_CODES.EMAIL_EVENT_ASSIGN],
  },
  // The BUSINESS audit trail (docs/AUDIT_SEPARATION.md). A business permission — the BUSINESS_ADMIN's, delegable — and not in SUPER_ADMIN's allow-list (administration-permissions.ts).
  {
    code: 'BUSINESS_AUDIT',
    name: 'Business Activity Audit',
    description: 'Read the audit trail of the business: who changed customers, meters, tariffs, billing, business users, roles and policies, business e-mail and reading sources, and when. The platform audit trail (sign-ins, security policy, SMTP, setup, platform administrators) is not part of it',
    displayOrder: 30,
    actionCodes: [ACTION_CODES.BUSINESS_AUDIT_VIEW],
  },
  {
    code: 'EMAIL_PLATFORM',
    name: 'Platform E-mail',
    description: 'Platform permission: the system, authentication, account and security e-mail templates and events, the e-mail branding and the global delivery defaults',
    displayOrder: 29,
    actionCodes: [ACTION_CODES.EMAIL_PLATFORM_MANAGE],
  },
  {
    code: 'READING_SOURCE_CONNECTION',
    name: 'Meter Reading Source Connections',
    description: 'Platform permissions: the connection of a meter reading source (address, credentials, network allow-list, webhook secret) and connection tests. Registration, business settings, mapping, raw payloads and the meter master import are the business side',
    displayOrder: 26,
    actionCodes: [
      ACTION_CODES.READING_SOURCE_CONNECTION_MANAGE,
      ACTION_CODES.READING_SOURCE_TEST,
    ],
  },
  // ── PLATFORM RBAC (docs/PLATFORM_RBAC.md) ───────────────────────────────────────────────────────────────────────────────────────────────
  // The resources of the PLATFORM scope (all in ADMINISTRATION_RESOURCE_CODES, administration-permissions.ts): a platform role / policy can list only these, the platform-only resources
  // above (EMAIL_PLATFORM, READING_SOURCE_CONNECTION) and the common ones (ACCOUNT, ATTRIBUTE, LOV, ROLE, POLICY); a business role / policy can list none of them. SUPER_ADMIN holds every one through
  // its system policy; any other platform role holds what its platform policies list. They group what the platform administers: its administrators, its audit trail, its configuration and its
  // operations. Its roles and policies are the common ROLE / POLICY resources (no platform twin).
  {
    code: 'PLATFORM_ADMIN',
    name: 'Platform Administrators',
    description: 'Platform permissions: the accounts of the platform administrators — create, edit, deactivate, reset sign-in — and which platform roles each holds. Never a business user',
    displayOrder: 31,
    actionCodes: [
      ACTION_CODES.PLATFORM_ADMIN_VIEW,
      ACTION_CODES.PLATFORM_ADMIN_CREATE,
      ACTION_CODES.PLATFORM_ADMIN_EDIT,
      ACTION_CODES.PLATFORM_ADMIN_DELETE,
      ACTION_CODES.PLATFORM_ADMIN_RESET_PASSWORD,
    ],
  },
  {
    code: 'PLATFORM_AUDIT',
    name: 'Platform Audit',
    description: 'Platform permissions: read the platform audit trail (sign-ins, security events, setup, mail server, branding, platform administrators) and export it. Never the business audit trail',
    displayOrder: 34,
    actionCodes: [ACTION_CODES.PLATFORM_AUDIT_VIEW, ACTION_CODES.PLATFORM_AUDIT_EXPORT],
  },
  {
    code: 'PLATFORM_CONFIG',
    name: 'Platform Configuration',
    description: 'Platform permissions: the global configuration — mail server, branding, authentication and security policy, the module catalogue (menu structure) and the system settings',
    displayOrder: 35,
    actionCodes: [ACTION_CODES.PLATFORM_CONFIG_VIEW, ACTION_CODES.PLATFORM_CONFIG_MANAGE],
  },
  {
    code: 'PLATFORM_OPERATIONS',
    name: 'Platform Operations',
    description: 'Platform permissions: infrastructure state — live health, background-job history, the platform dashboard — and the connection of the integration sources (base URL, credentials, webhook secret, connection tests and health). Registering, mapping and syncing them is the business side',
    displayOrder: 36,
    actionCodes: [ACTION_CODES.PLATFORM_OPERATIONS_VIEW, ACTION_CODES.PLATFORM_INTEGRATION_MANAGE],
  },
  {
    code: 'BILL',
    name: 'Bills (Invoices)',
    displayOrder: 21,
    actionCodes: [ACTION_CODES.BILLING_VIEW, ACTION_CODES.BILLING_CANCEL, ACTION_CODES.BILL_ADJUSTMENT_VIEW, ACTION_CODES.BILL_ADJUSTMENT_CREATE, ACTION_CODES.BILL_ADJUSTMENT_APPROVE],
  },
  // Account — ONE Resource for the whole Settings area (Personal Settings and Security), not one per page. The Policy editor lists its
  // actions under one heading per page (action-presentation.ts) and each page keeps an independent VIEW and, where it changes anything,
  // UPDATE action; selecting the resource grants none of them — a statement names the action codes it wants. They act only on the
  // caller's own account and are never granted automatically (SUPER_ADMIN's system policy picks them up like every other active
  // action). The system-wide settings are the PLATFORM's (PLATFORM_CONFIG, below), not this resource. Replaced eight per-page resources (SETTINGS_PROFILE ...
  // SETTINGS_LOGIN_HISTORY) — see migration 1794100000000-ConsolidateSettingsResourcesIntoAccount.ts.
  {
    code: 'ACCOUNT',
    name: 'Account',
    description: 'Your own account in Settings: profile, appearance, regional and display preferences, notifications, password, sessions and login history',
    displayOrder: 22,
    actionCodes: [
      ACTION_CODES.SETTINGS_PROFILE_VIEW, ACTION_CODES.SETTINGS_PROFILE_UPDATE,
      ACTION_CODES.SETTINGS_APPEARANCE_VIEW, ACTION_CODES.SETTINGS_APPEARANCE_UPDATE,
      ACTION_CODES.SETTINGS_REGIONAL_VIEW, ACTION_CODES.SETTINGS_REGIONAL_UPDATE,
      ACTION_CODES.SETTINGS_DISPLAY_VIEW, ACTION_CODES.SETTINGS_DISPLAY_UPDATE,
      ACTION_CODES.SETTINGS_NOTIFICATIONS_VIEW, ACTION_CODES.SETTINGS_NOTIFICATIONS_UPDATE,
      ACTION_CODES.SETTINGS_PASSWORD_VIEW, ACTION_CODES.SETTINGS_PASSWORD_UPDATE,
      ACTION_CODES.SETTINGS_SESSIONS_VIEW, ACTION_CODES.SETTINGS_SESSIONS_UPDATE,
      ACTION_CODES.SETTINGS_LOGIN_HISTORY_VIEW,
    ],
  },
];

/** The one deliberately nav-visibility-only Action code (see this file's own top comment) that
 *  intentionally has NO entry anywhere in RESOURCES above — the read-only Resource / action catalogue is
 *  the SYSTEM PERMISSION CATALOGUE, owned by System Administration (IamService.findAllResources refuses a business administrator), so a Policy
 *  statement granting this code would be meaningless/circular. (VIEW/CREATE/EDIT/DELETE_POLICY were nav-only
 *  too until business roles became manageable by the BUSINESS_ADMIN: they are now the real POLICY resource
 *  above and gate the Policy routes, always bounded by what the caller holds itself.) Exported as the
 *  single shared source of truth for "is this code expected to have no Resource mapping" — used by
 *  both the static resource-catalog correctness tests and any migration/script that needs to tell
 *  apart a genuine mapping gap (a real bug) from this intentional exception. */
export const NAV_ONLY_ACTION_CODES = new Set([ACTION_CODES.VIEW_RESOURCE]);

/** Reverse lookup built once, used by ActionResourceMapService — every Action code maps to exactly
 *  one Resource code. Throws at module load if the mapping ever has a real duplicate (a code
 *  assigned to two Resources), which would be a mapping bug, not a runtime condition to tolerate. */
export const ACTION_TO_RESOURCE_CODE: Record<string, string> = (() => {
  const map: Record<string, string> = {};
  for (const resource of RESOURCES) {
    for (const actionCode of resource.actionCodes) {
      if (map[actionCode]) {
        throw new Error(`Action code ${actionCode} is mapped to both ${map[actionCode]} and ${resource.code}`);
      }
      map[actionCode] = resource.code;
    }
  }
  return map;
})();
