/** The languages an e-mail template is written in. A template is one row per (key, locale). */
export const EMAIL_LOCALES = ['en', 'ar'] as const;
export type EmailLocale = (typeof EMAIL_LOCALES)[number];
export const DEFAULT_EMAIL_LOCALE: EmailLocale = 'en';

/** Languages written right to left: the message gets `dir="rtl"` and right-aligned text. */
const RTL_LOCALES: ReadonlySet<string> = new Set(['ar']);
export const isRtlLocale = (locale: string): boolean => RTL_LOCALES.has(locale);

/** The built-in templates the system itself sends (the invitation messages, password recovery, the customer activation links and the
 *  workflow notices). They are "system" templates: they always exist (built-in defaults are written on first start), their key and
 *  language cannot be changed, and an inactive or missing one falls back to the built-in default so that a message can never be blocked
 *  by an edited or switched-off template. Which BUSINESS EVENT sends which template is not decided here: see email-events.ts (the event
 *  catalogue) and the email_event_bindings table (the assignment an administrator can change). */
export const SYSTEM_TEMPLATE_KEY = {
  STAFF_INVITATION: 'STAFF_INVITATION',
  CUSTOMER_INVITATION: 'CUSTOMER_INVITATION',
  /** The customer's invitation when a Security Deposit is required: the same link, plus the deposit details and what happens next. */
  CUSTOMER_DEPOSIT_INVITATION: 'CUSTOMER_DEPOSIT_INVITATION',
  INVITATION_RESENT: 'INVITATION_RESENT',
  INVITATION_EXPIRED: 'INVITATION_EXPIRED',
  ACCOUNT_ACTIVATED: 'ACCOUNT_ACTIVATED',
  /** X2: self-service "forgot password" — a single-use link, requested by the account holder, never by an
   *  administrator (that is ADMIN_RESET_PASSWORD, a different flow with no e-mail of its own). */
  PASSWORD_RECOVERY: 'PASSWORD_RECOVERY',
  /** The activation link a customer gets when the account-invitation module does not handle that customer (no Security Deposit raised). */
  CUSTOMER_ACTIVATION: 'CUSTOMER_ACTIVATION',
  /** The same, when a Security Deposit is raised. */
  CUSTOMER_SECURITY_DEPOSIT: 'CUSTOMER_SECURITY_DEPOSIT',
  /** Staff notice: an approval level's SLA deadline has passed. */
  WORKFLOW_SLA_BREACH: 'WORKFLOW_SLA_BREACH',
  /** Staff notice: an approval was escalated to the next level. */
  WORKFLOW_ESCALATION: 'WORKFLOW_ESCALATION',
  /** Staff notice: an integration or meter-reading problem needs attention (Integration Monitoring). */
  INTEGRATION_ALERT: 'INTEGRATION_ALERT',
} as const;
export type SystemTemplateKey = (typeof SYSTEM_TEMPLATE_KEY)[keyof typeof SYSTEM_TEMPLATE_KEY];
export const SYSTEM_TEMPLATE_KEYS: ReadonlySet<string> = new Set<string>(Object.values(SYSTEM_TEMPLATE_KEY));

/** A template key: upper-case words joined by underscores, 3 to 60 characters. */
export const TEMPLATE_KEY_PATTERN = /^[A-Z][A-Z0-9_]{2,59}$/;

/** The values a template may use as `{{name}}`. Anything else in a template is refused when it is saved. */
export const TEMPLATE_PLACEHOLDER = {
  FIRST_NAME: 'firstName',
  LAST_NAME: 'lastName',
  EMAIL: 'email',
  INVITED_BY: 'invitedBy',
  INVITATION_LINK: 'invitationLink',
  EXPIRY_TIME: 'expiryTime',
  COMPANY_NAME: 'companyName',
  SIGN_IN_LINK: 'signInLink',
  BUTTON_COLOR: 'buttonColor',
  CUSTOMER_REFERENCE: 'customerReference',
  DEPOSIT_AMOUNT: 'depositAmount',
  RECOVERY_LINK: 'recoveryLink',
  CUSTOMER_NAME: 'customerName',
  ACTIVATION_LINK: 'activationLink',
  WORKFLOW_TYPE_LABEL: 'workflowTypeLabel',
  BUSINESS_OBJECT_ID: 'businessObjectId',
  LEVEL_NUMBER: 'levelNumber',
  FROM_LEVEL: 'fromLevel',
  TO_LEVEL: 'toLevel',
  SLA_DUE_TIME: 'slaDueTime',
  NEW_SLA_DUE_TIME: 'newSlaDueTime',
  ALERT_TITLE: 'alertTitle',
  ALERT_MESSAGE: 'alertMessage',
  ALERT_SEVERITY: 'alertSeverity',
  ALERT_SOURCE: 'alertSource',
  ALERT_OPENED_AT: 'alertOpenedAt',
} as const;
export type TemplatePlaceholder = (typeof TEMPLATE_PLACEHOLDER)[keyof typeof TEMPLATE_PLACEHOLDER];

/** What each placeholder stands for — shown next to the editor, in the order they are listed. */
export const TEMPLATE_PLACEHOLDER_INFO: ReadonlyArray<{ name: TemplatePlaceholder; description: string }> = [
  { name: TEMPLATE_PLACEHOLDER.FIRST_NAME, description: "The recipient's first name" },
  { name: TEMPLATE_PLACEHOLDER.LAST_NAME, description: "The recipient's last name" },
  { name: TEMPLATE_PLACEHOLDER.EMAIL, description: 'The e-mail address the message is sent to' },
  { name: TEMPLATE_PLACEHOLDER.INVITED_BY, description: 'The name of the administrator who sent the invitation' },
  { name: TEMPLATE_PLACEHOLDER.INVITATION_LINK, description: 'The single-use link that accepts the invitation' },
  { name: TEMPLATE_PLACEHOLDER.EXPIRY_TIME, description: 'When the invitation link stops working, e.g. "in 24 hours (until 12 Nov 2026, 14:35 UTC)"' },
  { name: TEMPLATE_PLACEHOLDER.COMPANY_NAME, description: 'The company name set in Email Templates settings' },
  { name: TEMPLATE_PLACEHOLDER.SIGN_IN_LINK, description: 'The link to the sign-in page (used by the "Account Activated" message)' },
  {
    name: TEMPLATE_PLACEHOLDER.BUTTON_COLOR,
    description: 'The primary button colour from the e-mail settings, for a button cell: bgcolor="{{buttonColor}}"',
  },
  { name: TEMPLATE_PLACEHOLDER.CUSTOMER_REFERENCE, description: "The customer's reference number (the deposit message)" },
  { name: TEMPLATE_PLACEHOLDER.DEPOSIT_AMOUNT, description: 'The Security Deposit amount, e.g. "AED 1,000.00" (the deposit message)' },
  { name: TEMPLATE_PLACEHOLDER.RECOVERY_LINK, description: 'The single-use link that resets the password (the password-recovery message)' },
  { name: TEMPLATE_PLACEHOLDER.CUSTOMER_NAME, description: "The customer's full name (the customer activation messages)" },
  { name: TEMPLATE_PLACEHOLDER.ACTIVATION_LINK, description: 'The single-use link that sets the customer\'s password and activates the account (the customer activation messages)' },
  { name: TEMPLATE_PLACEHOLDER.WORKFLOW_TYPE_LABEL, description: 'What is waiting for approval, e.g. "Tariff" (the approval notices)' },
  { name: TEMPLATE_PLACEHOLDER.BUSINESS_OBJECT_ID, description: 'The number of the item waiting for approval (the approval notices)' },
  { name: TEMPLATE_PLACEHOLDER.LEVEL_NUMBER, description: 'The approval level the item is waiting at, counted from 1 (the overdue notice)' },
  { name: TEMPLATE_PLACEHOLDER.FROM_LEVEL, description: 'The approval level that missed its deadline, counted from 1 (the escalation notice)' },
  { name: TEMPLATE_PLACEHOLDER.TO_LEVEL, description: 'The approval level the item moved to, counted from 1 (the escalation notice)' },
  { name: TEMPLATE_PLACEHOLDER.SLA_DUE_TIME, description: "The level's deadline, in the recipient's own time zone and date format (the overdue notice)" },
  { name: TEMPLATE_PLACEHOLDER.NEW_SLA_DUE_TIME, description: "The new level's deadline, in the recipient's own time zone and date format (the escalation notice)" },
  { name: TEMPLATE_PLACEHOLDER.ALERT_TITLE, description: 'The short title of the alert, e.g. "Reading source failing" (the integration alert)' },
  { name: TEMPLATE_PLACEHOLDER.ALERT_MESSAGE, description: 'What happened and what to do about it (the integration alert)' },
  { name: TEMPLATE_PLACEHOLDER.ALERT_SEVERITY, description: 'How serious it is: Critical, High, Medium or Low (the integration alert)' },
  { name: TEMPLATE_PLACEHOLDER.ALERT_SOURCE, description: 'The integration or reading source the alert is about (the integration alert)' },
  { name: TEMPLATE_PLACEHOLDER.ALERT_OPENED_AT, description: "When the alert was raised, in the recipient's own time zone and date format (the integration alert)" },
];
export const TEMPLATE_PLACEHOLDER_NAMES: ReadonlySet<string> = new Set<string>(Object.values(TEMPLATE_PLACEHOLDER));

/** Where the web application receives the single-use links the e-mails carry (appended to STAFF_PORTAL_URL / CUSTOMER_PORTAL_URL). */
export const RECOVERY_WEB_PATH = '/reset-password';
export const CUSTOMER_ACTIVATION_WEB_PATH = '/activate';

export const EMAIL_TEMPLATE_LIMITS = {
  NAME_MAX: 120,
  SUBJECT_MAX: 300,
  BODY_MAX: 100_000,
} as const;

/** The company name shown in the header and footer of every e-mail is a SYSTEM attribute (Platform Settings). The row is created the first time an
 *  administrator saves it — nothing is written to the database before that — and until then the environment variable, then the default, is used. */
export const COMPANY_NAME_ATTRIBUTE_KEY = 'COMPANY_NAME';
export const COMPANY_NAME_ENV_KEY = 'COMPANY_NAME';
export const COMPANY_NAME_MAX_LENGTH = 120;
export const DEFAULT_COMPANY_NAME = 'CCB';

/** How the company-name row looks on the Attributes screen once an administrator has saved it. */
export const COMPANY_NAME_ATTRIBUTE_INFO = {
  label: 'Company name',
  description: 'The company name shown in the header and footer of every e-mail the system sends.',
  displayOrder: 900,
} as const;

/** The rest of the e-mail branding is stored the same way — SYSTEM attributes created the first time an administrator saves them (nothing is
 *  written to the database before that). An empty value means "use the default". The Attributes screen can edit them too, which is why every
 *  stored value is validated again when it is read (email-branding.ts, resolveBranding). */
export const EMAIL_BRANDING_ATTRIBUTE = {
  LOGO_URL: 'EMAIL_LOGO_URL',
  HEADER_COLOR: 'EMAIL_HEADER_COLOR',
  BUTTON_COLOR: 'EMAIL_BUTTON_COLOR',
  FOOTER_TEXT_EN: 'EMAIL_FOOTER_TEXT_EN',
  FOOTER_TEXT_AR: 'EMAIL_FOOTER_TEXT_AR',
} as const;

/** Label, description and position of each branding attribute row, as the Attributes screen shows them. */
export const EMAIL_BRANDING_ATTRIBUTE_INFO: Record<(typeof EMAIL_BRANDING_ATTRIBUTE)[keyof typeof EMAIL_BRANDING_ATTRIBUTE], { label: string; description: string; displayOrder: number }> = {
  EMAIL_LOGO_URL: { label: 'E-mail logo address', description: 'The https address of the logo shown in the header of every e-mail the system sends. Empty: the company name is shown instead.', displayOrder: 901 },
  EMAIL_HEADER_COLOR: { label: 'E-mail header colour', description: 'The header colour of every e-mail, as #RRGGBB. Empty: the default.', displayOrder: 902 },
  EMAIL_BUTTON_COLOR: { label: 'E-mail button colour', description: 'The primary button colour of every e-mail, as #RRGGBB (dark enough for its white label). Empty: the default.', displayOrder: 903 },
  EMAIL_FOOTER_TEXT_EN: { label: 'E-mail footer text (English)', description: 'The footer sentence of English e-mails. Empty: the built-in sentence.', displayOrder: 904 },
  EMAIL_FOOTER_TEXT_AR: { label: 'E-mail footer text (Arabic)', description: 'The footer sentence of Arabic e-mails. Empty: the built-in sentence.', displayOrder: 905 },
};

/** The `module_name` written on audit rows of this module (the Audit Logs screen turns it into "Email Templates"). */
export const EMAIL_TEMPLATE_AUDIT_MODULE = 'email_templates';

export const EMAIL_TEMPLATE_AUDIT_ACTION = {
  CREATED: 'EMAIL_TEMPLATE_CREATED',
  UPDATED: 'EMAIL_TEMPLATE_UPDATED',
  ACTIVATED: 'EMAIL_TEMPLATE_ACTIVATED',
  DEACTIVATED: 'EMAIL_TEMPLATE_DEACTIVATED',
  RESET: 'EMAIL_TEMPLATE_RESET',
  TEST_SENT: 'EMAIL_TEMPLATE_TEST_SENT',
  /** A past version was made current again (EmailTemplateService.restoreVersion) — the content it replaced was
   *  itself saved as a new version first, so this is never destructive. */
  RESTORED: 'EMAIL_TEMPLATE_RESTORED',
  /** The company name, logo, colours or footer text changed (the audit row lists which). */
  SETTINGS_CHANGED: 'EMAIL_SETTINGS_CHANGED',
} as const;

export const EMAIL_TEMPLATE_MESSAGE = {
  NOT_FOUND: 'Email template not found',
  KEY_TAKEN: 'A template for this key and language already exists',
  KEY_INVALID: 'The key must be upper-case letters, digits and underscores, start with a letter and be 3 to 60 characters long',
  SYSTEM_KEY_LOCKED: 'The key and language of a built-in template cannot be changed',
  NOT_SYSTEM: 'Only a built-in template can be reset to its default',
  NO_DEFAULT: 'There is no built-in default for this template',
  SANITIZER_MISSING:
    'The HTML sanitizer is not installed on the server (npm package "sanitize-html"), so template HTML cannot be saved, previewed or sent as a test until it is.',
  UNKNOWN_PLACEHOLDERS: (names: string[]): string =>
    `Unknown placeholder${names.length === 1 ? '' : 's'}: ${names.map((name) => `{{${name}}}`).join(', ')}`,
  EMPTY_BODY: 'The message body is empty once its HTML has been cleaned',
  NO_ADDRESS: 'Your account has no e-mail address to send the test to',
  VERSION_NOT_FOUND: 'That version of this template no longer exists',
} as const;
