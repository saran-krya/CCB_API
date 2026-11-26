/** The `module_name` written on the audit rows of event assignments (the Audit Logs screen turns it into a readable name). */
export const EMAIL_EVENT_AUDIT_MODULE = 'email_event_bindings';

export const EMAIL_EVENT_AUDIT_ACTION = {
  /** The template an event uses, or whether the event is switched on, was changed (the row lists both values before and after). */
  BINDING_CHANGED: 'EMAIL_EVENT_BINDING_CHANGED',
  /** An administrator sent themselves a test of an event's message. */
  TEST_SENT: 'EMAIL_EVENT_TEST_SENT',
} as const;

/** How long an event's assignment is kept in memory. An assignment saved on one API instance is seen by the others within this time at most
 *  (the instance that saved it forgets it at once), so a change never waits longer than this to take effect anywhere. */
export const EMAIL_EVENT_BINDING_CACHE_TTL_MS = 20_000;

/** How many assignment changes the history of one event lists. */
export const EMAIL_EVENT_HISTORY_LIMIT = 50;

/** The window of the "sent / failed" counts on the Event Assignments screen. */
export const EMAIL_EVENT_STATS_WINDOW_HOURS = 24;

/** What a send of an event's message ended in. Stored in `task_run_logs.outcome`. */
export const EMAIL_DELIVERY_OUTCOME = {
  SENT: 'sent',
  FAILED: 'failed',
  /** Nothing was sent, on purpose: the event is switched off, a notification preference says no, or the event is reserved. */
  SKIPPED: 'skipped',
} as const;
export type EmailDeliveryOutcome = (typeof EMAIL_DELIVERY_OUTCOME)[keyof typeof EMAIL_DELIVERY_OUTCOME];

/** Why a message was deliberately not sent. */
export const EMAIL_SKIP_REASON = {
  DISABLED: 'disabled',
  POLICY: 'policy',
  RESERVED: 'reserved',
} as const;
export type EmailSkipReason = (typeof EMAIL_SKIP_REASON)[keyof typeof EMAIL_SKIP_REASON];

export const EMAIL_EVENT_MESSAGE = {
  UNKNOWN_EVENT: 'Unknown e-mail event',
  RESERVED: 'This e-mail event has no business trigger yet: it sends nothing and no template can be assigned to it',
  MANDATORY: 'This e-mail event is mandatory and cannot be switched off',
  NOTHING_TO_CHANGE: 'Give a template key, an enabled flag, or both',
  TEMPLATE_NOT_FOUND: (key: string): string => `There is no e-mail template with the key ${key}`,
  TABLE_MISSING:
    'The e-mail event assignments are not installed on this server yet: apply migration 1799100000000 (it starts with the API unless DB_MIGRATIONS_RUN=false)',
  /** One message per unsupported placeholder group: names the placeholders and the event that cannot supply them. */
  INCOMPATIBLE: (placeholders: string[], eventLabel: string, eventCode: string): string =>
    `${placeholders.map((name) => `{{${name}}}`).join(', ')} ${placeholders.length === 1 ? 'is' : 'are'} not available to the event "${eventLabel}" (${eventCode}), which uses this template`,
  /** A mandatory event carries a value the recipient needs to finish something (a link, a reference, an amount): a template that drops it would send a message nobody can act on. */
  MISSING_PROTECTED: (placeholders: string[], eventLabel: string, eventCode: string): string =>
    `${placeholders.map((name) => `{{${name}}}`).join(', ')} must stay in the message: the event "${eventLabel}" (${eventCode}) is mandatory and the recipient needs ${placeholders.length === 1 ? 'it' : 'them'} to finish what the message is about`,
  /** The same, when the template is being assigned rather than edited. */
  MISSING_PROTECTED_ASSIGNMENT: (placeholders: string[], templateKey: string, eventLabel: string, eventCode: string): string =>
    `The template ${templateKey} cannot be assigned to "${eventLabel}" (${eventCode}): it leaves out ${placeholders.map((name) => `{{${name}}}`).join(', ')}, which the recipient needs to finish what the message is about`,
  /** In a preview or a test send tied to an event: the template would go out with a blank where these placeholders are. */
  INCOMPATIBLE_PREVIEW: (placeholders: string[], eventLabel: string, eventCode: string): string =>
    `${placeholders.map((name) => `{{${name}}}`).join(', ')} ${placeholders.length === 1 ? 'is' : 'are'} not supplied by the event "${eventLabel}" (${eventCode}), so the message would be sent with a blank in its place`,
  /** The same, when the template is being assigned rather than edited. */
  INCOMPATIBLE_ASSIGNMENT: (placeholders: string[], templateKey: string, eventLabel: string, eventCode: string): string =>
    `The template ${templateKey} cannot be assigned to "${eventLabel}" (${eventCode}): ${placeholders.map((name) => `{{${name}}}`).join(', ')} ${placeholders.length === 1 ? 'is' : 'are'} not supplied by that event`,
} as const;
