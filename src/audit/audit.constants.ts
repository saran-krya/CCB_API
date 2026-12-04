/**
 * The `moduleName` written on audit-log rows and used to read them back. Each value is what is already stored in
 * `audit_logs.module_name`, so the casing/format differences between entries are historical and must not be
 * "tidied" (that would orphan the existing rows).
 */
export const AUDIT_MODULE = {
  ACTIONS: 'actions',
  ATTRIBUTES: 'attributes',
  BILL_RUN: 'BillRun',
  BILLING_CYCLES: 'billing_cycles',
  BILLING_MANAGEMENT: 'BILLING_MANAGEMENT',
  COMMUNITIES: 'communities',
  INTEGRATION_SOURCES: 'integration_sources',
  // Development and Phase (module_name 'developments' / 'phases') were retired and nothing writes them any more; the audit trail is
  // append-only, so the rows they wrote stay readable through the free-text module filter.
  // Provider Management (module_name 'providers') was retired on 2026-11-16 and nothing writes it any more. The audit
  // trail is append-only, so rows it wrote while it existed stay readable through the free-text module filter.
  CUSTOMERS: 'customers',
  FIELD_INSPECTION: 'FieldInspection',
  METER: 'Meter',
  /** Meter asset mapping (provider file → sub meter / master meter placement): an import (`entityId` = the import) and every decision on a mapping record (`entityId` = the record). Verbs: MAPPING_AUDIT_ACTION. */
  METER_ASSET_MAPPING: 'MeterAssetMapping',
  METER_READING: 'MeterReading',
  POLICIES: 'policies',
  PROPERTIES: 'properties',
  REGISTRATION_DOCUMENT_RULES: 'registration-document-rules',
  REGISTRATION_REQUESTS: 'registration-requests',
  ROLE_INLINE_POLICIES: 'role_inline_policies',
  ROLE_PERMISSIONS: 'role_permissions',
  ROLE_POLICIES: 'role_policies',
  ROLES: 'roles',
  /** Manual SFTP ingestion (run-now, single-file ingest) — the nightly cron is recorded in task_run_logs, not here. */
  SFTP: 'sftp',
  /** Meter reading sources (Integration Management): registering, configuring, testing, running, pausing and reviewing conflicts. */
  READING_SOURCE: 'reading_sources',
  TARIFF: 'Tariff',
  UNITS: 'units',
  USER_INLINE_POLICIES: 'user_inline_policies',
  USER_ROLES: 'user_roles',
  USERS: 'users',
  /** Sign-in, lock-out, access-denied and other security events (SecurityEventService). */
  SECURITY: 'security',
  /** The initial application setup: the first SUPER_ADMIN, the first BUSINESS_ADMIN, the completion of the setup (modules/setup). */
  SETUP: 'setup',
  /** Lookup Field Master (list-of-values) changes. */
  LOV: 'lov',
  /** Module Catalog changes (modules, sub-modules, screens): what appears in every user's menu. */
  MODULE_CATALOG: 'module_catalog',
  // The module names below are written through each feature's own constant (the string is the same); they are listed here so that audit-scope.ts can say, in one place, which
  // audit trail — the platform's or the business's — each module's rows belong to.
  /** The mail server settings (SMTP_SETTINGS_AUDIT_MODULE). */
  SMTP_SETTINGS: 'smtp_settings',
  /** Company name, logo and colours (APP_BRANDING_AUDIT_MODULE). */
  APP_BRANDING: 'app_branding',
  /** The global sign-in / password / lock-out policy (SecurityPolicyService). */
  SECURITY_POLICY: 'security_policy',
  /** Staff and customer account invitations (INVITATION_AUDIT_MODULE). */
  ACCOUNT_INVITATIONS: 'account_invitations',
  /** E-mail templates (EMAIL_TEMPLATE_AUDIT_MODULE). */
  EMAIL_TEMPLATES: 'email_templates',
  /** The template each e-mail event sends (EMAIL_EVENT_AUDIT_MODULE). */
  EMAIL_EVENT_BINDINGS: 'email_event_bindings',
};

/** The `action` verbs used by more than one audit entry (create / update / delete / approve, activate / deactivate and the
 *  IMPORT / IMPORT_FAILED pair, no longer written since the Excel meter import was removed but kept so its earlier audit rows stay readable).
 *  Module-specific verbs (TariffAuditAction, BillingCycleAuditAction, ...) stay with their module. */
export const AUDIT_ACTION = {
  CREATE: 'CREATE',
  UPDATE: 'UPDATE',
  DELETE: 'DELETE',
  APPROVE: 'APPROVE',
  ACTIVATE: 'ACTIVATE',
  DEACTIVATE: 'DEACTIVATE',
  IMPORT: 'IMPORT',
  IMPORT_FAILED: 'IMPORT_FAILED',
};

/** The `action` verbs of the master-data synchronization and of unit occupancy, written under AUDIT_MODULE.COMMUNITIES / PROPERTIES / UNITS with the record as `entityId`
 *  (and under AUDIT_MODULE.INTEGRATION_SOURCES, with the source as `entityId`, for a source-level action). Never a credential, never a payload: names, ids and reasons. */
export const MASTER_DATA_AUDIT_ACTION = {
  /** An existing CCB record that no source had mapped was linked to an external record by its natural key. */
  ADOPT: 'ADOPT',
  /** A record was archived (or made inactive) because it left the source — never deleted. */
  ARCHIVE: 'ARCHIVE',
  /** A record that had left the source came back and was reactivated. */
  REACTIVATE: 'REACTIVATE',
  /** A record's parent changed at the source and CCB followed it. */
  REPARENT: 'REPARENT',
  /** A record that needs a person was flagged (a unit that vanished from the source but has a customer or an open meter assignment, a held-back parent change). */
  REVIEW_FLAG: 'REVIEW_FLAG',
  /** A person confirmed a move-in / move-out of a unit: the ONLY way a unit becomes occupied or vacant. */
  MOVE_IN: 'MOVE_IN',
  MOVE_OUT: 'MOVE_OUT',
  /** A source's connector settings, dismissal of a failed record, a retry. */
  CONNECTOR_SETTINGS: 'CONNECTOR_SETTINGS',
  DISMISS_FAILED: 'DISMISS_FAILED',
  RETRY_FAILED: 'RETRY_FAILED',
  /** A sync run was started by hand. */
  SYNC_RUN: 'SYNC_RUN',
  /** RETIRED (2026-11-30): nothing writes this action any more — a synchronization imports meter inventory only and never assigns a meter. Kept so audit rows written while automatic assignment existed keep their name. */
  METER_AUTO_ASSIGN: 'METER_AUTO_ASSIGN',
  /** A person decided a held assignment review: assigned the meter by hand, or dismissed the provider's statement. */
  METER_ASSIGNMENT_REVIEW: 'METER_ASSIGNMENT_REVIEW',
} as const;

/** The `action` verbs written under AUDIT_MODULE.SFTP: a person started an ingestion by hand (it writes real readings, so it is attributed). */
export const SFTP_AUDIT_ACTION = {
  RUN_NOW: 'RUN_NOW',
  TEST_INGEST: 'TEST_INGEST',
} as const;

/** The `action` verbs written under AUDIT_MODULE.READING_SOURCE (`entityId` = the source, or the conflict for CONFLICT_RESOLVE). Credentials are never part of any entry: only the
 *  NAMES of the settings that changed. The plain CREATE / UPDATE / DELETE verbs record the source's own details. */
export const READING_SOURCE_AUDIT_ACTION = {
  ENABLE: 'ENABLE',
  DISABLE: 'DISABLE',
  PAUSE: 'PAUSE',
  RESUME: 'RESUME',
  TEST_CONNECTION: 'TEST_CONNECTION',
  RUN: 'RUN',
  WEBHOOK_SECRET: 'WEBHOOK_SECRET',
  ALLOWLIST: 'ALLOWLIST',
  PURGE_RAW: 'PURGE_RAW',
  RAW_DOWNLOAD: 'RAW_DOWNLOAD',
  ALIAS_ADD: 'ALIAS_ADD',
  ALIAS_REMOVE: 'ALIAS_REMOVE',
  CONFLICT_RESOLVE: 'CONFLICT_RESOLVE',
  /** External meter master import: an import (entityId = the import), a record decided by hand or refused (entityId = the record), matching re-run (entityId = the source). */
  METER_IMPORT: 'METER_IMPORT',
  METER_MAP_MANUAL: 'METER_MAP_MANUAL',
  METER_MAP_REJECT: 'METER_MAP_REJECT',
  METER_MAP_REMATCH: 'METER_MAP_REMATCH',
  /** A meter replacement closed the identifier a source used for the old meter (entityId = the source). */
  ALIAS_CLOSE: 'ALIAS_CLOSE',
  /** The new meter's identifier at a source was mapped after a replacement, or the source was said to need none (entityId = the source). */
  REPLACEMENT_MAP: 'REPLACEMENT_MAP',
  REPLACEMENT_NOT_REQUIRED: 'REPLACEMENT_NOT_REQUIRED',
  /** The unit conversion of a source's mapping was changed (entityId = the source); newValue names the units, never a payload. */
  CONVERSION_CHANGED: 'CONVERSION_CHANGED',
  /** The missing-reading scan found days without a reading (entityId = the source). A day waived by a person is GAP_WAIVE. */
  GAP_SCAN: 'GAP_SCAN',
  GAP_WAIVE: 'GAP_WAIVE',
  /** The monitoring work around the meter integration: alerts (entityId = the alert) and the unified exception queue (entityId = the exception). */
  ALERT_ACKNOWLEDGE: 'ALERT_ACKNOWLEDGE',
  ALERT_RESOLVE: 'ALERT_RESOLVE',
  /** An alert somebody had acknowledged got worse (a higher severity) and was opened again. */
  ALERT_REOPEN: 'ALERT_REOPEN',
  EXCEPTION_ASSIGN: 'EXCEPTION_ASSIGN',
  EXCEPTION_RESOLVE: 'EXCEPTION_RESOLVE',
  EXCEPTION_DISMISS: 'EXCEPTION_DISMISS',
  EXCEPTION_REOPEN: 'EXCEPTION_REOPEN',
  EXCEPTION_RETRY: 'EXCEPTION_RETRY',
  BATCH_RETRY: 'BATCH_RETRY',
} as const;

/** The `action` verbs written under AUDIT_MODULE.METER_READING by the recovery work (`entityId` = the reading): a stored reading that could not be linked was re-evaluated against the
 *  mappings and assignments as they are now, a duplicate of an existing reading was set aside, a different value was quarantined as a conflict, or a verified meter event cleared a flag. */
export const READING_RECOVERY_AUDIT_ACTION = {
  REPROCESS: 'REPROCESS',
  REPROCESS_DUPLICATE: 'REPROCESS_DUPLICATE',
  REPROCESS_CONFLICT: 'REPROCESS_CONFLICT',
  EVENT_REEVALUATE: 'EVENT_REEVALUATE',
  /** A reading's value was corrected and the checks were run again on it (it stays pending). */
  RECHECK: 'RECHECK',
} as const;

/** The `action` verbs of a post-billing adjustment, written under AUDIT_MODULE.BILLING_MANAGEMENT with the ADJUSTMENT as `entityId` (the bill itself is never changed, so nothing is written for it). */
export const BILL_ADJUSTMENT_AUDIT_ACTION = {
  CREATE: 'ADJUSTMENT_CREATE',
  SUBMIT: 'ADJUSTMENT_SUBMIT',
  APPROVE: 'ADJUSTMENT_APPROVE',
  REJECT: 'ADJUSTMENT_REJECT',
  CANCEL: 'ADJUSTMENT_CANCEL',
} as const;

/** The `action` verbs written under AUDIT_MODULE.METER for the life of a sub meter on a unit (`entityId` = the sub meter): mapped to a unit,
 *  taken off it, replaced by another meter, commissioned. The plain CREATE / UPDATE verbs keep recording edits of the meter's own details. */
export const METER_AUDIT_ACTION = {
  MAP: 'MAP',
  UNMAP: 'UNMAP',
  REPLACE: 'REPLACE',
  COMMISSION: 'COMMISSION',
  /** A reading that was never recorded for an assignment (the final reading of a meter that came off a unit, the opening reading of one that took it over) was filled in
   *  afterwards. `entityId` = the sub meter; `newValue` carries the assignment, the reading(s) and the reason. */
  RECORD_READING: 'RECORD_READING',
  /** A reset / roll-over / baseline correction of a sub meter's register was proposed, verified by a second person, or rejected (`entityId` = the sub meter; `newValue` carries the event). */
  EVENT_PROPOSE: 'EVENT_PROPOSE',
  EVENT_VERIFY: 'EVENT_VERIFY',
  EVENT_REJECT: 'EVENT_REJECT',
} as const;

/** The `action` verbs of the SELF-SERVICE password flow (AuthService.changePassword), written under AUDIT_MODULE.USERS for a
 *  staff user or AUDIT_MODULE.CUSTOMERS for a portal account, with the account itself as `entityId`. They are credential
 *  events, so their `newValue` never holds a password or a hash. The admin-triggered credential actions
 *  (ADMIN_RESET_PASSWORD, DISABLE_SIGNIN_ACCESS, REVOKE_SESSIONS) keep writing the strings already stored in
 *  `audit_logs.action`. */
/** The `action` verbs of the SECURITY events (AUDIT_MODULE.SECURITY, written by SecurityEventService). `entityId` is the account concerned when there is one. */
export const SECURITY_EVENT = {
  /** A sign-in was refused (wrong credentials). Recorded at most once a minute per account and client, so an attack cannot flood the trail. */
  LOGIN_FAILED: 'LOGIN_FAILED',
  /** A client was refused for an account after too many failures. */
  ACCOUNT_LOCKED: 'ACCOUNT_LOCKED',
  /** An account went into protected mode: too many failures from too many clients, so only clients that signed in before may still try. */
  ACCOUNT_PROTECTED: 'ACCOUNT_PROTECTED',
  /** A client IP was locked for every account. */
  IP_LOCKED: 'IP_LOCKED',
  /** An administrator (or the maintenance tool) cleared an account's lock-out counters. */
  SIGNIN_UNLOCKED: 'SIGNIN_UNLOCKED',
  /** A refresh token that was already used (or revoked) was presented: the whole session was ended. */
  REFRESH_REPLAY_DETECTED: 'REFRESH_REPLAY_DETECTED',
  /** A signed-in user was refused (403) by the authorization guards. Recorded at most once a minute per user and route. */
  ACCESS_DENIED: 'ACCESS_DENIED',
  /** The CORRECT password was presented for an account whose status currently refuses sign-in (a deactivated staff
   *  account; an overdue customer account) — the authenticated identity is confirmed, only its standing is refused
   *  (AuthService.login's own "authenticated identity, refused standing" distinction). Deliberately separate from
   *  LOGIN_FAILED, which never confirms a credential for the account it names: this one means whoever tried it
   *  already knows the real password, which is worth an operator's attention on its own (a departed employee's
   *  credentials, for example) even though the client-facing 403 already says the account is disabled — no new
   *  information reaches the client either way, this only adds server-side visibility. */
  SIGNIN_BLOCKED_ACCOUNT_STATUS: 'SIGNIN_BLOCKED_ACCOUNT_STATUS',
  MFA_ENROLLED: 'MFA_ENROLLED',
  MFA_DISABLED: 'MFA_DISABLED',
  MFA_VERIFY_FAILED: 'MFA_VERIFY_FAILED',
  MFA_RECOVERY_CODE_USED: 'MFA_RECOVERY_CODE_USED',
  MFA_RECOVERY_CODES_REGENERATED: 'MFA_RECOVERY_CODES_REGENERATED',
  MFA_RESET_BY_ADMINISTRATOR: 'MFA_RESET_BY_ADMINISTRATOR',
  PASSWORD_RECOVERY_REQUESTED: 'PASSWORD_RECOVERY_REQUESTED',
  PASSWORD_RECOVERY_COMPLETED: 'PASSWORD_RECOVERY_COMPLETED',
  PASSWORD_RECOVERY_FAILED: 'PASSWORD_RECOVERY_FAILED',
  AUDIT_EXPORTED: 'AUDIT_EXPORTED',
  AUDIT_INTEGRITY_FAILED: 'AUDIT_INTEGRITY_FAILED',
} as const;

export const AUDIT_CREDENTIAL_ACTION = {
  /** The signed-in account changed its OWN password (its current password was verified first). */
  CHANGE_PASSWORD: 'CHANGE_PASSWORD',
  /** A password change was refused because the current password was wrong; `newValue.locked` says whether that very
   *  failure tripped the sign-in lock-out. Attempts refused while the account is already locked are logged, not audited. */
  CHANGE_PASSWORD_FAILED: 'CHANGE_PASSWORD_FAILED',
};
