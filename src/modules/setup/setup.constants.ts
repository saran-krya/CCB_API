/** The environment variable that FIXES the one-time setup token (otherwise the token is DERIVED from JWT_SECRET and the current time window, and printed to the API's log: see SetupTokenService). */
export const SETUP_TOKEN_ENV_KEY = 'INITIAL_SETUP_TOKEN';
/** How long (hours) a derived setup token's window lasts: a token printed in a window works for that window and the next. */
export const SETUP_TOKEN_TTL_ENV_KEY = 'SETUP_TOKEN_TTL_HOURS';
export const SETUP_TOKEN_DEFAULT_TTL_HOURS = 24;
export const SETUP_TOKEN_MAX_TTL_HOURS = 168;
export const SETUP_TOKEN_MIN_LENGTH = 16;
export const SETUP_TOKEN_MAX_LENGTH = 200;

/** The steps of the initial setup, in order. */
export const SETUP_STEP = {
  APPLICATION: 'application',
  SECURITY: 'security',
  INFRASTRUCTURE: 'infrastructure',
  GLOBAL_SETTINGS: 'global-settings',
  /** The platform's own administrator (SYSTEM_ADMIN) — created by the SUPER_ADMIN, before the business administrator. */
  SYSTEM_ADMIN: 'system-admin',
  BUSINESS_ADMIN: 'business-admin',
  REVIEW: 'review',
} as const;
export type SetupStepKey = (typeof SETUP_STEP)[keyof typeof SETUP_STEP];

/** How one check stands. `required` checks that are not `ok` keep the setup from completing; `warning` is optional and only worth a look. */
export const SETUP_CHECK_STATUS = {
  OK: 'ok',
  WARNING: 'warning',
  ACTION_REQUIRED: 'action-required',
} as const;
export type SetupCheckStatus = (typeof SETUP_CHECK_STATUS)[keyof typeof SETUP_CHECK_STATUS];

/** The `action` verbs written under AUDIT_MODULE.SETUP. Never carries a password, a token or any secret. */
export const SETUP_AUDIT_ACTION = {
  INITIAL_SUPER_ADMIN_CREATED: 'INITIAL_SUPER_ADMIN_CREATED',
  INITIAL_SUPER_ADMIN_REFUSED: 'INITIAL_SUPER_ADMIN_REFUSED',
  BUSINESS_ADMIN_CREATED: 'BUSINESS_ADMIN_CREATED',
  BUSINESS_ADMIN_EMAIL_CHANGED: 'BUSINESS_ADMIN_EMAIL_CHANGED',
  SYSTEM_ADMIN_CREATED: 'SYSTEM_ADMIN_CREATED',
  SYSTEM_ADMIN_EMAIL_CHANGED: 'SYSTEM_ADMIN_EMAIL_CHANGED',
  SETUP_COMPLETED: 'SETUP_COMPLETED',
} as const;

/** Refusals of the system administrator part of the setup (the words an administrator reads). */
export const SETUP_MESSAGE = {
  SYSTEM_ADMIN_EXISTS:
    'This installation already has a system administrator. Further system administrators are added by the super administrator under System Administration → System users.',
  SYSTEM_ADMIN_POLICY_INCOMPLETE:
    'The SYSTEM_ADMIN role is not ready: its system policy grants no permission yet, because the permission catalogue has not been synchronised into it. Restart the API once so that it is, then try again.',
  NOT_A_SYSTEM_ADMIN: 'This account is not a system administrator.',
  NOT_A_BUSINESS_ADMIN: 'This account is not a business administrator.',
} as const;
