/** The `module_name` written on audit rows of this module (the Audit Logs screen turns it into its display name). Distinct from
 *  `EMAIL_TEMPLATE_AUDIT_MODULE` ('email_templates') — this is the application's own UI branding, a separate settings surface. */
export const APP_BRANDING_AUDIT_MODULE = 'app_branding';

export const APP_BRANDING_AUDIT_ACTION = {
  /** The company name, logo or favicon changed (the audit row lists which). */
  SETTINGS_CHANGED: 'APP_BRANDING_SETTINGS_CHANGED',
} as const;
