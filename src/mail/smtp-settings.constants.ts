/**
 * Audit `moduleName`/`action` for the SMTP Platform Settings screen (Phase 5). Kept with this module — not
 * added to `audit.constants.ts` (`AUDIT_MODULE`/`AUDIT_ACTION`) — the same "module-specific verbs stay with
 * their module" convention that file's own doc comment already describes for e.g. `TariffAuditAction`.
 */
export const SMTP_SETTINGS_AUDIT_MODULE = 'smtp_settings';

export const SMTP_SETTINGS_AUDIT_ACTION = {
  /** A field was changed (host/port/user/from and/or the password). The audit payload never carries the
   *  password value itself — only `passwordChanged: true` when it was part of the request. */
  UPDATE_CONFIG: 'UPDATE_CONFIG',
  /** An admin asked for a test message to be sent using whatever config (DB override or env fallback) is
   *  currently active. Recorded once per attempt, success or failure, with the recipient masked. */
  TEST_EMAIL_SENT: 'TEST_EMAIL_SENT',
  TEST_EMAIL_FAILED: 'TEST_EMAIL_FAILED',
};
