import { INVITATION_LIFETIME_HOURS, INVITATION_WEB_PATH } from '../account-invitation/account-invitation.constants';
import type { NotificationCategory } from '../settings/settings.constants';
import {
  CUSTOMER_ACTIVATION_WEB_PATH,
  EmailLocale,
  RECOVERY_WEB_PATH,
  SYSTEM_TEMPLATE_KEY,
  TEMPLATE_PLACEHOLDER,
  TEMPLATE_PLACEHOLDER_INFO,
  TEMPLATE_PLACEHOLDER_NAMES,
} from './email-template.constants';
import { describeDuration, formatExpiryTime } from './mail-text.util';
import { extractPlaceholders } from './template-renderer';

/**
 * The e-mail event catalogue — the ONE place that says which business events can send an e-mail, who receives it, which values the sender
 * supplies (the event's variable contract) and which built-in template it uses unless an administrator assigns another.
 *
 *  • Events are defined here, in code, because a business event only exists when some service actually raises it. They are never created
 *    from the screen.
 *  • Which TEMPLATE an event uses is NOT decided here (beyond the default): it is the event's row in `email_event_bindings`, which a
 *    SUPER_ADMIN changes in the Email Templates studio. A service never names a template key — it names an event and hands over the values
 *    (EmailDispatchService.sendForEvent).
 *  • A `reserved` event is a contract for a mail that has no business trigger yet. It can never send, and no template can be assigned to
 *    it, until the feature that raises it exists and the flag is cleared. Nothing in this file connects a reserved event to anything.
 *  • `mandatory` events (invitations, password recovery, the customer activation links) carry a link the recipient needs to finish
 *    something: configuration can change their wording but never switch them off.
 */

/**
 * Who administers an e-mail event and the templates it uses (docs/EMAIL_ARCHITECTURE.md). One SMTP connection serves everyone and is configured by the platform administrator alone;
 * what is SAID through it is split by ownership:
 *   - PLATFORM — system / authentication / account-lifecycle / security mail: staff invitations and their reminders, account activation, password recovery. SUPER_ADMIN only.
 *   - BUSINESS — customer, billing, workflow (approval) and operations mail. BUSINESS_ADMIN, and any role it delegates the e-mail permissions to.
 * The SUPER_ADMIN may administer both (it holds every platform permission and, by design, the business ones too); the BUSINESS_ADMIN can never touch a platform event or template.
 */
export const EMAIL_EVENT_OWNER = {
  PLATFORM: 'PLATFORM',
  BUSINESS: 'BUSINESS',
} as const;
export type EmailEventOwner = (typeof EMAIL_EVENT_OWNER)[keyof typeof EMAIL_EVENT_OWNER];

/** Where an event belongs, for grouping on the Event Assignments screen. */
export const EMAIL_EVENT_MODULE = {
  ACCOUNTS: 'ACCOUNTS',
  SECURITY: 'SECURITY',
  CUSTOMERS: 'CUSTOMERS',
  WORKFLOW: 'WORKFLOW',
  BILLING: 'BILLING',
  SERVICE_AGREEMENTS: 'SERVICE_AGREEMENTS',
  METERS: 'METERS',
  FIELD_OPERATIONS: 'FIELD_OPERATIONS',
} as const;
export type EmailEventModule = (typeof EMAIL_EVENT_MODULE)[keyof typeof EMAIL_EVENT_MODULE];

/** The order the groups are listed in. */
export const EMAIL_EVENT_MODULE_ORDER: readonly EmailEventModule[] = [
  EMAIL_EVENT_MODULE.ACCOUNTS,
  EMAIL_EVENT_MODULE.SECURITY,
  EMAIL_EVENT_MODULE.CUSTOMERS,
  EMAIL_EVENT_MODULE.WORKFLOW,
  EMAIL_EVENT_MODULE.BILLING,
  EMAIL_EVENT_MODULE.SERVICE_AGREEMENTS,
  EMAIL_EVENT_MODULE.METERS,
  EMAIL_EVENT_MODULE.FIELD_OPERATIONS,
];

/** Who the message is for. */
export const EMAIL_EVENT_AUDIENCE = {
  STAFF_INVITEE: 'STAFF_INVITEE',
  CUSTOMER_INVITEE: 'CUSTOMER_INVITEE',
  INVITEE: 'INVITEE',
  ACCOUNT_HOLDER: 'ACCOUNT_HOLDER',
  CUSTOMER: 'CUSTOMER',
  APPROVER: 'APPROVER',
  OPERATIONS: 'OPERATIONS',
} as const;
export type EmailEventAudience = (typeof EMAIL_EVENT_AUDIENCE)[keyof typeof EMAIL_EVENT_AUDIENCE];

export const EMAIL_EVENT = {
  // ── Raised today ─────────────────────────────────────────────────────────────────────────────
  STAFF_INVITED: 'STAFF_INVITED',
  CUSTOMER_INVITED: 'CUSTOMER_INVITED',
  CUSTOMER_DEPOSIT_INVITED: 'CUSTOMER_DEPOSIT_INVITED',
  INVITATION_RESENT: 'INVITATION_RESENT',
  INVITATION_EXPIRED: 'INVITATION_EXPIRED',
  ACCOUNT_ACTIVATED: 'ACCOUNT_ACTIVATED',
  PASSWORD_RECOVERY_REQUESTED: 'PASSWORD_RECOVERY_REQUESTED',
  CUSTOMER_ACTIVATION_LINK: 'CUSTOMER_ACTIVATION_LINK',
  CUSTOMER_DEPOSIT_PAYMENT_LINK: 'CUSTOMER_DEPOSIT_PAYMENT_LINK',
  WORKFLOW_SLA_BREACHED: 'WORKFLOW_SLA_BREACHED',
  WORKFLOW_ESCALATED: 'WORKFLOW_ESCALATED',
  INTEGRATION_ALERT: 'INTEGRATION_ALERT',
  // ── Reserved: a contract only, no business trigger yet ───────────────────────────────────────
  REGISTRATION_SUBMITTED: 'REGISTRATION_SUBMITTED',
  REGISTRATION_REJECTED: 'REGISTRATION_REJECTED',
  BILL_GENERATED: 'BILL_GENERATED',
  PAYMENT_RECEIPT: 'PAYMENT_RECEIPT',
  SERVICE_AGREEMENT_ACTIVATED: 'SERVICE_AGREEMENT_ACTIVATED',
  SERVICE_AGREEMENT_SUSPENDED: 'SERVICE_AGREEMENT_SUSPENDED',
  SERVICE_AGREEMENT_TERMINATED: 'SERVICE_AGREEMENT_TERMINATED',
  METER_READING_ANOMALY: 'METER_READING_ANOMALY',
  MISSING_DTU: 'MISSING_DTU',
  FIELD_INSPECTION_REQUESTED: 'FIELD_INSPECTION_REQUESTED',
  APPROVAL_REQUESTED: 'APPROVAL_REQUESTED',
} as const;
export type EmailEventCode = (typeof EMAIL_EVENT)[keyof typeof EMAIL_EVENT];

/** The shape of an event code as it arrives in a URL or a body. */
export const EMAIL_EVENT_CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,79}$/;

/** What a preview or a test e-mail needs to write a sample value. */
export interface EmailSampleContext {
  locale: EmailLocale;
  /** The web application's public address (STAFF_PORTAL_URL / CUSTOMER_PORTAL_URL), without a trailing slash. */
  portalBaseUrl: string;
  /** The moment the sample links are said to start working from. */
  now: Date;
}

export interface EmailEventVariable {
  /** The placeholder name, as written `{{name}}` in a template. */
  name: string;
  /** A required value must be supplied (and not blank) or the e-mail is not sent. An optional one that is missing renders as nothing and is logged. */
  required: boolean;
  description: string;
  /** What a preview or a test e-mail puts in its place. A link is a sample that does not work. */
  sample: (context: EmailSampleContext) => string;
}

export interface EmailEventDefinition {
  code: EmailEventCode;
  /** Who administers the wording and the assignment of this event's e-mail: the platform administrator (SUPER_ADMIN: system, authentication, account and security mail) or the business administrator (BUSINESS_ADMIN: customer, billing, workflow and operations mail). Ownership is a property of the event, so a new event states it where it is defined. */
  owner: EmailEventOwner;
  module: EmailEventModule;
  /** The name shown on the screen (English; the web application translates it by code). */
  label: string;
  /** When the event fires, in a sentence (English; translated by code on the screen). */
  description: string;
  audience: EmailEventAudience;
  variables: readonly EmailEventVariable[];
  /** The built-in template used until an administrator assigns another; null for a reserved event (it has none). */
  defaultTemplateKey: string | null;
  /** A mandatory event cannot be switched off. */
  mandatory: boolean;
  /** True for a contract with no business trigger yet: it never sends and no template can be assigned. */
  reserved: boolean;
  /** The label of this mail in the send log (`email:<purpose>` in the task run log) — unchanged from before the catalogue existed. */
  mailPurpose: string;
  /** A staff notification asks NotificationPolicyService (system switch + the recipient's own preference) before it is sent. Customer and
   *  transactional mail has none, and so can never be blocked by a staff preference. */
  notificationPolicy?: { category: NotificationCategory; channel: 'email' };
}

// ── The values an e-mail can carry, with a sample of each ───────────────────────────────────────────────────────────────────────────────────

const SAMPLE_LINK_TOKEN = 'SAMPLE-LINK-THAT-DOES-NOT-WORK';
const HOUR_MS = 60 * 60 * 1000;
/** How long a password-recovery link works (PASSWORD_RECOVERY_LIFETIME_HOURS in password-recovery.service.ts). */
const RECOVERY_SAMPLE_LIFETIME_HOURS = 1;
/** How long a directly-sent customer activation link works unless ACTIVATION_TOKEN_EXPIRY says otherwise. */
const ACTIVATION_SAMPLE_DURATION = '48h';

type Sample = (context: EmailSampleContext) => string;

const arabic = (context: EmailSampleContext): boolean => context.locale === 'ar';

function sampleDateTime(context: EmailSampleContext, hoursAhead: number): string {
  const formatter = new Intl.DateTimeFormat(arabic(context) ? 'ar-AE' : 'en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'UTC',
  });
  return `${formatter.format(new Date(context.now.getTime() + hoursAhead * HOUR_MS))} UTC`;
}

/** A sample for every placeholder an active event can use. (companyName and buttonColor are the branding's, supplied by the renderer.) */
const SAMPLE: Readonly<Record<string, Sample>> = {
  [TEMPLATE_PLACEHOLDER.FIRST_NAME]: (c) => (arabic(c) ? 'سارة' : 'Sara'),
  [TEMPLATE_PLACEHOLDER.LAST_NAME]: (c) => (arabic(c) ? 'أحمد' : 'Ahmed'),
  [TEMPLATE_PLACEHOLDER.EMAIL]: () => 'sara.ahmed@example.com',
  [TEMPLATE_PLACEHOLDER.INVITED_BY]: (c) => (arabic(c) ? 'مدير النظام' : 'System Administrator'),
  [TEMPLATE_PLACEHOLDER.INVITATION_LINK]: (c) => `${c.portalBaseUrl}${INVITATION_WEB_PATH.ACCEPT}?token=${SAMPLE_LINK_TOKEN}`,
  [TEMPLATE_PLACEHOLDER.EXPIRY_TIME]: (c) => formatExpiryTime(new Date(c.now.getTime() + INVITATION_LIFETIME_HOURS * HOUR_MS), INVITATION_LIFETIME_HOURS, c.locale),
  [TEMPLATE_PLACEHOLDER.SIGN_IN_LINK]: (c) => `${c.portalBaseUrl}${INVITATION_WEB_PATH.SIGN_IN}`,
  [TEMPLATE_PLACEHOLDER.CUSTOMER_REFERENCE]: () => 'CUST-000123',
  [TEMPLATE_PLACEHOLDER.DEPOSIT_AMOUNT]: () => 'AED 1,000.00',
  [TEMPLATE_PLACEHOLDER.RECOVERY_LINK]: (c) => `${c.portalBaseUrl}${RECOVERY_WEB_PATH}?token=${SAMPLE_LINK_TOKEN}`,
  [TEMPLATE_PLACEHOLDER.CUSTOMER_NAME]: (c) => (arabic(c) ? 'سارة أحمد' : 'Sara Ahmed'),
  [TEMPLATE_PLACEHOLDER.ACTIVATION_LINK]: (c) => `${c.portalBaseUrl}${CUSTOMER_ACTIVATION_WEB_PATH}?token=${SAMPLE_LINK_TOKEN}`,
  [TEMPLATE_PLACEHOLDER.WORKFLOW_TYPE_LABEL]: () => 'Tariff',
  [TEMPLATE_PLACEHOLDER.BUSINESS_OBJECT_ID]: () => '1024',
  [TEMPLATE_PLACEHOLDER.LEVEL_NUMBER]: () => '2',
  [TEMPLATE_PLACEHOLDER.FROM_LEVEL]: () => '1',
  [TEMPLATE_PLACEHOLDER.TO_LEVEL]: () => '2',
  [TEMPLATE_PLACEHOLDER.SLA_DUE_TIME]: (c) => sampleDateTime(c, -2),
  [TEMPLATE_PLACEHOLDER.NEW_SLA_DUE_TIME]: (c) => sampleDateTime(c, 48),
  [TEMPLATE_PLACEHOLDER.ALERT_TITLE]: (c) => (arabic(c) ? 'مصدر القراءات متوقف' : 'Reading source failing'),
  [TEMPLATE_PLACEHOLDER.ALERT_MESSAGE]: (c) =>
    arabic(c) ? 'فشلت آخر ثلاث محاولات لسحب القراءات. راجع بيانات الاعتماد أو اتصال المصدر.' : 'The last three attempts to pull readings failed. Check the source credentials or its connection.',
  [TEMPLATE_PLACEHOLDER.ALERT_SEVERITY]: (c) => (arabic(c) ? 'حرج' : 'Critical'),
  [TEMPLATE_PLACEHOLDER.ALERT_SOURCE]: () => 'Emicool REST',
  [TEMPLATE_PLACEHOLDER.ALERT_OPENED_AT]: (c) => sampleDateTime(c, -1),
};

const describePlaceholder = (name: string): string => TEMPLATE_PLACEHOLDER_INFO.find((info) => info.name === name)?.description ?? name;

const variable = (name: string, required: boolean, sample?: Sample): EmailEventVariable => {
  const resolved = sample ?? SAMPLE[name];
  if (!resolved) throw new Error(`No sample value is defined for the e-mail variable "${name}"`);
  return { name, required, description: describePlaceholder(name), sample: resolved };
};
const need = (name: string, sample?: Sample): EmailEventVariable => variable(name, true, sample);
const want = (name: string, sample?: Sample): EmailEventVariable => variable(name, false, sample);

/** A value of a reserved event's contract: its name is not a supported placeholder yet (it becomes one when the event is switched on). */
const futureVariable = (name: string, required: boolean, description: string, sample: string): EmailEventVariable => ({
  name,
  required,
  description,
  sample: () => sample,
});

const P = TEMPLATE_PLACEHOLDER;

/** What the three invitation-style messages (staff, customer, resent) all carry. */
const invitationValues = (): EmailEventVariable[] => [
  want(P.FIRST_NAME),
  want(P.LAST_NAME),
  want(P.EMAIL),
  want(P.INVITED_BY),
  need(P.INVITATION_LINK),
  want(P.EXPIRY_TIME),
];

const POLICY_APPROVALS = { category: 'approvals', channel: 'email' } as const satisfies { category: NotificationCategory; channel: 'email' };
const POLICY_METER_READINGS = { category: 'meterReadings', channel: 'email' } as const satisfies { category: NotificationCategory; channel: 'email' };

export const EMAIL_EVENTS: readonly EmailEventDefinition[] = [
  {
    code: EMAIL_EVENT.STAFF_INVITED,
    owner: EMAIL_EVENT_OWNER.PLATFORM,
    module: EMAIL_EVENT_MODULE.ACCOUNTS,
    label: 'Staff invitation sent',
    description: 'A staff account is created with an e-mail invitation. The recipient gets a single-use link to confirm the address and choose a password.',
    audience: EMAIL_EVENT_AUDIENCE.STAFF_INVITEE,
    variables: invitationValues(),
    defaultTemplateKey: SYSTEM_TEMPLATE_KEY.STAFF_INVITATION,
    mandatory: true,
    reserved: false,
    mailPurpose: 'account invitation',
  },
  {
    code: EMAIL_EVENT.CUSTOMER_INVITED,
    owner: EMAIL_EVENT_OWNER.BUSINESS,
    module: EMAIL_EVENT_MODULE.ACCOUNTS,
    label: 'Customer invitation sent',
    description: "A customer's registration is approved. The customer gets a single-use link to choose a password and activate the account.",
    audience: EMAIL_EVENT_AUDIENCE.CUSTOMER_INVITEE,
    variables: invitationValues(),
    defaultTemplateKey: SYSTEM_TEMPLATE_KEY.CUSTOMER_INVITATION,
    mandatory: true,
    reserved: false,
    mailPurpose: 'account invitation',
  },
  {
    code: EMAIL_EVENT.CUSTOMER_DEPOSIT_INVITED,
    owner: EMAIL_EVENT_OWNER.BUSINESS,
    module: EMAIL_EVENT_MODULE.ACCOUNTS,
    label: 'Customer invitation sent (Security Deposit)',
    description: 'The same invitation when the approval also raises a Security Deposit: it carries the reference, the amount and what happens after the payment. A re-send of such an invitation uses it again.',
    audience: EMAIL_EVENT_AUDIENCE.CUSTOMER_INVITEE,
    variables: [...invitationValues(), need(P.CUSTOMER_REFERENCE), need(P.DEPOSIT_AMOUNT)],
    defaultTemplateKey: SYSTEM_TEMPLATE_KEY.CUSTOMER_DEPOSIT_INVITATION,
    mandatory: true,
    reserved: false,
    mailPurpose: 'account invitation',
  },
  {
    code: EMAIL_EVENT.INVITATION_RESENT,
    owner: EMAIL_EVENT_OWNER.PLATFORM,
    module: EMAIL_EVENT_MODULE.ACCOUNTS,
    label: 'Invitation resent',
    description: 'An administrator re-sends an invitation (staff or customer). The earlier link stops working.',
    audience: EMAIL_EVENT_AUDIENCE.INVITEE,
    variables: invitationValues(),
    defaultTemplateKey: SYSTEM_TEMPLATE_KEY.INVITATION_RESENT,
    mandatory: true,
    reserved: false,
    mailPurpose: 'account invitation',
  },
  {
    code: EMAIL_EVENT.INVITATION_EXPIRED,
    owner: EMAIL_EVENT_OWNER.PLATFORM,
    module: EMAIL_EVENT_MODULE.ACCOUNTS,
    label: 'Invitation expired',
    description: 'An invitation ran out of time without being accepted. The invitee is told once.',
    audience: EMAIL_EVENT_AUDIENCE.INVITEE,
    variables: [want(P.FIRST_NAME), want(P.LAST_NAME), want(P.EMAIL), want(P.INVITED_BY)],
    defaultTemplateKey: SYSTEM_TEMPLATE_KEY.INVITATION_EXPIRED,
    mandatory: false,
    reserved: false,
    mailPurpose: 'invitation expired',
  },
  {
    code: EMAIL_EVENT.ACCOUNT_ACTIVATED,
    owner: EMAIL_EVENT_OWNER.PLATFORM,
    module: EMAIL_EVENT_MODULE.ACCOUNTS,
    label: 'Account activated',
    description: 'A person accepted an invitation, set a password and the account is now active. Not sent to a customer who still owes a Security Deposit.',
    audience: EMAIL_EVENT_AUDIENCE.INVITEE,
    variables: [want(P.FIRST_NAME), want(P.LAST_NAME), want(P.EMAIL), want(P.INVITED_BY), need(P.SIGN_IN_LINK)],
    defaultTemplateKey: SYSTEM_TEMPLATE_KEY.ACCOUNT_ACTIVATED,
    mandatory: false,
    reserved: false,
    mailPurpose: 'account activated',
  },
  {
    code: EMAIL_EVENT.PASSWORD_RECOVERY_REQUESTED,
    owner: EMAIL_EVENT_OWNER.PLATFORM,
    module: EMAIL_EVENT_MODULE.SECURITY,
    label: 'Password recovery requested',
    description: 'An account holder asked to reset a forgotten password (self-service). A single-use link goes to the address on the account.',
    audience: EMAIL_EVENT_AUDIENCE.ACCOUNT_HOLDER,
    variables: [
      want(P.FIRST_NAME),
      want(P.EMAIL),
      need(P.RECOVERY_LINK),
      want(P.EXPIRY_TIME, (c) => formatExpiryTime(new Date(c.now.getTime() + RECOVERY_SAMPLE_LIFETIME_HOURS * HOUR_MS), RECOVERY_SAMPLE_LIFETIME_HOURS, c.locale)),
    ],
    defaultTemplateKey: SYSTEM_TEMPLATE_KEY.PASSWORD_RECOVERY,
    mandatory: true,
    reserved: false,
    mailPurpose: 'password recovery',
  },
  {
    code: EMAIL_EVENT.CUSTOMER_ACTIVATION_LINK,
    owner: EMAIL_EVENT_OWNER.BUSINESS,
    module: EMAIL_EVENT_MODULE.CUSTOMERS,
    label: 'Customer activation link',
    description:
      'A customer is approved and the invitation system does not handle that customer (for example an overdue account, or one that already has a password): the customer gets a direct activation link.',
    audience: EMAIL_EVENT_AUDIENCE.CUSTOMER,
    variables: [want(P.CUSTOMER_NAME), want(P.CUSTOMER_REFERENCE), need(P.ACTIVATION_LINK), want(P.EXPIRY_TIME, (c) => describeDuration(ACTIVATION_SAMPLE_DURATION, c.locale))],
    defaultTemplateKey: SYSTEM_TEMPLATE_KEY.CUSTOMER_ACTIVATION,
    mandatory: true,
    reserved: false,
    mailPurpose: 'customer activation',
  },
  {
    code: EMAIL_EVENT.CUSTOMER_DEPOSIT_PAYMENT_LINK,
    owner: EMAIL_EVENT_OWNER.BUSINESS,
    module: EMAIL_EVENT_MODULE.CUSTOMERS,
    label: 'Customer activation link (Security Deposit)',
    description: 'The same direct activation link when a Security Deposit is raised: it sets the password and carries the customer to the deposit payment.',
    audience: EMAIL_EVENT_AUDIENCE.CUSTOMER,
    variables: [
      want(P.CUSTOMER_NAME),
      need(P.CUSTOMER_REFERENCE),
      need(P.DEPOSIT_AMOUNT),
      need(P.ACTIVATION_LINK),
      want(P.EXPIRY_TIME, (c) => describeDuration(ACTIVATION_SAMPLE_DURATION, c.locale)),
    ],
    defaultTemplateKey: SYSTEM_TEMPLATE_KEY.CUSTOMER_SECURITY_DEPOSIT,
    mandatory: true,
    reserved: false,
    mailPurpose: 'customer security deposit',
  },
  {
    code: EMAIL_EVENT.WORKFLOW_SLA_BREACHED,
    owner: EMAIL_EVENT_OWNER.BUSINESS,
    module: EMAIL_EVENT_MODULE.WORKFLOW,
    label: 'Approval overdue',
    description:
      "An approval level's SLA deadline passed with no action and the level is set to notify. Sent to the approvers of that level who allow e-mail approval notices.",
    audience: EMAIL_EVENT_AUDIENCE.APPROVER,
    variables: [need(P.WORKFLOW_TYPE_LABEL), need(P.BUSINESS_OBJECT_ID), need(P.LEVEL_NUMBER), need(P.SLA_DUE_TIME)],
    defaultTemplateKey: SYSTEM_TEMPLATE_KEY.WORKFLOW_SLA_BREACH,
    mandatory: false,
    reserved: false,
    mailPurpose: 'workflow SLA breach',
    notificationPolicy: POLICY_APPROVALS,
  },
  {
    code: EMAIL_EVENT.WORKFLOW_ESCALATED,
    owner: EMAIL_EVENT_OWNER.BUSINESS,
    module: EMAIL_EVENT_MODULE.WORKFLOW,
    label: 'Approval escalated',
    description: 'An approval was escalated because a level missed its deadline. Sent to the approvers of the next level who allow e-mail approval notices.',
    audience: EMAIL_EVENT_AUDIENCE.APPROVER,
    variables: [need(P.WORKFLOW_TYPE_LABEL), need(P.BUSINESS_OBJECT_ID), need(P.FROM_LEVEL), need(P.TO_LEVEL), need(P.NEW_SLA_DUE_TIME)],
    defaultTemplateKey: SYSTEM_TEMPLATE_KEY.WORKFLOW_ESCALATION,
    mandatory: false,
    reserved: false,
    mailPurpose: 'workflow escalation',
    notificationPolicy: POLICY_APPROVALS,
  },
  {
    code: EMAIL_EVENT.INTEGRATION_ALERT,
    owner: EMAIL_EVENT_OWNER.BUSINESS,
    module: EMAIL_EVENT_MODULE.METERS,
    label: 'Integration alert',
    description:
      'A reading source or an integration needs attention (failing or stale, a batch that failed, readings that cannot be matched, missing readings, a mapping to confirm). Sent when the alert is raised, again if it is escalated, and as a reminder while it stays open — to the active users who may monitor integrations and allow meter-reading e-mail.',
    audience: EMAIL_EVENT_AUDIENCE.OPERATIONS,
    variables: [need(P.ALERT_TITLE), need(P.ALERT_MESSAGE), need(P.ALERT_SEVERITY), want(P.ALERT_SOURCE), want(P.ALERT_OPENED_AT)],
    defaultTemplateKey: SYSTEM_TEMPLATE_KEY.INTEGRATION_ALERT,
    mandatory: false,
    reserved: false,
    mailPurpose: 'integration alert',
    notificationPolicy: POLICY_METER_READINGS,
  },

  // ── Reserved contracts. Nothing raises these events yet; they cannot send and no template can be assigned. ───────────────────────────────
  {
    code: EMAIL_EVENT.REGISTRATION_SUBMITTED,
    owner: EMAIL_EVENT_OWNER.BUSINESS,
    module: EMAIL_EVENT_MODULE.CUSTOMERS,
    label: 'Registration submitted',
    description: 'A customer registration request was received. (Reserved: nothing sends this yet.)',
    audience: EMAIL_EVENT_AUDIENCE.CUSTOMER,
    variables: [want(P.FIRST_NAME), want(P.EMAIL), want(P.CUSTOMER_REFERENCE)],
    defaultTemplateKey: null,
    mandatory: false,
    reserved: true,
    mailPurpose: 'registration submitted',
  },
  {
    code: EMAIL_EVENT.REGISTRATION_REJECTED,
    owner: EMAIL_EVENT_OWNER.BUSINESS,
    module: EMAIL_EVENT_MODULE.CUSTOMERS,
    label: 'Registration rejected',
    description: 'A customer registration request was rejected. (Reserved: nothing sends this yet.)',
    audience: EMAIL_EVENT_AUDIENCE.CUSTOMER,
    variables: [want(P.FIRST_NAME), want(P.EMAIL), futureVariable('rejectionReason', false, 'Why the registration was rejected', 'The documents could not be verified.')],
    defaultTemplateKey: null,
    mandatory: false,
    reserved: true,
    mailPurpose: 'registration rejected',
  },
  {
    code: EMAIL_EVENT.BILL_GENERATED,
    owner: EMAIL_EVENT_OWNER.BUSINESS,
    module: EMAIL_EVENT_MODULE.BILLING,
    label: 'Bill generated',
    description: 'A bill was generated for a customer. (Reserved: nothing sends this yet.)',
    audience: EMAIL_EVENT_AUDIENCE.CUSTOMER,
    variables: [
      want(P.CUSTOMER_NAME),
      want(P.CUSTOMER_REFERENCE),
      futureVariable('billNumber', true, 'The bill number', 'BILL-2026-000123'),
      futureVariable('billAmount', true, 'The amount due', 'AED 1,250.00'),
      futureVariable('billDueDate', false, 'The payment due date', '30 Nov 2026'),
    ],
    defaultTemplateKey: null,
    mandatory: false,
    reserved: true,
    mailPurpose: 'bill generated',
  },
  {
    code: EMAIL_EVENT.PAYMENT_RECEIPT,
    owner: EMAIL_EVENT_OWNER.BUSINESS,
    module: EMAIL_EVENT_MODULE.BILLING,
    label: 'Payment receipt',
    description: 'A payment was received and recorded. (Reserved: nothing sends this yet.)',
    audience: EMAIL_EVENT_AUDIENCE.CUSTOMER,
    variables: [
      want(P.CUSTOMER_NAME),
      futureVariable('receiptNumber', true, 'The receipt number', 'RCT-2026-000456'),
      futureVariable('paymentAmount', true, 'The amount received', 'AED 1,250.00'),
      futureVariable('paymentDate', true, 'The date the payment was received', '12 Nov 2026'),
    ],
    defaultTemplateKey: null,
    mandatory: false,
    reserved: true,
    mailPurpose: 'payment receipt',
  },
  // Service agreements: the customer is told when its agreement changes state. A contract only — no agreement lifecycle exists in the application to raise these yet; the wording and the
  // template are the BUSINESS administrator's, like every customer message.
  {
    code: EMAIL_EVENT.SERVICE_AGREEMENT_ACTIVATED,
    owner: EMAIL_EVENT_OWNER.BUSINESS,
    module: EMAIL_EVENT_MODULE.SERVICE_AGREEMENTS,
    label: 'Service agreement activated',
    description: "A customer's service agreement became active. (Reserved: nothing sends this yet.)",
    audience: EMAIL_EVENT_AUDIENCE.CUSTOMER,
    variables: [
      want(P.CUSTOMER_NAME),
      want(P.CUSTOMER_REFERENCE),
      futureVariable('agreementReference', true, 'The service agreement reference', 'SA-2026-000045'),
      futureVariable('serviceName', true, 'The service the agreement covers', 'Cooling service'),
      futureVariable('effectiveDate', true, 'The date the agreement took effect', '12 Nov 2026'),
    ],
    defaultTemplateKey: null,
    mandatory: false,
    reserved: true,
    mailPurpose: 'service agreement activated',
  },
  {
    code: EMAIL_EVENT.SERVICE_AGREEMENT_SUSPENDED,
    owner: EMAIL_EVENT_OWNER.BUSINESS,
    module: EMAIL_EVENT_MODULE.SERVICE_AGREEMENTS,
    label: 'Service agreement suspended',
    description: "A customer's service agreement was suspended. (Reserved: nothing sends this yet.)",
    audience: EMAIL_EVENT_AUDIENCE.CUSTOMER,
    variables: [
      want(P.CUSTOMER_NAME),
      want(P.CUSTOMER_REFERENCE),
      futureVariable('agreementReference', true, 'The service agreement reference', 'SA-2026-000045'),
      futureVariable('serviceName', true, 'The service the agreement covers', 'Cooling service'),
      futureVariable('suspensionReason', false, 'Why the agreement was suspended', 'Overdue balance'),
    ],
    defaultTemplateKey: null,
    mandatory: false,
    reserved: true,
    mailPurpose: 'service agreement suspended',
  },
  {
    code: EMAIL_EVENT.SERVICE_AGREEMENT_TERMINATED,
    owner: EMAIL_EVENT_OWNER.BUSINESS,
    module: EMAIL_EVENT_MODULE.SERVICE_AGREEMENTS,
    label: 'Service agreement terminated',
    description: "A customer's service agreement was terminated. (Reserved: nothing sends this yet.)",
    audience: EMAIL_EVENT_AUDIENCE.CUSTOMER,
    variables: [
      want(P.CUSTOMER_NAME),
      want(P.CUSTOMER_REFERENCE),
      futureVariable('agreementReference', true, 'The service agreement reference', 'SA-2026-000045'),
      futureVariable('serviceName', true, 'The service the agreement covers', 'Cooling service'),
      futureVariable('terminationDate', true, 'The date the agreement ended', '12 Nov 2026'),
    ],
    defaultTemplateKey: null,
    mandatory: false,
    reserved: true,
    mailPurpose: 'service agreement terminated',
  },
  {
    code: EMAIL_EVENT.METER_READING_ANOMALY,
    owner: EMAIL_EVENT_OWNER.BUSINESS,
    module: EMAIL_EVENT_MODULE.METERS,
    label: 'Meter reading anomaly',
    description: 'A meter reading was flagged as an anomaly. (Reserved: nothing sends this yet.)',
    audience: EMAIL_EVENT_AUDIENCE.OPERATIONS,
    variables: [
      futureVariable('propertyName', true, 'The property the meter belongs to', 'Azizi Riviera 1'),
      futureVariable('meterId', true, 'The meter code', 'SM-1001'),
      futureVariable('readingDate', true, 'The reading date', '12 Nov 2026'),
      futureVariable('anomalyDescription', true, 'What was found', 'Consumption far above the recent average'),
    ],
    defaultTemplateKey: null,
    mandatory: false,
    reserved: true,
    mailPurpose: 'meter reading anomaly',
    notificationPolicy: POLICY_METER_READINGS,
  },
  {
    code: EMAIL_EVENT.MISSING_DTU,
    owner: EMAIL_EVENT_OWNER.BUSINESS,
    module: EMAIL_EVENT_MODULE.METERS,
    label: 'Missing DTU',
    description: 'A DTU sent no reading file for a day. (Reserved: nothing sends this yet.)',
    audience: EMAIL_EVENT_AUDIENCE.OPERATIONS,
    variables: [
      futureVariable('dtuId', true, 'The DTU ID', 'DTU-RIV-01'),
      futureVariable('propertyName', false, 'The property the DTU serves', 'Azizi Riviera 1'),
      futureVariable('readingDate', true, 'The day with no file', '12 Nov 2026'),
    ],
    defaultTemplateKey: null,
    mandatory: false,
    reserved: true,
    mailPurpose: 'missing DTU',
    notificationPolicy: POLICY_METER_READINGS,
  },
  {
    code: EMAIL_EVENT.FIELD_INSPECTION_REQUESTED,
    owner: EMAIL_EVENT_OWNER.BUSINESS,
    module: EMAIL_EVENT_MODULE.FIELD_OPERATIONS,
    label: 'Field inspection requested',
    description: 'A field inspection was requested for a property. (Reserved: nothing sends this yet.)',
    audience: EMAIL_EVENT_AUDIENCE.OPERATIONS,
    variables: [
      futureVariable('propertyName', true, 'The property to inspect', 'Azizi Riviera 1'),
      futureVariable('inspectionType', true, 'The kind of inspection', 'Meter Hardware Fault'),
      futureVariable('inspectionPriority', false, 'How urgent it is', 'High'),
      futureVariable('requestedBy', false, 'Who asked for it', 'Operations'),
    ],
    defaultTemplateKey: null,
    mandatory: false,
    reserved: true,
    mailPurpose: 'field inspection requested',
  },
  {
    code: EMAIL_EVENT.APPROVAL_REQUESTED,
    owner: EMAIL_EVENT_OWNER.BUSINESS,
    module: EMAIL_EVENT_MODULE.WORKFLOW,
    label: 'Approval requested',
    description: 'An item was submitted and now waits for approval. (Reserved: nothing sends this yet.)',
    audience: EMAIL_EVENT_AUDIENCE.APPROVER,
    variables: [
      need(P.WORKFLOW_TYPE_LABEL),
      need(P.BUSINESS_OBJECT_ID),
      need(P.LEVEL_NUMBER),
      futureVariable('requestedBy', false, 'Who submitted the item', 'Operations'),
    ],
    defaultTemplateKey: null,
    mandatory: false,
    reserved: true,
    mailPurpose: 'approval requested',
    notificationPolicy: POLICY_APPROVALS,
  },
];

/** The events some service raises today — the only ones that can send and be assigned a template. */
export const ACTIVE_EMAIL_EVENTS: readonly EmailEventDefinition[] = EMAIL_EVENTS.filter((event) => !event.reserved);

const EVENT_BY_CODE: ReadonlyMap<string, EmailEventDefinition> = new Map(EMAIL_EVENTS.map((event) => [event.code, event]));

export const findEmailEvent = (code: string): EmailEventDefinition | undefined => EVENT_BY_CODE.get(code);

/** The values every message carries whatever the event: the branding fills them. */
export const BRANDING_PLACEHOLDERS: ReadonlySet<string> = new Set<string>([TEMPLATE_PLACEHOLDER.COMPANY_NAME, TEMPLATE_PLACEHOLDER.BUTTON_COLOR]);

/** The placeholders a template assigned to `event` may use: the event's own variables and the branding's. */
export function supportedPlaceholders(event: EmailEventDefinition): ReadonlySet<string> {
  return new Set<string>([...event.variables.map((entry) => entry.name), ...BRANDING_PLACEHOLDERS]);
}

/** The placeholders used in any of `sources` that `event` does not supply, in order of first use. */
export function unsupportedPlaceholders(event: EmailEventDefinition, ...sources: Array<string | null | undefined>): string[] {
  const supported = supportedPlaceholders(event);
  const found = new Set<string>();
  for (const source of sources) {
    if (!source) continue;
    for (const name of extractPlaceholders(source)) {
      if (!supported.has(name)) found.add(name);
    }
  }
  return [...found];
}

/**
 * The placeholders a template used by `event` MUST contain. Only a MANDATORY event has any: its required values are what lets the recipient finish something (the invitation
 * link, the password-recovery link, the activation link, the deposit reference and amount), so a template that dropped one would send a message nobody can act on. An optional
 * event may be worded freely: a required value its template does not mention is simply not shown.
 */
export function protectedPlaceholders(event: EmailEventDefinition): string[] {
  return event.mandatory ? event.variables.filter((entry) => entry.required).map((entry) => entry.name) : [];
}

/** The protected placeholders of `event` that none of `sources` uses, in the event's own order. */
export function missingProtectedPlaceholders(event: EmailEventDefinition, ...sources: Array<string | null | undefined>): string[] {
  const used = new Set<string>();
  for (const source of sources) {
    if (!source) continue;
    for (const name of extractPlaceholders(source)) used.add(name);
  }
  return protectedPlaceholders(event).filter((name) => !used.has(name));
}

/** The sample values of one event in one language: what its preview and its test e-mail show. Branding values are the renderer's. */
export function sampleValuesFor(event: EmailEventDefinition, context: EmailSampleContext): Record<string, string> {
  return Object.fromEntries(event.variables.map((entry) => [entry.name, entry.sample(context)]));
}

/** A sample of every placeholder there is — for a preview that is not tied to an event (a template nobody has assigned yet). */
export function generalSampleValues(context: EmailSampleContext): Record<string, string> {
  const values: Record<string, string> = {};
  for (const name of TEMPLATE_PLACEHOLDER_NAMES) {
    const sample = SAMPLE[name];
    if (sample) values[name] = sample(context);
  }
  return values;
}
