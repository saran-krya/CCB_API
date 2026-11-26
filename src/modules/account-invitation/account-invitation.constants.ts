import { PRINCIPAL_TYPE, PrincipalType } from '../../common/constants/auth.constants';

/** The kind of account an invitation is for. The same two values as the session kinds: a staff user or a customer (portal) account. */
export const INVITATION_PRINCIPAL = PRINCIPAL_TYPE;
export type InvitationPrincipal = PrincipalType;
export const INVITATION_PRINCIPAL_VALUES: readonly string[] = [PRINCIPAL_TYPE.STAFF, PRINCIPAL_TYPE.CUSTOMER];

/**
 * WHOSE an invitation is — derived from the account it is for, never stored (docs/PLATFORM_RBAC.md, "Invitations"):
 *  - PLATFORM_ADMINISTRATOR: a staff account that holds a PLATFORM role (SYSTEM_ADMIN, another platform role, or SUPER_ADMIN). Owned by the PLATFORM scope.
 *  - INITIAL_BUSINESS_ADMIN: the FIRST business administrator — the lowest-id holder of BUSINESS_ADMIN that holds no platform role. The super administrator's handover of the
 *    installation, so it is owned by the PLATFORM scope; only a super administrator manages it (the Initial setup page and the Invitations page are two doors to the same rule).
 *  - ADDITIONAL_BUSINESS_ADMIN: a LATER business administrator whose invitation was issued by a platform administrator (the super administrator creating another business administrator). The same
 *    handover, the same owner, the same rule as the initial one: only a super administrator manages it, the business does not see it. A business administrator the BUSINESS itself invited is not
 *    this kind — it is a BUSINESS_USER.
 *  - BUSINESS_USER: any other staff account — the customer organisation's own internal users (a business administrator the business invited included). Owned by the BUSINESS scope.
 *  - CUSTOMER: a customer-portal account. Owned by the BUSINESS scope.
 * One mechanism, one table, one service: the kind only decides who may SEE and who may MANAGE a row.
 */
export const INVITATION_KIND = {
  PLATFORM_ADMINISTRATOR: 'PLATFORM_ADMINISTRATOR',
  INITIAL_BUSINESS_ADMIN: 'INITIAL_BUSINESS_ADMIN',
  ADDITIONAL_BUSINESS_ADMIN: 'ADDITIONAL_BUSINESS_ADMIN',
  BUSINESS_USER: 'BUSINESS_USER',
  CUSTOMER: 'CUSTOMER',
} as const;
export type InvitationKind = (typeof INVITATION_KIND)[keyof typeof INVITATION_KIND];
export const INVITATION_KIND_VALUES: readonly string[] = Object.values(INVITATION_KIND);

/** The kinds the PLATFORM owns: the platform administrators' own, and the business administrators the super administrator hands the installation over to. Everything else is the business's. */
export const PLATFORM_OWNED_INVITATION_KINDS: ReadonlySet<InvitationKind> = new Set<InvitationKind>([
  INVITATION_KIND.PLATFORM_ADMINISTRATOR,
  INVITATION_KIND.INITIAL_BUSINESS_ADMIN,
  INVITATION_KIND.ADDITIONAL_BUSINESS_ADMIN,
]);

export const INVITATION_STATUS = {
  PENDING: 'PENDING',
  ACCEPTED: 'ACCEPTED',
  EXPIRED: 'EXPIRED',
  CANCELLED: 'CANCELLED',
} as const;
export type InvitationStatus = (typeof INVITATION_STATUS)[keyof typeof INVITATION_STATUS];
export const INVITATION_STATUS_VALUES: readonly string[] = Object.values(INVITATION_STATUS);

/** How long an invitation link works. Fixed by the security requirement (24 hours) — deliberately not configurable, so a setting can never
 *  turn it into a long-lived credential. The expiry is stamped and compared with the DATABASE clock. */
export const INVITATION_LIFETIME_HOURS = 24;

/** Limits on sending: a link can be re-sent at most once a minute and at most INVITATION_MAX_SENDS times in all, and one administrator can
 *  create only so many invitations an hour. These are on top of the per-IP request limits. */
export const INVITATION_RESEND_COOLDOWN_SECONDS = 60;
export const INVITATION_MAX_SENDS = 20;
export const INVITATION_MAX_CREATED_PER_ACTOR_PER_HOUR = 60;

/** The longest error text kept from a failed delivery. */
export const INVITATION_SEND_ERROR_MAX_LENGTH = 400;

/** Why a pending invitation was cancelled by the system rather than by an administrator. */
export const INVITATION_CANCEL_REASON = {
  ADMINISTRATOR: 'ADMINISTRATOR',
  ACCOUNT_CHANGED: 'ACCOUNT_CHANGED',
  ACCOUNT_DELETED: 'ACCOUNT_DELETED',
  ACCOUNT_NOT_AWAITING_SETUP: 'ACCOUNT_NOT_AWAITING_SETUP',
} as const;

export const INVITATION_AUDIT_MODULE = 'account_invitations';

export const INVITATION_AUDIT_ACTION = {
  CREATED: 'INVITATION_CREATED',
  RESENT: 'INVITATION_RESENT',
  ACCEPTED: 'INVITATION_ACCEPTED',
  EXPIRED: 'INVITATION_EXPIRED',
  CANCELLED: 'INVITATION_CANCELLED',
  SEND_FAILED: 'INVITATION_SEND_FAILED',
} as const;

/** The e-mail purpose labels written to the send log. They name the kind of mail, never its content or link. */
export const INVITATION_MAIL_PURPOSE = {
  INVITATION: 'account invitation',
  EXPIRED: 'invitation expired',
  ACTIVATED: 'account activated',
} as const;

/** The environment variables that say where invitation links point: the web application's public address. A staff invitation uses
 *  STAFF_PORTAL_URL, falling back to CUSTOMER_PORTAL_URL (one web application serves both); a customer invitation uses CUSTOMER_PORTAL_URL.
 *  There is no default and the request's own Host header is never used. */
export const INVITATION_ENV = {
  STAFF_PORTAL_URL: 'STAFF_PORTAL_URL',
  CUSTOMER_PORTAL_URL: 'CUSTOMER_PORTAL_URL',
} as const;

/** The web paths an invitation link and the follow-up mail point at. */
export const INVITATION_WEB_PATH = {
  ACCEPT: '/accept-invitation',
  SIGN_IN: '/login',
} as const;

/** Every refusal of a public link says the same thing, whatever the reason (unknown, used, expired, cancelled, account changed), so the answer
 *  tells nobody which links exist. */
export const INVITATION_MESSAGE = {
  INVALID_LINK: 'This invitation link is invalid or has expired.',
  NOT_FOUND: 'Invitation not found',
  ACCOUNT_NOT_AWAITING_SETUP: 'This account has already been set up, so it cannot be invited again.',
  RESEND_TOO_SOON: 'An invitation was sent a moment ago. Please wait a minute before sending it again.',
  TOO_MANY_SENDS: 'This invitation has been sent too many times. Cancel it and invite the person again if they still need access.',
  TOO_MANY_CREATED: 'Too many invitations were created in the last hour. Please try again later.',
  PORTAL_URL_MISSING:
    'The web address for invitation links is not configured (set STAFF_PORTAL_URL or CUSTOMER_PORTAL_URL), so the invitation e-mail could not be sent.',
  PORTAL_URL_INVALID: 'The web address configured for invitation links is not a valid http(s) address, so the invitation e-mail could not be sent.',
  PORTAL_URL_NOT_HTTPS: 'Invitation links must use https in production; the configured web address does not, so the invitation e-mail could not be sent.',
  NO_EMAIL: 'This account has no e-mail address to send an invitation to.',
  NOT_RESENDABLE: 'Only a pending or expired invitation can be sent again.',
  NOT_CANCELLABLE: 'Only a pending invitation can be cancelled.',
  NOT_REISSUABLE: 'A new invitation can only be sent after the earlier one was cancelled.',
  PLATFORM_ADMIN_ONLY: "Only the super administrator manages the invitation of a business administrator that the platform issued.",
  SYSTEM_ADMIN_ROLE_UNAVAILABLE:
    'The predefined SYSTEM_ADMIN role is not available on this installation: a role of that exact name exists and is not system-managed. Rename it, restart the API, and try again.',
  PLATFORM_ROLES_ONLY: 'Only platform roles can be given to a system administrator — never SUPER_ADMIN, never a business role.',
  ADDITIONAL_ROLE_NOT_FOUND: 'One of the additional roles does not exist.',
  /** What the e-mail delivery error of an invitation reads for a caller of the BUSINESS scope: the mail server belongs to the platform, so its own words (host, port, account, server reply) are not shown. */
  DELIVERY_FAILED_FOR_BUSINESS: 'The invitation e-mail could not be delivered. Please ask the platform administrator to check the mail server settings, then send the invitation again.',
  MAY_NOT_VIEW: 'You do not have permission to view these invitations.',
  MAY_NOT_MANAGE: 'You do not have permission to manage this kind of invitation.',
  MAY_NOT_ISSUE_STAFF_LINK:
    'Sending an invitation to an existing staff account needs both the edit-user and the reset-password permissions, because whoever opens the link chooses that account\'s password.',
} as const;
