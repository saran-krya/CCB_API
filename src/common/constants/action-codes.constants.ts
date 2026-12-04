/**
 * Every permission / action code the system knows, keyed by the code itself. It is the single spelling of each
 * code: `@Permission(...)` decorators, the seeded action catalogue (src/bootstrap/seed-data.ts), the resource
 * catalogue, the workflow approver rules and the business-approval rules all reference these entries, so a code is
 * never typed twice. The values are what is stored in the `actions` table — never change a value here without a
 * data migration; add a new key (and its seed row) instead.
 *
 * Deliberately a plain string-valued object (not `as const`): every consumer takes a `string`, and literal types
 * would make arrays/sets built from these values reject a plain `string` lookup (`set.has(code)`).
 */
export const ACTION_CODES = {
  // USER_LIST
  VIEW_USER: 'VIEW_USER',
  CREATE_USER: 'CREATE_USER',
  EDIT_USER: 'EDIT_USER',
  DELETE_USER: 'DELETE_USER',
  RESET_USER_PASSWORD: 'RESET_USER_PASSWORD',

  // ROLE
  VIEW_ROLE: 'VIEW_ROLE',
  CREATE_ROLE: 'CREATE_ROLE',
  EDIT_ROLE: 'EDIT_ROLE',
  DELETE_ROLE: 'DELETE_ROLE',

  // POLICY
  VIEW_POLICY: 'VIEW_POLICY',
  CREATE_POLICY: 'CREATE_POLICY',
  EDIT_POLICY: 'EDIT_POLICY',
  DELETE_POLICY: 'DELETE_POLICY',

  // RESOURCE
  VIEW_RESOURCE: 'VIEW_RESOURCE',

  // ATTRIBUTES
  VIEW_ATTRIBUTE: 'VIEW_ATTRIBUTE',
  EDIT_ATTRIBUTE: 'EDIT_ATTRIBUTE',

  // TARIFF_CONFIG
  TARIFF_CREATE: 'TARIFF_CREATE',
  TARIFF_SUBMIT: 'TARIFF_SUBMIT',
  TARIFF_EDIT: 'TARIFF_EDIT',
  TARIFF_DEACTIVATE: 'TARIFF_DEACTIVATE',
  TARIFF_REACTIVATE: 'TARIFF_REACTIVATE',
  TARIFF_DEPRECATE: 'TARIFF_DEPRECATE',
  TARIFF_NEW_VERSION: 'TARIFF_NEW_VERSION',
  TARIFF_VIEW: 'TARIFF_VIEW',
  TARIFF_APPROVE: 'TARIFF_APPROVE',
  TARIFF_REJECT: 'TARIFF_REJECT',

  // WORKFLOW
  WORKFLOW_VIEW: 'WORKFLOW_VIEW',
  WORKFLOW_MANAGE_APPROVERS: 'WORKFLOW_MANAGE_APPROVERS',

  // BILLING_CYCLE
  CREATE_BILLING_CYCLE: 'CREATE_BILLING_CYCLE',
  BILLING_CYCLE_RESUBMIT: 'BILLING_CYCLE_RESUBMIT',
  BILLING_CYCLE_NEW_VERSION: 'BILLING_CYCLE_NEW_VERSION',
  BILLING_CYCLE_DEPRECATE: 'BILLING_CYCLE_DEPRECATE',
  VIEW_BILLING_CYCLE: 'VIEW_BILLING_CYCLE',
  BILLING_CYCLE_APPROVE: 'BILLING_CYCLE_APPROVE',
  BILLING_CYCLE_REJECT: 'BILLING_CYCLE_REJECT',

  // BILLING_READINESS_BILL_RUN
  BILL_RUN_VIEW: 'BILL_RUN_VIEW',
  BILL_RUN_APPROVE: 'BILL_RUN_APPROVE',

  // BILLING_READINESS
  BILL_RUN_SUBMIT: 'BILL_RUN_SUBMIT',
  BILLING_READINESS_VIEW: 'BILLING_READINESS_VIEW',

  // COMMUNITY
  VIEW_COMMUNITY: 'VIEW_COMMUNITY',
  CREATE_COMMUNITY: 'CREATE_COMMUNITY',
  IMPORT_COMMUNITY: 'IMPORT_COMMUNITY',

  // PROPERTY
  VIEW_PROPERTY: 'VIEW_PROPERTY',
  CREATE_PROPERTY: 'CREATE_PROPERTY',
  IMPORT_PROPERTY: 'IMPORT_PROPERTY',

  // UNIT
  VIEW_UNIT: 'VIEW_UNIT',
  CREATE_UNIT: 'CREATE_UNIT',
  IMPORT_UNIT: 'IMPORT_UNIT',
  /** Confirm that someone moved into / out of a unit — the only way a unit becomes occupied or vacant. */
  UNIT_MOVE_IN: 'UNIT_MOVE_IN',
  UNIT_MOVE_OUT: 'UNIT_MOVE_OUT',

  // CUSTOMER
  VIEW_CUSTOMER: 'VIEW_CUSTOMER',
  CREATE_CUSTOMER: 'CREATE_CUSTOMER',
  EDIT_CUSTOMER: 'EDIT_CUSTOMER',
  DELETE_CUSTOMER: 'DELETE_CUSTOMER',

  // REGISTRATION_REQUESTS
  VIEW_REGISTRATION_REQUESTS: 'VIEW_REGISTRATION_REQUESTS',
  CREATE_REGISTRATION_REQUEST: 'CREATE_REGISTRATION_REQUEST',
  EDIT_REGISTRATION_REQUEST: 'EDIT_REGISTRATION_REQUEST',
  APPROVE_REGISTRATION_REQUEST: 'APPROVE_REGISTRATION_REQUEST',
  REJECT_REGISTRATION_REQUEST: 'REJECT_REGISTRATION_REQUEST',

  // SERVICE_REQUESTS_TICKETS
  VIEW_SERVICE_REQUESTS_TICKETS: 'VIEW_SERVICE_REQUESTS_TICKETS',

  // REGISTRATION_APPROVAL
  REGISTRATION_APPROVAL_DEPOSIT_MANAGE: 'REGISTRATION_APPROVAL_DEPOSIT_MANAGE',

  // DOCUMENT_SET_DEFINITION
  VIEW_REGISTRATION_DOCUMENT_RULES: 'VIEW_REGISTRATION_DOCUMENT_RULES',
  EDIT_REGISTRATION_DOCUMENT_RULES: 'EDIT_REGISTRATION_DOCUMENT_RULES',

  // LFM
  LOV_VIEW: 'LOV_VIEW',
  LOV_CREATE: 'LOV_CREATE',
  LOV_EDIT: 'LOV_EDIT',
  LOV_DELETE: 'LOV_DELETE',
  LOV_MODULE_ASSIGN: 'LOV_MODULE_ASSIGN',

  // METER_LIST
  METER_VIEW: 'METER_VIEW',
  METER_EXPORT: 'METER_EXPORT',
  METER_MAPPING: 'METER_MAPPING',
  METER_CREATE: 'METER_CREATE',

  // DAILY_METER_READINGS
  METER_READING_APPROVE: 'METER_READING_APPROVE',
  // Re-evaluates STORED readings that could not be linked to a meter or a unit (orphans) once a mapping or an assignment was corrected — one, a selection or a date range. A business approval
  // in spirit (it decides which unit a reading is billed to), so it is granted on purpose.
  METER_READING_REPROCESS: 'METER_READING_REPROCESS',
  // Approving a HIGH or CRITICAL risk reading (risk-based approval: the automatic checks scored it high). A second, senior permission on top of METER_READING_APPROVE — an approval, so SUPER_ADMIN never holds it.
  METER_READING_APPROVE_HIGH_RISK: 'METER_READING_APPROVE_HIGH_RISK',

  // METER_INVENTORY
  METER_INVENTORY_VIEW: 'METER_INVENTORY_VIEW',
  METER_INVENTORY_EXPORT: 'METER_INVENTORY_EXPORT',
  METER_INVENTORY_CREATE: 'METER_INVENTORY_CREATE',
  METER_INVENTORY_EDIT: 'METER_INVENTORY_EDIT',
  METER_INVENTORY_DELETE: 'METER_INVENTORY_DELETE',
  // Fills in a reading that was never recorded when a meter took a unit over or came off it: the figure bill generation measures a replaced unit by.
  // Dedicated (not METER_MAPPING / METER_INVENTORY_EDIT): it feeds money, so it is granted on purpose; only SUPER_ADMIN holds it until a policy says otherwise.
  METER_ASSIGNMENT_RECORD_READING: 'METER_ASSIGNMENT_RECORD_READING',
  // A reset / register roll-over / baseline correction of a sub meter: PROPOSED by one person (RECORD) and VERIFIED (or rejected) by another (VERIFY — an approval, so SUPER_ADMIN never holds it).
  METER_EVENT_RECORD: 'METER_EVENT_RECORD',
  METER_EVENT_VERIFY: 'METER_EVENT_VERIFY',

  // EMAIL_TEMPLATE / EMAIL_PLATFORM — e-mail ownership (docs/EMAIL_ARCHITECTURE.md). One SMTP connection, configured by the platform administrator alone; what is said through it is split:
  //   business (BUSINESS_ADMIN / delegable): the templates and the event assignments of the BUSINESS-owned events (customer, billing, workflow, operations mail);
  //   platform (SUPER_ADMIN only): EMAIL_PLATFORM_MANAGE — the system, authentication, account and security templates and events, the e-mail branding and the global defaults.
  EMAIL_TEMPLATE_VIEW: 'EMAIL_TEMPLATE_VIEW',
  EMAIL_TEMPLATE_MANAGE: 'EMAIL_TEMPLATE_MANAGE',
  EMAIL_EVENT_VIEW: 'EMAIL_EVENT_VIEW',
  EMAIL_EVENT_ASSIGN: 'EMAIL_EVENT_ASSIGN',
  EMAIL_PLATFORM_MANAGE: 'EMAIL_PLATFORM_MANAGE',

  // BUSINESS_AUDIT — Business Activity Audit (src/audit/business-audit-log.controller.ts, audit-scope.ts): the BUSINESS audit trail, read-only. A business permission (BUSINESS_ADMIN holds it and can
  // delegate it, e.g. to an auditor role); a platform role never does. The platform's own audit trail has its own PLATFORM codes (PLATFORM_AUDIT_VIEW / _EXPORT, below).
  BUSINESS_AUDIT_VIEW: 'BUSINESS_AUDIT_VIEW',

  // ── PLATFORM RBAC (docs/PLATFORM_RBAC.md) ──────────────────────────────────────────────────────────────────────────────────────────────
  // The permissions of the PLATFORM scope. modules/iam/administration-permissions.ts partitions every code into platform / common (Account, System Attributes, Lookup Values) / business:
  // a PLATFORM role or policy can list only platform and common codes, a BUSINESS role or policy only business and common codes — enforced on every write and again by the permission
  // resolver. SUPER_ADMIN holds all of these through its system policy; any other platform role holds exactly what its platform policies list. No business code is among them.
  // PLATFORM_ADMIN — the accounts of the platform administrators and which platform roles each holds (the shared Users routes, in the platform scope).
  PLATFORM_ADMIN_VIEW: 'PLATFORM_ADMIN_VIEW',
  PLATFORM_ADMIN_CREATE: 'PLATFORM_ADMIN_CREATE',
  PLATFORM_ADMIN_EDIT: 'PLATFORM_ADMIN_EDIT',
  PLATFORM_ADMIN_DELETE: 'PLATFORM_ADMIN_DELETE',
  PLATFORM_ADMIN_RESET_PASSWORD: 'PLATFORM_ADMIN_RESET_PASSWORD',
  // Roles and policies have NO platform twin: one set of ROLE_* / POLICY_* codes (the common resources ROLE and POLICY, administration-permissions.ts) gates the Roles and Policies routes of BOTH
  // administration areas, and the actor's own scope decides which roles and policies a request reaches (System administrator: System; Business administrator: Business; SUPER_ADMIN: both).
  // The former PLATFORM_ROLE_* / PLATFORM_POLICY_* codes are retired (staged migration 1799300000000-RetirePlatformRolePolicyPermissions).
  // PLATFORM_AUDIT — the platform's own audit trail (sign-ins, security events, setup, SMTP, branding, platform administrators). Never a business entry.
  PLATFORM_AUDIT_VIEW: 'PLATFORM_AUDIT_VIEW',
  PLATFORM_AUDIT_EXPORT: 'PLATFORM_AUDIT_EXPORT',
  // PLATFORM_CONFIG — global configuration: mail server, branding, authentication / security policy, module catalogue (menu structure), the system settings.
  PLATFORM_CONFIG_VIEW: 'PLATFORM_CONFIG_VIEW',
  PLATFORM_CONFIG_MANAGE: 'PLATFORM_CONFIG_MANAGE',
  // PLATFORM_OPERATIONS — infrastructure: live health, background-job history, the platform dashboard; and the CONNECTION of the integration sources (EPMS / PMS / ERP / CRM — docs/INTEGRATION_RESPONSIBILITIES.md):
  // the base URL and credentials, the webhook secret, connection tests, connection health and the technical error text. Registration, mapping, schedule and sync runs are the business's (INTEGRATION_SOURCE_*).
  PLATFORM_OPERATIONS_VIEW: 'PLATFORM_OPERATIONS_VIEW',
  PLATFORM_INTEGRATION_MANAGE: 'PLATFORM_INTEGRATION_MANAGE',

  // INTEGRATION_SOURCE — the BUSINESS side of the integration sources (docs/INTEGRATION_RESPONSIBILITIES.md; BUSINESS_ADMIN / delegable, resource INTEGRATION_SOURCE):
  //   VIEW (list, one source, sync history and per-record results), MANAGE (register, name / type, supported entities, field mapping, ownership rules, direction, schedule, enable / disable, delete),
  //   SYNC (sync now / full / incremental / selected entities, retry failed records, resolve a field-ownership conflict). Never the connection (base URL, credentials, webhook secret) — that is PLATFORM_INTEGRATION_MANAGE.
  INTEGRATION_SOURCE_VIEW: 'INTEGRATION_SOURCE_VIEW',
  INTEGRATION_SOURCE_MANAGE: 'INTEGRATION_SOURCE_MANAGE',
  INTEGRATION_SOURCE_SYNC: 'INTEGRATION_SOURCE_SYNC',

  // SFTP_MONITOR
  SFTP_MONITOR_VIEW: 'SFTP_MONITOR_VIEW',
  SFTP_MONITOR_TRIGGER: 'SFTP_MONITOR_TRIGGER',

  // READING_SOURCE — meter reading sources, split by responsibility (docs/READING_SOURCE_RESPONSIBILITIES.md):
  //   business (BUSINESS_ADMIN / delegable, resource READING_SOURCE): VIEW, MANAGE (register, business settings, mapping, schedule, associations, DTU / meter identifiers, enable / disable / pause / resume), TRIGGER (run now),
  //     RAW_VIEW (raw payloads), METER_IMPORT / METER_RESOLVE (the provider meter master import and its manual mapping) — all business data;
  //   platform (SUPER_ADMIN only, resource READING_SOURCE_CONNECTION): CONNECTION_MANAGE (host / URL, credentials, network allow-list, webhook secret), TEST (connection tests).
  READING_SOURCE_VIEW: 'READING_SOURCE_VIEW',
  READING_SOURCE_MANAGE: 'READING_SOURCE_MANAGE',
  READING_SOURCE_TEST: 'READING_SOURCE_TEST',
  READING_SOURCE_TRIGGER: 'READING_SOURCE_TRIGGER',
  READING_SOURCE_RAW_VIEW: 'READING_SOURCE_RAW_VIEW',
  READING_SOURCE_CONNECTION_MANAGE: 'READING_SOURCE_CONNECTION_MANAGE',
  // External meter master import and automatic mapping — meter mapping data, so the business side (BUSINESS_ADMIN), never the platform administrator's
  READING_SOURCE_METER_IMPORT: 'READING_SOURCE_METER_IMPORT',
  READING_SOURCE_METER_RESOLVE: 'READING_SOURCE_METER_RESOLVE',
  // Integration Monitoring: the dashboard of every source's health, runs, batches, alerts and the unified exception queue (VIEW); acknowledging / resolving alerts and working the exceptions —
  // assigning, retrying, reprocessing, dismissing with a reason — (MANAGE). Business permissions: monitoring what the business's data feeds deliver.
  INTEGRATION_MONITOR_VIEW: 'INTEGRATION_MONITOR_VIEW',
  INTEGRATION_MONITOR_MANAGE: 'INTEGRATION_MONITOR_MANAGE',

  // BILL_REGISTER_SCREEN
  BILLING_VIEW: 'BILLING_VIEW',
  BILLING_CANCEL: 'BILLING_CANCEL',
  // Post-billing adjustments (credit / debit notes) of an ISSUED bill: view them, prepare and submit one, and approve or reject one (a second person — an approval, so SUPER_ADMIN never holds it).
  BILL_ADJUSTMENT_VIEW: 'BILL_ADJUSTMENT_VIEW',
  BILL_ADJUSTMENT_CREATE: 'BILL_ADJUSTMENT_CREATE',
  BILL_ADJUSTMENT_APPROVE: 'BILL_ADJUSTMENT_APPROVE',

  // BILL_RUN_HISTORICAL — live in the database but not in the seeded catalogue (see src/modules/iam/resource-catalog.ts)
  BILL_RUN_HISTORICAL_SUBMIT: 'BILL_RUN_HISTORICAL_SUBMIT',
  BILL_RUN_HISTORICAL_APPROVE: 'BILL_RUN_HISTORICAL_APPROVE',

  // ACCOUNT — Personal Settings and Security (Settings > Profile ... Login History): ONE Resource, "Account", whose actions are
  // grouped by page. Each page keeps independent grants: VIEW opens the page and its own data, UPDATE changes it (for Active
  // Sessions, UPDATE is shown as "Revoke"; for Change Password, as "Change"). Selecting the Account resource grants none of
  // them by itself — a policy lists the action codes it wants. They only ever act on the CALLER's own account (the user id
  // comes from the token). Nothing here is granted to any role automatically except SUPER_ADMIN's system policy; the
  // system-wide settings are not in this list on purpose — they are the PLATFORM's (PLATFORM_CONFIG_VIEW / _MANAGE, below).
  // SETTINGS_PROFILE
  SETTINGS_PROFILE_VIEW: 'SETTINGS_PROFILE_VIEW',
  SETTINGS_PROFILE_UPDATE: 'SETTINGS_PROFILE_UPDATE',

  // SETTINGS_APPEARANCE
  SETTINGS_APPEARANCE_VIEW: 'SETTINGS_APPEARANCE_VIEW',
  SETTINGS_APPEARANCE_UPDATE: 'SETTINGS_APPEARANCE_UPDATE',

  // SETTINGS_REGIONAL
  SETTINGS_REGIONAL_VIEW: 'SETTINGS_REGIONAL_VIEW',
  SETTINGS_REGIONAL_UPDATE: 'SETTINGS_REGIONAL_UPDATE',

  // SETTINGS_DISPLAY
  SETTINGS_DISPLAY_VIEW: 'SETTINGS_DISPLAY_VIEW',
  SETTINGS_DISPLAY_UPDATE: 'SETTINGS_DISPLAY_UPDATE',

  // SETTINGS_NOTIFICATIONS
  SETTINGS_NOTIFICATIONS_VIEW: 'SETTINGS_NOTIFICATIONS_VIEW',
  SETTINGS_NOTIFICATIONS_UPDATE: 'SETTINGS_NOTIFICATIONS_UPDATE',

  // SETTINGS_PASSWORD
  SETTINGS_PASSWORD_VIEW: 'SETTINGS_PASSWORD_VIEW',
  SETTINGS_PASSWORD_UPDATE: 'SETTINGS_PASSWORD_UPDATE',

  // SETTINGS_SESSIONS (UPDATE = sign out a device, the other devices, or every device)
  SETTINGS_SESSIONS_VIEW: 'SETTINGS_SESSIONS_VIEW',
  SETTINGS_SESSIONS_UPDATE: 'SETTINGS_SESSIONS_UPDATE',

  // SETTINGS_LOGIN_HISTORY (read-only page, so no UPDATE)
  SETTINGS_LOGIN_HISTORY_VIEW: 'SETTINGS_LOGIN_HISTORY_VIEW',
};
