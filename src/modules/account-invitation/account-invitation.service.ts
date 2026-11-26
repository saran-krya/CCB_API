import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import * as bcrypt from 'bcryptjs';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { revokeUserSessions } from '../../auth/session-revocation';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { PASSWORD_HASH_ROUNDS } from '../../common/constants/auth.constants';
import { APP_ENVIRONMENT } from '../../common/constants/env.constants';
import { PaginatedResult } from '../../common/interfaces/paginated-result.interface';
import { ROLES } from '../../common/constants/global';
import { RBAC_SCOPE, RbacScope } from '../../common/constants/rbac-scope.constants';
import { actorFrom, isSystemScopeActor, isSuperAdminActor, SYSTEM_ACTOR, workingScope } from '../../common/security/actor';
import { SYSTEM_PROTECTED_ROLE_NAMES, isAdministratorRoleName, isSystemAdministratorRoleName } from '../../common/security/administrator-roles';
import { isDuplicateKeyError } from '../../common/utils/db-error.util';
import { paginate } from '../../common/utils/pagination.util';
import { applySearch } from '../../common/utils/search-text.util';
import { generateSecureToken, hashSecureToken } from '../../common/utils/secure-token.util';
import { resolveAppEnvironment } from '../../config/runtime-config';
import { MailService } from '../../mail/mail.service';
import { Customer, CustomerAccountStatus } from '../customer/entities/customer.entity';
import { CustomerService } from '../customer/customer.service';
import { CustomerDepositDetails, CustomerInvitationIssueOptions, CustomerInvitationIssuer } from '../customer/customer-invitation.port';
import { IamService } from '../iam/iam.service';
import { RbacScopeService } from '../iam/rbac-scope.service';
import { SystemAdminProvisioningService } from '../iam/system-admin-provisioning.service';
import { Role } from '../role/entities/role.entity';
import { EmailDispatchService } from '../email-template/email-dispatch.service';
import { EMAIL_EVENT, EmailEventCode } from '../email-template/email-events';
import { EmailTemplateService } from '../email-template/email-template.service';
import { emailLocaleOf, formatExpiryTime, maskEmailAddress } from '../email-template/mail-text.util';
import { CreateUserDto } from '../user/dto/create-user.dto';
import { User } from '../user/entities/user.entity';
import { UserService } from '../user/user.service';
import { UserRoleService } from '../user-role/user-role.service';
import {
  INVITATION_AUDIT_ACTION,
  INVITATION_AUDIT_MODULE,
  INVITATION_CANCEL_REASON,
  INVITATION_ENV,
  INVITATION_KIND,
  INVITATION_LIFETIME_HOURS,
  INVITATION_MAX_CREATED_PER_ACTOR_PER_HOUR,
  INVITATION_MAX_SENDS,
  INVITATION_MESSAGE,
  INVITATION_PRINCIPAL,
  INVITATION_RESEND_COOLDOWN_SECONDS,
  INVITATION_SEND_ERROR_MAX_LENGTH,
  INVITATION_STATUS,
  INVITATION_WEB_PATH,
  InvitationKind,
  InvitationPrincipal,
  InvitationStatus,
  PLATFORM_OWNED_INVITATION_KINDS,
} from './account-invitation.constants';
import { AcceptInvitationDto, InvitationQueryDto, InviteStaffDto, InviteSystemAdministratorDto, ValidateInvitationDto } from './dto/account-invitation.dto';
import { AccountInvitation } from './entities/account-invitation.entity';

/** `DATE_ADD(NOW(6), INTERVAL 24 HOUR)`: the expiry is stamped by the database, the same clock every later comparison uses. */
const EXPIRY_SQL = `DATE_ADD(NOW(6), INTERVAL ${INVITATION_LIFETIME_HOURS} HOUR)`;

export type InvitationSendStatus = 'SENT' | 'FAILED' | 'NOT_SENT';

/**
 * Which e-mail event an invitation send is. A raised Security Deposit always uses the deposit message — on a re-send too, since the customer still
 * has to pay it; otherwise the first message is the staff or the customer invitation and a later one the "resent" message. It names the EVENT, never
 * a template: which template that event sends is its assignment (EmailDispatchService).
 */
export function invitationEventCode(options: { deposit: boolean; isNew: boolean; staff: boolean }): EmailEventCode {
  if (options.deposit) return EMAIL_EVENT.CUSTOMER_DEPOSIT_INVITED;
  if (!options.isNew) return EMAIL_EVENT.INVITATION_RESENT;
  return options.staff ? EMAIL_EVENT.STAFF_INVITED : EMAIL_EVENT.CUSTOMER_INVITED;
}

export interface InvitationView {
  id: number;
  principalType: InvitationPrincipal;
  principalId: number;
  recipientName: string;
  email: string;
  /** PENDING, ACCEPTED, EXPIRED or CANCELLED — a pending invitation past its expiry already reads EXPIRED. */
  status: InvitationStatus;
  expiresAt: Date;
  createdAt: Date;
  /** The last delivery attempt (successful or not). */
  lastSentAt: Date | null;
  sentCount: number;
  sendStatus: InvitationSendStatus;
  /** Why the last delivery failed; null when it did not. Never a link or a token. */
  lastSendError: string | null;
  /** Who issued (or last re-sent) it; null when the system did. */
  invitedBy: string | null;
  acceptedAt: Date | null;
  cancelledAt: Date | null;
  cancelReason: string | null;
  /** Whose the invitation is (INVITATION_KIND) — set on the rows the Invitations list returns; the views of a send / cancel result leave it out. */
  kind?: InvitationKind;
  /** Which scope owns it — PLATFORM (platform administrators' and the handed-over business administrators') or BUSINESS (internal users' and customers') — derived from `kind`; set with it. */
  owner?: RbacScope;
  /** What THIS caller may do with the row right now (status and ownership and permissions together) — a hint for the page's buttons, set on the rows the list returns. The service enforces every action again. */
  actions?: InvitationActions;
}

/** The actions an Invitations row offers to the caller: resend (a pending or expired invitation), cancel (a pending one) and reissue (a cancelled handover invitation — the super administrator's). */
export interface InvitationActions {
  resend: boolean;
  cancel: boolean;
  reissue: boolean;
}

/**
 * What a PLATFORM administrator may read of the BUSINESS's own invitations (its internal users'): how many are in each status and how many e-mails did not go out — NUMBERS ONLY. No name, e-mail address,
 * account id, inviter or delivery text is in it, so the platform sees whether the business's invitations are flowing (the mail server is the platform's) without seeing who the business invites.
 */
export interface InvitationBusinessSummary {
  pending: number;
  accepted: number;
  expired: number;
  cancelled: number;
  /** Live invitations (pending or expired) whose last e-mail did not go out. */
  notDelivered: number;
}

export interface InvitationDelivery {
  sent: boolean;
  error?: string;
}

export interface IssueResult {
  invitation: InvitationView;
  delivery: InvitationDelivery;
}

export interface InviteStaffResult extends IssueResult {
  user: { id: number; firstName: string; lastName: string; email: string };
}

export interface InvitationCapability {
  enabled: true;
  /** Whether the server has SMTP settings, so an invitation e-mail can be sent at all. */
  emailConfigured: boolean;
  lifetimeHours: number;
}

/** What the service needs to know about an account to invite it, read the same way for both kinds. */
interface AccountSnapshot {
  type: InvitationPrincipal;
  id: number;
  email: string | null;
  firstName: string;
  lastName: string;
  locale: 'en' | 'ar';
  /** The account exists, is not deleted and is still waiting for its owner to set it up. */
  awaitingSetup: boolean;
}

type PortalBase = { url: string } | { error: string };

const sameEmail = (a: string | null | undefined, b: string | null | undefined): boolean =>
  typeof a === 'string' && typeof b === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase();

/** Delivery error text is stored, logged, audited and shown to administrators, so it must never carry a link or a token: some mail gateways
 *  quote the message they reject in their reply, and a quoted `…/accept-invitation?token=…` would be a live credential. Links are replaced
 *  first (a token inside one goes with it), then any bare 64-character hex string — the shape of every token this module issues. */
const redactSecrets = (text: string): string => text.replace(/https?:\/\/\S+/gi, '[link]').replace(/\b[a-f0-9]{64}\b/gi, '[redacted]');

const describeError = (error: unknown): string =>
  redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, INVITATION_SEND_ERROR_MAX_LENGTH);

/**
 * Account invitations for BOTH kinds of account — a staff user and a customer — through ONE mechanism, with their roles and permissions kept
 * entirely apart: an invitation never carries a role or a permission. The account (and, for staff, its roles) is created first, by the
 * existing paths and checks, inactive and without a password; the invitation only links to it and lets its owner choose a first password.
 * So nothing a stranger sends when accepting — a token and a password — can change what the account is allowed to do.
 *
 * Security properties, all enforced here:
 *  - the token is 32 random bytes; only its SHA-256 is stored; it exists in the e-mailed link and nowhere else (never logged, never audited);
 *  - one row per account: a re-send replaces the token (so the earlier link stops working), expiry is 24 hours from the database clock;
 *  - accepting is one atomic conditional UPDATE (`status = 'PENDING' AND expires_at > NOW(6)`): of two simultaneous requests only one wins;
 *  - acceptance re-checks the account (still waiting for setup, same e-mail) under a row lock, and refuses — cancelling the invitation —
 *    when it changed since the link was sent;
 *  - every refusal of a public link reads the same, whatever the reason;
 *  - issuing, re-sending and cancelling are checked against the caller's permission for that kind of account and, for staff, the
 *    assignment boundary; creation and re-sending are rate-limited per administrator and per invitation.
 */
@Injectable()
export class AccountInvitationService implements CustomerInvitationIssuer {
  private readonly logger = new Logger(AccountInvitationService.name);

  constructor(
    @InjectRepository(AccountInvitation)
    private readonly invitations: Repository<AccountInvitation>,
    @InjectRepository(User)
    private readonly userRows: Repository<User>,
    private readonly dataSource: DataSource,
    private readonly config: ConfigService,
    private readonly mail: MailService,
    private readonly templates: EmailTemplateService,
    private readonly dispatch: EmailDispatchService,
    private readonly audit: AuditService,
    private readonly users: UserService,
    private readonly userRoles: UserRoleService,
    private readonly customers: CustomerService,
    private readonly iam: IamService,
    // The RBAC scope registry (global module, docs/PLATFORM_RBAC.md): which roles are PLATFORM roles, so an invitation can be told apart as the platform's or the business's. Optional so a unit
    // test can build the service without it — absent, SUPER_ADMIN (by its exact name) is the only platform role, which is how the service behaved before the scopes.
    @Optional() private readonly rbacScope?: RbacScopeService,
    // The predefined SYSTEM_ADMIN role's provisioning (the "Create System Administrator" flow assigns the role it guarantees). Optional so a unit test can build the service without it.
    @Optional() private readonly systemAdmins?: SystemAdminProvisioningService,
  ) {}

  // ── Capability ────────────────────────────────────────────────────────────────────────────────

  capability(): InvitationCapability {
    return { enabled: true, emailConfigured: this.mail.isConfigured(), lifetimeHours: INVITATION_LIFETIME_HOURS };
  }

  // ── Issuing ───────────────────────────────────────────────────────────────────────────────────

  /**
   * Creates a staff account WITHOUT a password and invites it. The account is created through UserService.create — the very path (and the
   * very checks: role grant limits, unique e-mail / mobile / employee code, mandatory fields) as Create User — inactive and with no password;
   * it becomes active when its owner accepts. If the e-mail cannot be sent the account and its invitation still exist: the result says so and
   * the invitation can be re-sent.
   */
  async inviteStaff(dto: InviteStaffDto, principal: AuthenticatedUser, options: { provisioning?: boolean } = {}): Promise<InviteStaffResult> {
    await this.assertMayInviteStaff(principal, ACTION_CODES.CREATE_USER);
    // `provisioning` is passed by one caller only — the Setup (SetupService.createBusinessAdmin / createAdditionalBusinessAdmin / createSystemAdmin), where the super administrator brings an initial
    // administrator into being: the account is then created by the system on its behalf (the role is the one the API chose, never the administrator's). A request never carries it (the route passes
    // nothing), so a signed-in administrator creating a user in any other way is held to the roles it may grant (UserService.assertMayGrant): a platform-ONLY administrator platform roles
    // only, a business administrator business roles, the super administrator either scope's — never a mix.
    const actor = options.provisioning ? SYSTEM_ACTOR : actorFrom(principal);
    await this.assertCreationRate(principal.sub);

    // `language` is not a user detail: it says which language the invitation (and the page its link opens) is in.
    const { language, ...details } = dto;
    const input: CreateUserDto = { ...details, active: false, mustChangePassword: false };
    const created = await this.users.create(input, actor);

    // It becomes the new user's own language — set BEFORE the invitation is issued, because a message is written in the language of the
    // account it is for (the e-mail, the acceptance page and the user's first sign-in then all agree). Left out: the account has none, English.
    if (language) await this.userRows.update(created.id, { preferredLanguageCode: language });

    const issued = this.issueResultFor(await this.issue({ type: INVITATION_PRINCIPAL.STAFF, id: created.id, actorId: principal.sub }), principal);
    return { ...issued, user: { id: created.id, firstName: created.firstName, lastName: created.lastName, email: created.email } };
  }

  /**
   * Creates a SYSTEM ADMINISTRATOR — a platform administrator — and invites them: the "Create System Administrator" flow (details → role → review → send invitation), through the very same
   * path as every staff invitation (inviteStaff: the same checks, the same single-use token, e-mail, audit). What differs is only WHO chooses the role: the API does.
   *   - the account ALWAYS gets the protected SYSTEM_ADMIN role (SystemAdminProvisioningService finds or creates it, with its system policy; never a role the request names);
   *   - the request may add further PLATFORM roles (`additionalRoleIds`) — never SUPER_ADMIN, never a business role: a payload cannot mint a super administrator or give a platform account
   *     business access (and the assignment boundary still holds the caller to roles whose permissions it holds itself);
   *   - the caller must stand on the platform side (the super administrator, or a platform administrator holding PLATFORM_ADMIN_CREATE — a business administrator can neither reach nor use it).
   */
  async inviteSystemAdministrator(dto: InviteSystemAdministratorDto, principal: AuthenticatedUser): Promise<InviteStaffResult & { roleIds: number[] }> {
    if (!isSystemScopeActor(actorFrom(principal))) throw new ForbiddenException(INVITATION_MESSAGE.MAY_NOT_MANAGE);
    if (!this.systemAdmins) throw new ConflictException(INVITATION_MESSAGE.SYSTEM_ADMIN_ROLE_UNAVAILABLE);
    const provisioned = await this.systemAdmins.ensureSystemAdminRole({ actorId: principal.sub });
    if (provisioned.state === 'needs-adoption') throw new ConflictException(INVITATION_MESSAGE.SYSTEM_ADMIN_ROLE_UNAVAILABLE);

    const additional = [...new Set(dto.additionalRoleIds ?? [])].filter((roleId) => roleId !== provisioned.role.id);
    await this.assertAdditionalPlatformRoles(additional);

    const { additionalRoleIds: _additional, ...details } = dto;
    void _additional;
    const roleIds = [provisioned.role.id, ...additional];
    const result = await this.inviteStaff({ ...details, roleIds } as InviteStaffDto, principal);
    return { ...result, roleIds };
  }

  /** Every additional role of a system administrator must exist and be a PLATFORM role that is not SUPER_ADMIN (SYSTEM_ADMIN itself is assigned by the API, never named). */
  private async assertAdditionalPlatformRoles(roleIds: readonly number[]): Promise<void> {
    if (roleIds.length === 0) return;
    const found = await this.dataSource.getRepository(Role).find({ where: { id: In([...roleIds]) }, select: { id: true, roleName: true }, loadEagerRelations: false });
    if (found.length !== roleIds.length) throw new BadRequestException(INVITATION_MESSAGE.ADDITIONAL_ROLE_NOT_FOUND);
    for (const role of found) {
      const platformRole = isSystemAdministratorRoleName(role.roleName) || (this.rbacScope ? await this.rbacScope.isSystemScopeRoleId(role.id) : false);
      if (isAdministratorRoleName(role.roleName) || !platformRole) throw new ForbiddenException(INVITATION_MESSAGE.PLATFORM_ROLES_ONLY);
    }
  }

  /** Sends an invitation to an EXISTING staff account that is still waiting to be set up (inactive, no password) and has none yet, or re-sends it. */
  async inviteExistingStaff(userId: number, principal: AuthenticatedUser): Promise<IssueResult> {
    await this.assertMayIssueStaffLink(principal, userId, 'send an invitation to');
    // The first invitation of an account counts towards the administrator's hourly creation limit, however the account itself came to be.
    const existing = await this.invitations.findOne({ where: { principalType: INVITATION_PRINCIPAL.STAFF, principalId: userId }, select: { id: true } });
    if (!existing) await this.assertCreationRate(principal.sub);
    return this.issueResultFor(await this.issue({ type: INVITATION_PRINCIPAL.STAFF, id: userId, actorId: principal.sub, enforceSendLimits: true }), principal);
  }

  /**
   * Re-sends an invitation — only while it is PENDING or EXPIRED (a cancelled one is invited again from the account, an accepted one never): the earlier link stops working at once, a new one is
   * valid for another 24 hours. The status is judged under the account's row lock AND by the UPDATE itself, so a cancellation that commits at the same moment cannot be undone by a re-send.
   */
  async resend(id: number, principal: AuthenticatedUser): Promise<IssueResult> {
    const invitation = await this.findOrFail(id);
    if (invitation.principalType === INVITATION_PRINCIPAL.STAFF) {
      await this.assertMayIssueStaffLink(principal, invitation.principalId, 'resend the invitation of');
    } else {
      await this.assertMayManage(invitation.principalType, principal);
    }
    return this.issueResultFor(
      await this.issue({
        type: invitation.principalType,
        id: invitation.principalId,
        actorId: principal.sub,
        enforceSendLimits: true,
        requireStatus: { statuses: [INVITATION_STATUS.PENDING, INVITATION_STATUS.EXPIRED], message: INVITATION_MESSAGE.NOT_RESENDABLE },
      }),
      principal,
    );
  }

  /** An issue result as the caller may read it: the mail server's own error text (and the stored reason of the invitation) only for a platform administrator — see forViewer. */
  private issueResultFor<T extends IssueResult>(result: T, principal: AuthenticatedUser): T {
    if (isSystemScopeActor(actorFrom(principal))) return result;
    return {
      ...result,
      invitation: this.forViewer(result.invitation, principal),
      delivery: result.delivery.error ? { ...result.delivery, error: INVITATION_MESSAGE.DELIVERY_FAILED_FOR_BUSINESS } : result.delivery,
    };
  }

  /**
   * The customer's activation e-mail as an account invitation (CustomerService asks for this through CUSTOMER_INVITATION_ISSUER). Called by
   * the approval of a registration (no `actorId`) or by a staff member re-sending it (`actorId`; the cooldown and the send cap apply to that).
   * Any activation link issued the old way that is still unused is withdrawn by CustomerService before this runs, so a re-send leaves one
   * working link.
   */
  async issueForCustomer(customerId: number, options: CustomerInvitationIssueOptions = {}): Promise<InvitationDelivery> {
    const result = await this.issue({
      type: INVITATION_PRINCIPAL.CUSTOMER,
      id: customerId,
      actorId: options.actorId ?? null,
      deposit: options.deposit,
      // The system's own send (an approved registration) is not rate-limited; a staff member re-sending is.
      enforceSendLimits: options.actorId !== undefined,
    });
    return result.delivery;
  }

  /**
   * Whether an invitation can be issued for this customer right now: the account is still waiting to be set up. CustomerService asks before it
   * hands an activation e-mail to this module, and keeps sending that e-mail the way it always has for every other customer (an ACTIVE one for
   * whom a deposit demand is raised again, an OVERDUE one), so the invitation module never makes those e-mails fail.
   */
  async canIssueForCustomer(customerId: number): Promise<boolean> {
    const account = await this.loadAccount(this.dataSource.manager, INVITATION_PRINCIPAL.CUSTOMER, customerId, false);
    return account !== null && account.awaitingSetup;
  }

  /**
   * Writes the invitation (new, or re-opened with a new token) inside one transaction that also locks the account, then — after it commits —
   * sends the message and records how the delivery went. The raw token lives only in this method's local variables.
   */
  private async issue(input: {
    type: InvitationPrincipal;
    id: number;
    actorId: number | null;
    /** A customer whose approval raised a Security Deposit: the invitation is then the managed deposit message. */
    deposit?: CustomerDepositDetails;
    /** An administrator re-sending: the cooldown and the send cap are checked HERE, under the account's row lock, so parallel requests for the
     *  same account take turns and every later one sees the earlier one's stamp (see `lastSentAt` below). */
    enforceSendLimits?: boolean;
    /** The invitation must already exist and be in one of these statuses (a re-send of a pending or expired one; a new invitation after a cancelled one), else `message`
     *  is the 409. Judged under the account's row lock AND again by the UPDATE itself, so a cancellation that commits at the same moment cannot be turned back into a
     *  live invitation by a re-send that read the status a moment earlier. */
    requireStatus?: { statuses: readonly InvitationStatus[]; message: string };
  }): Promise<IssueResult> {
    const base = this.portalBase(input.type);

    let issued: { invitationId: number; rawToken: string; isNew: boolean; account: AccountSnapshot & { email: string } };
    try {
      issued = await this.dataSource.transaction(async (manager) => {
        const account = await this.loadAccount(manager, input.type, input.id, true);
        if (!account) throw new NotFoundException(INVITATION_MESSAGE.NOT_FOUND);
        if (!account.awaitingSetup) throw new ConflictException(INVITATION_MESSAGE.ACCOUNT_NOT_AWAITING_SETUP);
        if (!account.email) throw new BadRequestException(INVITATION_MESSAGE.NO_EMAIL);

        const rawToken = generateSecureToken();
        const tokenHash = hashSecureToken(rawToken);
        const recipientName = `${account.firstName} ${account.lastName}`.trim().slice(0, 200);
        const fields = {
          email: account.email,
          recipientName,
          tokenHash,
          status: INVITATION_STATUS.PENDING,
          acceptedAt: null,
          cancelledAt: null,
          cancelReason: null,
          expiredNotifiedAt: null,
          lastSendError: null,
          createdBy: input.actorId,
        };

        // A plain read, deliberately NOT a locking one. The account row lock above already makes every issuer of THIS account take turns, and a
        // FOR UPDATE on a key that does not exist yet only takes a gap lock on the unique index: two first-time invitations for different
        // accounts would each hold that gap lock and then deadlock on each other's INSERT (the hazard UserRoleService.addRolesToUser documents).
        // The first consistent read of this transaction happens here — after the account lock was granted — so it sees whatever the previous
        // issuer of the account committed.
        const existing = await manager.getRepository(AccountInvitation).findOne({ where: { principalType: input.type, principalId: input.id } });
        if (input.requireStatus) {
          if (!existing) throw new NotFoundException(INVITATION_MESSAGE.NOT_FOUND);
          if (!input.requireStatus.statuses.includes(existing.status)) throw new ConflictException(input.requireStatus.message);
        }
        if (existing && input.enforceSendLimits) await this.assertMayResend(existing, manager);

        let invitationId: number;
        if (existing) {
          const guard = input.requireStatus
            ? { sql: 'id = :id AND status IN (:...statuses)', params: { id: existing.id, statuses: [...input.requireStatus.statuses] } }
            : { sql: 'id = :id', params: { id: existing.id } };
          const reopened = await manager
            .createQueryBuilder()
            .update(AccountInvitation)
            .set({
              ...fields,
              expiresAt: () => EXPIRY_SQL,
              // Stamped now, in the same transaction that rotates the token, so the cooldown holds even while the e-mail is still being sent
              // (deliver() records only how it went). The column reads "last delivery attempt".
              lastSentAt: () => 'NOW(6)',
              // A live invitation keeps counting towards its send cap; one that was accepted, cancelled or ran out starts a new round.
              ...(existing.status === INVITATION_STATUS.PENDING ? {} : { sentCount: 0 }),
            })
            .where(guard.sql, guard.params)
            .execute();
          // the status was re-checked by the UPDATE: it changed since it was read (a cancellation or an acceptance committed in between)
          if (input.requireStatus && reopened.affected !== 1) throw new ConflictException(input.requireStatus.message);
          invitationId = existing.id;
        } else {
          const result = await manager
            .createQueryBuilder()
            .insert()
            .into(AccountInvitation)
            .values({
              ...fields,
              principalType: input.type,
              principalId: input.id,
              expiresAt: () => EXPIRY_SQL,
              sentCount: 0,
              lastSentAt: () => 'NOW(6)',
            })
            .execute();
          invitationId = Number(result.identifiers[0].id);
        }

        await this.audit.record(
          {
            moduleName: INVITATION_AUDIT_MODULE,
            entityId: invitationId,
            action: existing ? INVITATION_AUDIT_ACTION.RESENT : INVITATION_AUDIT_ACTION.CREATED,
            newValue: { principalType: input.type, principalId: input.id },
            performedBy: input.actorId,
          },
          manager,
        );
        return { invitationId, rawToken, isNew: !existing, account: { ...account, email: account.email } };
      });
    } catch (error) {
      if (isDuplicateKeyError(error)) throw new ConflictException('An invitation for this account is being created right now. Please try again.');
      throw error;
    }

    const invitation = await this.invitations.findOneOrFail({ where: { id: issued.invitationId } });
    // A raised deposit always uses the deposit message — on a re-send too, since the customer still has to pay it; otherwise the first message is
    // the staff or customer invitation and a later one the "resent" message.
    // Which event this is — never which template: the event's assignment (EmailDispatchService) decides the template.
    const eventCode = invitationEventCode({ deposit: !!input.deposit, isNew: issued.isNew, staff: input.type === INVITATION_PRINCIPAL.STAFF });
    const delivery = await this.deliver(invitation, issued.rawToken, issued.account, {
      eventCode,
      invitedBy: await this.inviterName(input.actorId),
      extraValues: input.deposit ? { customerReference: input.deposit.customerReference, depositAmount: input.deposit.amountLabel } : undefined,
      base,
    });
    const view = this.toView(await this.invitations.findOneOrFail({ where: { id: issued.invitationId } }), await this.namesFor([input.actorId]));
    return { invitation: view, delivery };
  }

  /** Sends the message and records the attempt. A failure is reported, never thrown: the invitation exists and can be re-sent. */
  private async deliver(
    invitation: AccountInvitation,
    rawToken: string,
    account: AccountSnapshot,
    options: { eventCode: string; invitedBy: string; extraValues?: Record<string, string>; base: PortalBase },
  ): Promise<InvitationDelivery> {
    let result: InvitationDelivery;
    try {
      if ('error' in options.base) {
        result = { sent: false, error: options.base.error };
      } else {
        const link = `${options.base.url}${INVITATION_WEB_PATH.ACCEPT}?token=${rawToken}`;
        result = await this.dispatch.sendForEvent(
          options.eventCode,
          { to: invitation.email, locale: account.locale },
          {
            firstName: account.firstName,
            lastName: account.lastName,
            email: invitation.email,
            invitedBy: options.invitedBy,
            invitationLink: link,
            expiryTime: formatExpiryTime(invitation.expiresAt, INVITATION_LIFETIME_HOURS, account.locale),
            ...options.extraValues,
          },
        );
      }
    } catch (error) {
      result = { sent: false, error: describeError(error) };
    }

    // Only a message that really went out counts towards the send cap (a failed attempt does not use it up), and the stored reason can never
    // carry a link or a token. The attempt time itself was stamped by issue(), in the transaction that rotated the token.
    const error = result.sent ? null : redactSecrets(result.error ?? 'The invitation e-mail could not be sent').slice(0, INVITATION_SEND_ERROR_MAX_LENGTH);
    await this.invitations
      .createQueryBuilder()
      .update(AccountInvitation)
      .set({ ...(result.sent ? { sentCount: () => 'sent_count + 1' } : {}), lastSendError: error })
      .where('id = :id', { id: invitation.id })
      .execute();

    if (!result.sent) {
      this.logger.warn(`Invitation ${invitation.id} could not be sent: ${error}`);
      // The row follows the invitation's ISSUER into its audit trail (a platform administrator's invitation is the platform trail's, audit-scope.ts), and it never carries the delivery error itself: that text
      // (mail host, port, account, the server's reply) is platform infrastructure — it stays in `lastSendError`, which the API shows to a platform administrator only.
      await this.audit.record({
        moduleName: INVITATION_AUDIT_MODULE,
        entityId: invitation.id,
        action: INVITATION_AUDIT_ACTION.SEND_FAILED,
        newValue: { principalType: invitation.principalType, principalId: invitation.principalId, delivery: 'FAILED' },
        performedBy: invitation.createdBy ?? undefined,
      });
    }
    return error === null ? { sent: true } : { sent: false, error };
  }

  // ── Cancelling ────────────────────────────────────────────────────────────────────────────────

  /**
   * Cancels a PENDING invitation — never an expired one (it is unusable already; it is re-sent instead) and never an accepted one: its token stops working at once, the account, its audit trail and
   * its history are kept, and nothing is deleted. Who may: whoever manages that KIND of invitation (assertMayManage) — and, for a staff account, the ownership rules of the account itself.
   */
  async cancel(id: number, principal: AuthenticatedUser): Promise<InvitationView> {
    const invitation = await this.findOrFail(id);
    await this.assertMayManage(invitation.principalType, principal);
    if (invitation.principalType === INVITATION_PRINCIPAL.STAFF) {
      // The invitation of a business administrator the PLATFORM handed the installation over to (the initial one, or one the super administrator added later) is the PLATFORM's: only a super
      // administrator cancels it, by the very method (and rule) the Initial setup page's route uses, and everybody else, a business administrator included, is refused whatever Users permissions
      // it holds.
      if (await this.isPlatformHandover(invitation.principalId)) {
        return this.forViewer(await this.cancelForInitialAdministrator(invitation.principalId, principal), principal);
      }
      const actor = actorFrom(principal);
      // A super administrator's account is only ever handled by a super administrator, here too.
      await this.userRoles.assertActorMayModifyUser(actor, invitation.principalId, undefined, { invitation: true });
      await this.userRoles.assertActorMayTakeOverAccount(actor, invitation.principalId, 'cancel the invitation of');
    }
    return this.forViewer(await this.cancelByAdministrator(invitation, principal, "status = 'PENDING' AND expires_at > NOW(6)", INVITATION_MESSAGE.NOT_CANCELLABLE), principal);
  }

  /**
   * Cancels the invitation row — only while it is still in the status `condition` allows (a fixed SQL fragment written in this file, never input): the token stops working at
   * once, the account and the invitation's history are kept, and the cancellation is audited with who did it. The condition is part of the UPDATE, so an acceptance that
   * commits at the same moment wins or loses cleanly — an accepted invitation is never turned into a cancelled one, and nothing here touches the account.
   */
  private async cancelByAdministrator(invitation: AccountInvitation, principal: AuthenticatedUser, condition: string, refusal: string): Promise<InvitationView> {
    const result = await this.invitations
      .createQueryBuilder()
      .update(AccountInvitation)
      .set({ status: INVITATION_STATUS.CANCELLED, cancelledAt: () => 'NOW(6)', cancelReason: INVITATION_CANCEL_REASON.ADMINISTRATOR })
      .where(`id = :id AND ${condition}`, { id: invitation.id })
      .execute();
    if (result.affected !== 1) throw new ConflictException(refusal);

    await this.audit.record({
      moduleName: INVITATION_AUDIT_MODULE,
      entityId: invitation.id,
      action: INVITATION_AUDIT_ACTION.CANCELLED,
      newValue: { reason: INVITATION_CANCEL_REASON.ADMINISTRATOR, principalType: invitation.principalType, principalId: invitation.principalId },
      performedBy: principal.sub,
    });
    return this.toView(await this.findOrFail(invitation.id), await this.namesFor([invitation.createdBy]));
  }

  /**
   * Withdraws the invitation of an account that changed under it — its e-mail was edited, it was deactivated or deleted (called by
   * AccountInvitationSubscriber, inside the transaction that made the change, so both commit or neither does). Only a pending or expired
   * invitation is touched; an accepted one is history.
   */
  async cancelForAccount(type: InvitationPrincipal, id: number, reason: string, manager?: EntityManager): Promise<void> {
    const runner = manager ?? this.dataSource.manager;
    const rows = await runner.getRepository(AccountInvitation).find({
      where: { principalType: type, principalId: id, status: In<InvitationStatus>([INVITATION_STATUS.PENDING, INVITATION_STATUS.EXPIRED]) },
      select: { id: true, createdBy: true },
    });
    for (const row of rows) {
      // The status is checked again inside the UPDATE itself. The SELECT above can be an older snapshot (this runs inside the transaction of
      // an edit that began before an acceptance committed): without this condition the edit would turn that ACCEPTED invitation into a
      // CANCELLED one (found by racing an acceptance against an e-mail edit of the same account). An UPDATE reads the latest committed row.
      const result = await runner
        .createQueryBuilder()
        .update(AccountInvitation)
        .set({ status: INVITATION_STATUS.CANCELLED, cancelledAt: () => 'NOW(6)', cancelReason: reason })
        .where("id = :id AND status IN ('PENDING', 'EXPIRED')", { id: row.id })
        .execute();
      if (result.affected !== 1) continue;
      await this.audit.record(
        {
          moduleName: INVITATION_AUDIT_MODULE,
          entityId: row.id,
          action: INVITATION_AUDIT_ACTION.CANCELLED,
          newValue: { reason, principalType: type, principalId: id },
          // With no signed-in actor (a system withdrawal) the row follows the invitation's issuer into its audit trail instead of falling into the business trail.
          performedBy: row.createdBy ?? undefined,
        },
        runner,
      );
    }
  }

  // ── The business administrators the platform hands the installation over to (the super administrator's handover) ───────────────

  /**
   * The invitation of the FIRST business administrator — and of any further one the super administrator adds — is the one business-account invitation the platform side (SUPER_ADMIN)
   * manages: from the Initial setup page, through SetupService, which has already checked that the account holds BUSINESS_ADMIN, and from the Invitations page. It is the very same invitation as
   * every other (one row per account, one token whose hash is stored, the same e-mail events and audit); only the permission rule differs, and it is stricter: the caller must BE a super
   * administrator (a business administrator, or anyone holding the Users permissions, is refused here whatever the route says), and nothing but the invitation is reachable — the account is never
   * edited, deactivated or deleted through it, and once the invitation is accepted the account is the business's own (UserRoleService.assertActorMayModifyUser). Every method re-checks the
   * invitation's status where it changes it, so a cancel and a re-send that arrive together cannot both win.
   * (The method names say "initial administrator" for history: they serve every handover invitation.)
   */
  private assertPlatformAdministrator(principal: AuthenticatedUser): void {
    if (!this.isSuperAdmin(principal)) throw new ForbiddenException(INVITATION_MESSAGE.PLATFORM_ADMIN_ONLY);
  }

  /** The staff invitations of these accounts, by account id (an account with none is absent). Nothing secret is in a view: no token, no link. */
  async viewsForStaff(userIds: readonly number[]): Promise<Map<number, InvitationView>> {
    if (userIds.length === 0) return new Map();
    const rows = await this.invitations.find({ where: { principalType: INVITATION_PRINCIPAL.STAFF, principalId: In([...userIds]) } });
    const names = await this.namesFor(rows.map((row) => row.createdBy));
    return new Map(rows.map((row) => [row.principalId, this.toView(row, names)]));
  }

  /** Sends the invitation again — only while it is pending or expired. The earlier link stops working; the new one is valid for another 24 hours. */
  async resendForInitialAdministrator(userId: number, principal: AuthenticatedUser): Promise<IssueResult> {
    this.assertPlatformAdministrator(principal);
    return this.issue({
      type: INVITATION_PRINCIPAL.STAFF,
      id: userId,
      actorId: principal.sub,
      enforceSendLimits: true,
      requireStatus: { statuses: [INVITATION_STATUS.PENDING, INVITATION_STATUS.EXPIRED], message: INVITATION_MESSAGE.NOT_RESENDABLE },
    });
  }

  /** A NEW invitation for an account whose earlier one was cancelled — the only way back from a cancellation, and open to the platform administrator alone. */
  async reissueForInitialAdministrator(userId: number, principal: AuthenticatedUser): Promise<IssueResult> {
    this.assertPlatformAdministrator(principal);
    return this.issue({
      type: INVITATION_PRINCIPAL.STAFF,
      id: userId,
      actorId: principal.sub,
      enforceSendLimits: true,
      requireStatus: { statuses: [INVITATION_STATUS.CANCELLED], message: INVITATION_MESSAGE.NOT_REISSUABLE },
    });
  }

  /** Cancels a PENDING invitation (one that has run out reads EXPIRED and is re-sent, not cancelled). The account is kept and an accepted invitation is never touched. */
  async cancelForInitialAdministrator(userId: number, principal: AuthenticatedUser): Promise<InvitationView> {
    this.assertPlatformAdministrator(principal);
    const invitation = await this.invitations.findOne({ where: { principalType: INVITATION_PRINCIPAL.STAFF, principalId: userId } });
    if (!invitation) throw new NotFoundException(INVITATION_MESSAGE.NOT_FOUND);
    return this.cancelByAdministrator(invitation, principal, "status = 'PENDING' AND expires_at > NOW(6)", INVITATION_MESSAGE.NOT_CANCELLABLE);
  }

  // ── Reading ───────────────────────────────────────────────────────────────────────────────────

  /**
   * The invitations the caller may see — by WHOSE they are (INVITATION_KIND) and in the caller's WORKING scope (workingScope). The two scopes never see each other's invitations (the same rule as the
   * Users list, docs/PLATFORM_RBAC.md), and the SUPER_ADMIN — the one cross-scope identity — names the scope it wants (`?scope=`; the platform's when it names none):
   *  - PLATFORM scope (a platform-only administrator, or the super administrator on the platform side), with PLATFORM_ADMIN_VIEW: the invitations of the PLATFORM administrators — the accounts that hold a
   *    platform role (SYSTEM_ADMIN, other platform roles; the owner's own only for a super administrator) — and, for the super administrator only, the invitations of the business administrators it
   *    handed the installation over to (the initial one, and any it added later: INITIAL / ADDITIONAL_BUSINESS_ADMIN). Never the business's other invitations (internal users, customers): those are the
   *    business administrator's, and all a platform-ONLY administrator may read of them is the anonymous status summary (businessSummary);
   *  - BUSINESS scope (a business administrator or any business role, or the super administrator on the business side): the BUSINESS invitations only — internal users' (VIEW_USER) and customers'
   *    (VIEW_CUSTOMER) — never a platform administrator's and never the handover invitations of the platform. Whatever the caller sees, a delivery error is the mail server's own words only for a
   *    platform-side caller (forViewer).
   * Each row says whose it is (`kind`, `owner`) and what the caller may do with it (`actions`). The permission check comes first and reads nothing else, so a caller without the code is refused before
   * any lookup.
   */
  async list(query: InvitationQueryDto, principal: AuthenticatedUser): Promise<PaginatedResult<InvitationView>> {
    const actor = actorFrom(principal);
    const wanted: RbacScope = workingScope(actor) ?? RBAC_SCOPE.BUSINESS;
    const platformScope = wanted === RBAC_SCOPE.SYSTEM;
    const superAdmin = isSuperAdminActor(actor);
    const granted = await this.grantedCodes(principal);
    const allowed: InvitationPrincipal[] = [];
    if (platformScope) {
      // A platform-only principal never holds a business code (the resolver drops them), so its one door is PLATFORM_ADMIN_VIEW.
      if (granted.has(ACTION_CODES.PLATFORM_ADMIN_VIEW)) allowed.push(INVITATION_PRINCIPAL.STAFF);
    } else {
      if (granted.has(ACTION_CODES.VIEW_USER)) allowed.push(INVITATION_PRINCIPAL.STAFF);
      if (granted.has(ACTION_CODES.VIEW_CUSTOMER)) allowed.push(INVITATION_PRINCIPAL.CUSTOMER);
    }
    if (allowed.length === 0) throw new ForbiddenException(INVITATION_MESSAGE.MAY_NOT_VIEW);
    if (query.principalType && !allowed.includes(query.principalType)) throw new ForbiddenException(INVITATION_MESSAGE.MAY_NOT_VIEW);

    const qb = this.invitations.createQueryBuilder('i').where('i.principal_type IN (:...allowed)', { allowed });
    const own = await this.ownership();
    if (platformScope) {
      // The platform administrators' accounts (the owner's own only for a super administrator) — plus, for the super administrator, the handover invitations.
      const platformAdmins = superAdmin ? own.platformAccount.sql : `(${own.platformAccount.sql} AND NOT ${own.ownerAccount.sql})`;
      qb.andWhere(`(${platformAdmins}${superAdmin ? ` OR ${own.handover.sql}` : ''})`, { ...own.platformAccount.params, ...own.ownerAccount.params, ...(superAdmin ? own.handover.params : {}) });
    } else {
      // The business's own: for the staff rows, not a platform account and not a handover invitation of the platform; customer rows are the business's as they are.
      qb.andWhere(`(i.principal_type <> :staffType OR (NOT ${own.platformAccount.sql} AND NOT ${own.handover.sql}))`, {
        staffType: INVITATION_PRINCIPAL.STAFF,
        ...own.platformAccount.params,
        ...own.handover.params,
      });
    }
    if (query.kind) {
      // A filter only ever narrows the rows the caller already may see (a kind of the other scope simply matches nothing).
      const staffOnly = 'i.principal_type = :kindStaffType';
      const kindParams = { kindStaffType: INVITATION_PRINCIPAL.STAFF, kindCustomerType: INVITATION_PRINCIPAL.CUSTOMER, ...own.platformAccount.params, ...own.handover.params, ...own.initial.params };
      switch (query.kind) {
        case INVITATION_KIND.CUSTOMER:
          qb.andWhere('i.principal_type = :kindCustomerType', kindParams);
          break;
        case INVITATION_KIND.PLATFORM_ADMINISTRATOR:
          qb.andWhere(`(${staffOnly} AND ${own.platformAccount.sql})`, kindParams);
          break;
        case INVITATION_KIND.INITIAL_BUSINESS_ADMIN:
          qb.andWhere(`(${staffOnly} AND NOT ${own.platformAccount.sql} AND ${own.initial.sql})`, kindParams);
          break;
        case INVITATION_KIND.ADDITIONAL_BUSINESS_ADMIN:
          qb.andWhere(`(${staffOnly} AND ${own.handover.sql} AND NOT ${own.initial.sql})`, kindParams);
          break;
        default:
          qb.andWhere(`(${staffOnly} AND NOT ${own.platformAccount.sql} AND NOT ${own.handover.sql})`, kindParams);
      }
    }
    if (query.principalType) qb.andWhere('i.principal_type = :principalType', { principalType: query.principalType });
    if (query.principalId !== undefined) qb.andWhere('i.principal_id = :principalId', { principalId: query.principalId });

    if (query.status === INVITATION_STATUS.PENDING) {
      qb.andWhere("i.status = 'PENDING' AND i.expires_at > NOW(6)");
    } else if (query.status === INVITATION_STATUS.EXPIRED) {
      qb.andWhere("(i.status = 'EXPIRED' OR (i.status = 'PENDING' AND i.expires_at <= NOW(6)))");
    } else if (query.status) {
      qb.andWhere('i.status = :status', { status: query.status });
    }
    // Every word of the search must be found in the e-mail address or the recipient's name; % and _ are literal characters, as in every other list of this project.
    applySearch(qb, ['i.email', 'i.recipient_name'], query.search);
    qb.orderBy('i.createdAt', 'DESC').addOrderBy('i.id', 'DESC');

    const page = await paginate(qb, query);
    const names = await this.namesFor(page.items.map((item) => item.createdBy));
    const kinds = await this.kindsFor(page.items);
    return {
      items: page.items.map((item) => {
        const kind = kinds.get(item.id);
        const view = this.toView(item, names, kind);
        return this.forViewer({ ...view, actions: this.actionsFor(view, kind, granted, superAdmin, platformScope) }, principal);
      }),
      pagination: page.pagination,
    };
  }

  /**
   * What the caller may do with a row, as a hint for the page's buttons — the same rules the actions themselves enforce (status, then ownership, then the permissions), so the page never offers a
   * button the API would refuse:
   *   resend  — a PENDING or EXPIRED invitation;     cancel — a PENDING (not yet expired) invitation;
   *   reissue — a CANCELLED invitation of a handover (the super administrator's alone; any other cancelled invitation is invited again from the account).
   * Ownership: a handover invitation (INITIAL / ADDITIONAL_BUSINESS_ADMIN) is the super administrator's alone; a platform administrator's needs the PLATFORM_ADMIN_* permissions of the platform
   * twin; an internal user's EDIT_USER (+ RESET_USER_PASSWORD to resend); a customer's EDIT_CUSTOMER. An accepted invitation offers nothing.
   */
  private actionsFor(view: InvitationView, kind: InvitationKind | undefined, granted: ReadonlySet<string>, superAdmin: boolean, platformScope: boolean): InvitationActions {
    const none: InvitationActions = { resend: false, cancel: false, reissue: false };
    if (kind === undefined || view.status === INVITATION_STATUS.ACCEPTED) return none;
    let mayManage: boolean;
    let mayResend: boolean;
    switch (kind) {
      case INVITATION_KIND.INITIAL_BUSINESS_ADMIN:
      case INVITATION_KIND.ADDITIONAL_BUSINESS_ADMIN:
        mayManage = mayResend = superAdmin;
        break;
      case INVITATION_KIND.PLATFORM_ADMINISTRATOR:
        mayManage = granted.has(ACTION_CODES.PLATFORM_ADMIN_EDIT);
        mayResend = mayManage && granted.has(ACTION_CODES.PLATFORM_ADMIN_RESET_PASSWORD);
        break;
      case INVITATION_KIND.CUSTOMER:
        mayManage = mayResend = granted.has(ACTION_CODES.EDIT_CUSTOMER);
        break;
      default:
        // an internal user's — (a super administrator on the platform side is not offered these rows at all)
        mayManage = !platformScope && granted.has(ACTION_CODES.EDIT_USER);
        mayResend = mayManage && granted.has(ACTION_CODES.RESET_USER_PASSWORD);
    }
    const handover = kind === INVITATION_KIND.INITIAL_BUSINESS_ADMIN || kind === INVITATION_KIND.ADDITIONAL_BUSINESS_ADMIN;
    return {
      resend: mayResend && (view.status === INVITATION_STATUS.PENDING || view.status === INVITATION_STATUS.EXPIRED),
      cancel: mayManage && view.status === INVITATION_STATUS.PENDING,
      reissue: handover && mayManage && view.status === INVITATION_STATUS.CANCELLED,
    };
  }

  /**
   * What a PLATFORM administrator may read of the BUSINESS's own invitations (its internal users', not its customers'): the number in each status and the number whose e-mail did not go out —
   * numbers only (InvitationBusinessSummary). The platform owns the mail server, so it must be able to see that the business's invitations are not being delivered; it does not own the business's
   * people, so it never sees who they are. A row-level view of those invitations would hand the platform administrator the business's staff list, which the Users list withholds from it on
   * purpose — a count by status carries no name, address or id. Everyone but a platform administrator holding PLATFORM_ADMIN_VIEW is refused, before anything is read.
   */
  async businessSummary(principal: AuthenticatedUser): Promise<InvitationBusinessSummary> {
    const actor = actorFrom(principal);
    if (!isSystemScopeActor(actor) || !(await this.grantedCodes(principal)).has(ACTION_CODES.PLATFORM_ADMIN_VIEW)) throw new ForbiddenException(INVITATION_MESSAGE.MAY_NOT_VIEW);

    // The business's own internal users' invitations: not a platform account's, and not a handover invitation of the platform (the initial / additional business administrator's).
    const own = await this.ownership();
    const rows = await this.invitations
      .createQueryBuilder('i')
      .select("CASE WHEN i.status = 'PENDING' AND i.expires_at <= NOW(6) THEN 'EXPIRED' ELSE i.status END", 'status')
      .addSelect('COUNT(*)', 'total')
      .addSelect("SUM(CASE WHEN i.last_send_error IS NOT NULL AND i.status IN ('PENDING', 'EXPIRED') THEN 1 ELSE 0 END)", 'notDelivered')
      .where('i.principal_type = :staffType', { staffType: INVITATION_PRINCIPAL.STAFF })
      .andWhere(`NOT ${own.platformAccount.sql} AND NOT ${own.handover.sql}`, { ...own.platformAccount.params, ...own.handover.params })
      .groupBy('1')
      .getRawMany<{ status: InvitationStatus; total: string | number; notDelivered: string | number | null }>();

    const summary: InvitationBusinessSummary = { pending: 0, accepted: 0, expired: 0, cancelled: 0, notDelivered: 0 };
    for (const row of rows) {
      const total = Number(row.total);
      if (row.status === INVITATION_STATUS.PENDING) summary.pending = total;
      else if (row.status === INVITATION_STATUS.ACCEPTED) summary.accepted = total;
      else if (row.status === INVITATION_STATUS.EXPIRED) summary.expired = total;
      else if (row.status === INVITATION_STATUS.CANCELLED) summary.cancelled = total;
      summary.notDelivered += Number(row.notDelivered ?? 0);
    }
    return summary;
  }

  /**
   * Whose each of these invitations is (INVITATION_KIND), by invitation id. Derived from the ACCOUNT (and, for a business administrator, from who issued the invitation), with the very predicates the
   * list filters on (ownership), so what a row is called and whether the caller may see it can never disagree: a customer's is CUSTOMER; a staff account holding a platform role is
   * PLATFORM_ADMINISTRATOR (a platform role wins, even on an account that also holds a business role — such an account is the platform's until its roles are sorted out, see
   * scripts/maintenance/audit-iam-rbac.ts); the initial business administrator's is INITIAL_BUSINESS_ADMIN; a later business administrator whose invitation a platform administrator issued is
   * ADDITIONAL_BUSINESS_ADMIN; every other staff account is BUSINESS_USER.
   */
  private async kindsFor(rows: readonly AccountInvitation[]): Promise<Map<number, InvitationKind>> {
    const kinds = new Map<number, InvitationKind>();
    const staff = rows.filter((row) => row.principalType === INVITATION_PRINCIPAL.STAFF);
    for (const row of rows) if (row.principalType !== INVITATION_PRINCIPAL.STAFF) kinds.set(row.id, INVITATION_KIND.CUSTOMER);
    if (staff.length === 0) return kinds;

    const own = await this.ownership();
    const idsOf = async (predicate: { sql: string; params: Record<string, unknown> }): Promise<Set<number>> => {
      const matching = await this.invitations
        .createQueryBuilder('i')
        .select('i.id', 'id')
        .where('i.id IN (:...ids)', { ids: staff.map((row) => row.id) })
        .andWhere(predicate.sql, predicate.params)
        .getRawMany<{ id: number | string }>();
      return new Set(matching.map((row) => Number(row.id)));
    };
    const [platformIds, handoverIds] = await Promise.all([idsOf(own.platformAccount), idsOf({ sql: own.handover.sql, params: own.handover.params })]);
    for (const row of staff) {
      const initial = own.initialId !== null && row.principalId === own.initialId;
      kinds.set(
        row.id,
        platformIds.has(row.id)
          ? INVITATION_KIND.PLATFORM_ADMINISTRATOR
          : initial
            ? INVITATION_KIND.INITIAL_BUSINESS_ADMIN
            : handoverIds.has(row.id)
              ? INVITATION_KIND.ADDITIONAL_BUSINESS_ADMIN
              : INVITATION_KIND.BUSINESS_USER,
      );
    }
    return kinds;
  }

  /** The ids of the PLATFORM roles — SUPER_ADMIN, SYSTEM_ADMIN and the roles of the scope registry; empty when there is no registry (the predicate then falls back to the two predefined names). */
  private async platformRoleIdList(): Promise<number[]> {
    return this.rbacScope ? [...(await this.rbacScope.systemRoleIds())] : [];
  }

  /**
   * The SQL (with its bound parameters) for "the account in `userColumn` holds a PLATFORM role" — the one predicate every scope decision of this module is made with. By role id (the scope registry) when
   * there are platform roles; otherwise by the EXACT names of the two predefined platform roles, SUPER_ADMIN and SYSTEM_ADMIN (BINARY: the database compares names case- and accent-insensitively, and
   * only the reserved name itself is the protected role). `1 = 0` when neither exists. The parameter names are fixed, so one query may use the fragment more than once.
   */
  private holdsSystemScopeRoleSql(userColumn: string, systemRoleIds: readonly number[]): { sql: string; params: Record<string, unknown> } {
    const exists = (condition: string) => `EXISTS (
            SELECT 1
            FROM user_roles ur_platform
            INNER JOIN roles r_platform ON r_platform.id = ur_platform.role_id AND r_platform.deleted_at IS NULL
            WHERE ur_platform.user_id = ${userColumn}
              AND ur_platform.deleted_at IS NULL
              AND ${condition}
          )`;
    if (systemRoleIds.length > 0) return { sql: exists('r_platform.id IN (:...scopePlatformRoleIds)'), params: { scopePlatformRoleIds: [...systemRoleIds] } };
    const names = [...SYSTEM_PROTECTED_ROLE_NAMES];
    if (names.length === 0) return { sql: '1 = 0', params: {} };
    return { sql: exists('BINARY r_platform.role_name IN (:...scopePlatformRoleNames)'), params: { scopePlatformRoleNames: names } };
  }

  /** The SQL (with its bound parameter) for "the account in `userColumn` holds the role named `roleName`" — the EXACT stored name (BINARY), under an alias of its own so it can sit beside the platform predicate. */
  private holdsNamedRoleSql(userColumn: string, alias: string, paramName: string): string {
    return `EXISTS (
            SELECT 1
            FROM user_roles ur_${alias}
            INNER JOIN roles r_${alias} ON r_${alias}.id = ur_${alias}.role_id AND r_${alias}.deleted_at IS NULL
            WHERE ur_${alias}.user_id = ${userColumn}
              AND ur_${alias}.deleted_at IS NULL
              AND BINARY r_${alias}.role_name = :${paramName}
          )`;
  }

  /**
   * The ownership predicates every scope decision of this module is made with — one place, so the list, its kind filter, the summary and the per-row kind can never disagree:
   *   platformAccount — the invited staff account holds a PLATFORM role;
   *   ownerAccount    — the invited staff account holds SUPER_ADMIN (the owner's own invitation, if it ever has one: not shown to anybody but a super administrator);
   *   initial         — the invited account IS the initial business administrator (`1 = 0` when there is none);
   *   handover        — the invitation is a HANDOVER of the platform: the invited staff account holds BUSINESS_ADMIN (and no platform role) and is either the initial business administrator or was
   *                     invited by a platform administrator (the INVITATION'S last issuer holds a platform role — the super administrator adding another business administrator). A business
   *                     administrator the BUSINESS invited is not a handover: it is the business's own internal user.
   * `initialId` is the initial business administrator's account id (null when there is none).
   */
  private async ownership(): Promise<{
    platformAccount: { sql: string; params: Record<string, unknown> };
    ownerAccount: { sql: string; params: Record<string, unknown> };
    initial: { sql: string; params: Record<string, unknown> };
    handover: { sql: string; params: Record<string, unknown> };
    initialId: number | null;
  }> {
    const systemRoleIds = await this.platformRoleIdList();
    const platformAccount = this.holdsSystemScopeRoleSql('i.principal_id', systemRoleIds);
    const issuedByPlatform = this.holdsSystemScopeRoleSql('i.created_by', systemRoleIds);
    const ownerAccount = { sql: this.holdsNamedRoleSql('i.principal_id', 'owner', 'invitationOwnerRole'), params: { invitationOwnerRole: ROLES.SUPER_ADMIN } };
    const businessAdmin = { sql: this.holdsNamedRoleSql('i.principal_id', 'bizadmin', 'invitationBusinessAdminRole'), params: { invitationBusinessAdminRole: ROLES.BUSINESS_ADMIN } };
    const initialId = await this.initialBusinessAdministratorId();
    const initial = initialId === null ? { sql: '1 = 0', params: {} } : { sql: 'i.principal_id = :initialBusinessAdminId', params: { initialBusinessAdminId: initialId } };
    const handover = {
      sql: `(i.principal_type = :handoverStaffType AND NOT ${platformAccount.sql} AND ${businessAdmin.sql} AND (${initial.sql} OR ${issuedByPlatform.sql}))`,
      params: { handoverStaffType: INVITATION_PRINCIPAL.STAFF, ...platformAccount.params, ...businessAdmin.params, ...initial.params, ...issuedByPlatform.params },
    };
    return { platformAccount, ownerAccount, initial, handover, initialId };
  }

  /**
   * The INITIAL business administrator's account id: the lowest-id live holder of BUSINESS_ADMIN (matched on its exact name) that holds no platform role, or null when there is none. Derived from the data,
   * like the initial SUPER_ADMIN (UserRoleService.initialAdministratorId) — the setup creates the FIRST business administrator (SetupService.createBusinessAdmin), so it is the oldest account of the
   * role, and it stays "the initial one" after it is activated, which is what keeps its accepted invitation in the platform administrator's list as history. A business administrator added later has a
   * higher id: its invitation is the platform's handover when a platform administrator issued it (ADDITIONAL_BUSINESS_ADMIN) and the business's own when the business did.
   */
  private async initialBusinessAdministratorId(): Promise<number | null> {
    const platformAccount = this.holdsSystemScopeRoleSql('u.id', await this.platformRoleIdList());
    const row = await this.userRows
      .createQueryBuilder('u')
      .select('MIN(u.id)', 'id')
      .where(
        `EXISTS (
          SELECT 1
          FROM user_roles ur_business
          INNER JOIN roles r_business ON r_business.id = ur_business.role_id AND r_business.deleted_at IS NULL
          WHERE ur_business.user_id = u.id
            AND ur_business.deleted_at IS NULL
            AND BINARY r_business.role_name = :businessAdminRole
        )`,
        { businessAdminRole: ROLES.BUSINESS_ADMIN },
      )
      .andWhere(`NOT ${platformAccount.sql}`, platformAccount.params)
      .getRawOne<{ id: number | string | null }>();
    return row?.id === null || row?.id === undefined ? null : Number(row.id);
  }

  /** Whether `userId` is the initial business administrator's account (see initialBusinessAdministratorId). */
  private async isInitialBusinessAdministrator(userId: number): Promise<boolean> {
    return (await this.initialBusinessAdministratorId()) === userId;
  }

  /** Whether the invitation of staff account `userId` is a HANDOVER of the platform (see ownership): the initial business administrator's, or a later business administrator's that a platform
   *  administrator issued. Such an invitation is handled by a super administrator alone. */
  private async isPlatformHandover(userId: number): Promise<boolean> {
    if (await this.isInitialBusinessAdministrator(userId)) return true;
    const own = await this.ownership();
    const row = await this.invitations
      .createQueryBuilder('i')
      .select('i.id', 'id')
      .where('i.principal_type = :lookupStaffType AND i.principal_id = :lookupUserId', { lookupStaffType: INVITATION_PRINCIPAL.STAFF, lookupUserId: userId })
      .andWhere(own.handover.sql, own.handover.params)
      .getRawOne<{ id: number | string }>();
    return row !== undefined && row !== null;
  }

  /**
   * An invitation view as the caller may read it. The mail server is the PLATFORM's: its own error text (host, port, account name, the server's reply) is shown to a platform administrator only; a caller of
   * the business scope reads one fixed sentence saying delivery failed and who to ask. (The invitation's own status and the fact that it failed stay visible — only the infrastructure detail is withheld.)
   */
  private forViewer<T extends { lastSendError?: string | null }>(view: T, principal: AuthenticatedUser): T {
    if (!view.lastSendError || isSystemScopeActor(actorFrom(principal))) return view;
    return { ...view, lastSendError: INVITATION_MESSAGE.DELIVERY_FAILED_FOR_BUSINESS };
  }

  /** The first name and masked address behind a link, so the acceptance page can greet the person — and the language the e-mail was written in,
   *  so the page opens in the same one (and right to left when it is Arabic). Nothing else. */
  async validate(
    dto: ValidateInvitationDto,
  ): Promise<{ firstName: string; email: string; principalType: InvitationPrincipal; expiresAt: Date; locale: 'en' | 'ar' }> {
    const invitation = await this.findUsable(hashSecureToken(dto.token));
    if (!invitation) throw new BadRequestException(INVITATION_MESSAGE.INVALID_LINK);
    const account = await this.loadAccount(this.dataSource.manager, invitation.principalType, invitation.principalId, false);
    if (!account || !account.awaitingSetup || !sameEmail(account.email, invitation.email)) {
      throw new BadRequestException(INVITATION_MESSAGE.INVALID_LINK);
    }
    return {
      firstName: account.firstName,
      email: maskEmailAddress(invitation.email),
      principalType: invitation.principalType,
      expiresAt: invitation.expiresAt,
      locale: account.locale,
    };
  }

  // ── Accepting ─────────────────────────────────────────────────────────────────────────────────

  /**
   * Consumes the link: the person's own password is stored, the account becomes usable and the acceptance is audited — all in one
   * transaction. The only inputs are the token and the password; which account, and what it may do, come from the server's own rows.
   */
  async accept(dto: AcceptInvitationDto): Promise<{ accepted: true; accountActive: boolean }> {
    const tokenHash = hashSecureToken(dto.token);
    // A cheap read first, so a made-up token costs no password hashing. It also says which account the link is for, so the transaction below can
    // lock that account BEFORE it claims the link: issuing and the entity subscriber take the account row first and the invitation row second,
    // and taking them in the same order here keeps an acceptance and an edit of the same account from deadlocking.
    const preliminary = await this.findUsable(tokenHash);
    if (!preliminary) throw new BadRequestException(INVITATION_MESSAGE.INVALID_LINK);
    const passwordHash = await bcrypt.hash(dto.password, PASSWORD_HASH_ROUNDS);

    const outcome = await this.dataSource.transaction(async (manager) => {
      const account = await this.loadAccount(manager, preliminary.principalType, preliminary.principalId, true);

      // The single-use claim: the database decides, on its own clock, whether this link is still good — and exactly one request can win it.
      const claim = await manager
        .createQueryBuilder()
        .update(AccountInvitation)
        .set({ status: INVITATION_STATUS.ACCEPTED, acceptedAt: () => 'NOW(6)' })
        .where("token_hash = :tokenHash AND status = 'PENDING' AND expires_at > NOW(6)", { tokenHash })
        .execute();
      if (claim.affected !== 1) return { ok: false as const };

      const invitation = await manager.getRepository(AccountInvitation).findOne({ where: { tokenHash } });
      if (!invitation) return { ok: false as const };

      if (!account || !account.awaitingSetup || !sameEmail(account.email, invitation.email)) {
        // The account is gone, was deactivated, set up another way or changed its address since the link was sent: the link is withdrawn
        // (and that is committed), the acceptance is refused.
        await manager
          .createQueryBuilder()
          .update(AccountInvitation)
          .set({ status: INVITATION_STATUS.CANCELLED, acceptedAt: null, cancelledAt: () => 'NOW(6)', cancelReason: INVITATION_CANCEL_REASON.ACCOUNT_NOT_AWAITING_SETUP })
          .where('id = :id', { id: invitation.id })
          .execute();
        await this.audit.record(
          {
            moduleName: INVITATION_AUDIT_MODULE,
            entityId: invitation.id,
            action: INVITATION_AUDIT_ACTION.CANCELLED,
            newValue: { reason: INVITATION_CANCEL_REASON.ACCOUNT_NOT_AWAITING_SETUP, principalType: invitation.principalType, principalId: invitation.principalId },
            performedBy: invitation.createdBy ?? undefined,
          },
          manager,
        );
        return { ok: false as const };
      }

      // Whether the account can be used now: a staff account always can; a customer's only when its Security Deposit is already resolved (a
      // customer who still owes one has a password but stays INACTIVE until the deposit is verified, exactly as with the legacy link).
      let activated = true;
      if (invitation.principalType === INVITATION_PRINCIPAL.STAFF) {
        // Roles were granted when the account was created, by someone allowed to grant them; accepting changes none of that.
        await manager.getRepository(User).update(account.id, { passwordHash, passwordUpdatedAt: new Date(), mustChangePassword: false, active: true });
      } else {
        ({ activated } = await this.customers.completeAccountSetup(account.id, passwordHash, manager));
      }
      // A new credential ends every session the previous one (or a stolen refresh cookie) could have opened — as every other password change does.
      // A first-time invitee has none, so for them this is a no-op.
      await revokeUserSessions(manager, invitation.principalType, account.id);

      await this.audit.record(
        {
          moduleName: INVITATION_AUDIT_MODULE,
          entityId: invitation.id,
          action: INVITATION_AUDIT_ACTION.ACCEPTED,
          newValue: { principalType: invitation.principalType, principalId: invitation.principalId, sessionsRevoked: true, accountActive: activated },
          performedBy: invitation.principalType === INVITATION_PRINCIPAL.STAFF ? account.id : undefined,
        },
        manager,
      );
      return { ok: true as const, invitation, account, activated };
    });

    if (!outcome.ok) throw new BadRequestException(INVITATION_MESSAGE.INVALID_LINK);
    // "Your account is ready" is only true when it is: a customer who still owes a Security Deposit was already told, in the invitation, that the
    // account activates once the payment is verified — telling them it is ready now would be wrong.
    if (outcome.activated) await this.notifyActivated(outcome.invitation, outcome.account);
    // `accountActive` lets the page say the right thing: "your account is ready" — or, for a customer who still owes a Security Deposit, that the
    // password is set and the account activates once the payment is verified. It tells nobody anything they could not see by signing in.
    return { accepted: true, accountActive: outcome.activated };
  }

  /** The "Account Activated" message — best effort: the account is active whether or not it can be delivered. */
  private async notifyActivated(invitation: AccountInvitation, account: AccountSnapshot): Promise<void> {
    try {
      const base = this.portalBase(invitation.principalType);
      if ('error' in base) return;
      await this.dispatch.sendForEvent(
        EMAIL_EVENT.ACCOUNT_ACTIVATED,
        { to: invitation.email, locale: account.locale },
        {
          firstName: account.firstName,
          lastName: account.lastName,
          email: invitation.email,
          invitedBy: await this.inviterName(invitation.createdBy),
          signInLink: `${base.url}${INVITATION_WEB_PATH.SIGN_IN}`,
        },
      );
    } catch (error) {
      this.logger.warn(`The activation confirmation for invitation ${invitation.id} could not be sent: ${describeError(error)}`);
    }
  }

  // ── Expiry ────────────────────────────────────────────────────────────────────────────────────

  /**
   * Marks invitations whose time ran out as EXPIRED, audits each, and sends the "Invitation Expired" message — once, to the invitee only.
   * Safe to run on several instances at once: each row changes state by a conditional UPDATE that only one of them can win. Returns how many
   * it expired. (There is no in-app notification system to tell the inviting administrator; the Invitations screen shows the status.)
   */
  async expireDue(): Promise<number> {
    const due = await this.invitations
      .createQueryBuilder('i')
      .select(['i.id'])
      .where("i.status = 'PENDING' AND i.expires_at <= NOW(6)")
      .orderBy('i.id', 'ASC')
      .limit(100)
      .getMany();

    let expired = 0;
    for (const row of due) {
      const claim = await this.invitations
        .createQueryBuilder()
        .update(AccountInvitation)
        .set({ status: INVITATION_STATUS.EXPIRED })
        .where("id = :id AND status = 'PENDING' AND expires_at <= NOW(6)", { id: row.id })
        .execute();
      if (claim.affected !== 1) continue;
      expired += 1;

      const invitation = await this.invitations.findOne({ where: { id: row.id } });
      if (!invitation) continue;
      await this.audit.record({
        moduleName: INVITATION_AUDIT_MODULE,
        entityId: invitation.id,
        action: INVITATION_AUDIT_ACTION.EXPIRED,
        newValue: { principalType: invitation.principalType, principalId: invitation.principalId },
        // The scheduler has no actor: the row follows the invitation's issuer into its audit trail (a platform administrator's invitation is the platform trail's), not the business trail.
        performedBy: invitation.createdBy ?? undefined,
      });
      await this.notifyExpired(invitation);
    }
    return expired;
  }

  private async notifyExpired(invitation: AccountInvitation): Promise<void> {
    try {
      const account = await this.loadAccount(this.dataSource.manager, invitation.principalType, invitation.principalId, false);
      // Nobody to tell if the account is gone or was set up another way meanwhile.
      if (!account || !account.awaitingSetup || !sameEmail(account.email, invitation.email)) return;

      const result = await this.dispatch.sendForEvent(
        EMAIL_EVENT.INVITATION_EXPIRED,
        { to: invitation.email, locale: account.locale },
        {
          firstName: account.firstName,
          lastName: account.lastName,
          email: invitation.email,
          invitedBy: await this.inviterName(invitation.createdBy),
        },
      );
      if (result.sent) {
        await this.invitations
          .createQueryBuilder()
          .update(AccountInvitation)
          .set({ expiredNotifiedAt: () => 'NOW(6)' })
          .where('id = :id', { id: invitation.id })
          .execute();
      }
    } catch (error) {
      this.logger.warn(`The expiry notice for invitation ${invitation.id} could not be sent: ${describeError(error)}`);
    }
  }

  // ── Checks ────────────────────────────────────────────────────────────────────────────────────

  /** Whether the caller is a super administrator, judged from the live role names JwtStrategy re-reads on every request. */
  private isSuperAdmin(principal: AuthenticatedUser): boolean {
    return isSuperAdminActor(actorFrom(principal));
  }

  /** Creating a staff account with an invitation takes the Users permission for it (CREATE_USER) — the route says so too, this is the same rule held at the
   *  service. A super administrator passes. For everyone else the protections of the account itself still apply inside UserService.create: only roles the
   *  caller holds every permission of can be given (the assignment boundary), and never SUPER_ADMIN. */
  private async assertMayInviteStaff(principal: AuthenticatedUser, code: string): Promise<void> {
    if (this.isSuperAdmin(principal)) return;
    if (!(await this.grantedCodes(principal)).has(this.staffCode(principal, code))) throw new ForbiddenException(INVITATION_MESSAGE.MAY_NOT_MANAGE);
  }

  /** The Users permission a caller needs to manage a STAFF account: a platform administrator (a holder of a platform role) holds the platform twin of each business Users code
   *  (docs/PLATFORM_RBAC.md) — PLATFORM_ADMIN_CREATE / _EDIT / _RESET_PASSWORD — and never the business one; everybody else the business code. */
  private staffCode(principal: AuthenticatedUser, businessCode: string): string {
    if (principal.platformScope !== true && !this.isSuperAdmin(principal)) return businessCode;
    switch (businessCode) {
      case ACTION_CODES.CREATE_USER:
        return ACTION_CODES.PLATFORM_ADMIN_CREATE;
      case ACTION_CODES.EDIT_USER:
        return ACTION_CODES.PLATFORM_ADMIN_EDIT;
      case ACTION_CODES.RESET_USER_PASSWORD:
        return ACTION_CODES.PLATFORM_ADMIN_RESET_PASSWORD;
      default:
        return businessCode;
    }
  }

  /** The Action codes the caller holds right now (live roles plus their own inline policies). */
  private grantedCodes(principal: AuthenticatedUser): Promise<Set<string>> {
    return this.iam.getActionCodesGrantedByPoliciesForRoles(principal.roleIds ?? [principal.roleId], principal.sub);
  }

  /** 403 unless the caller may edit this KIND of account (EDIT_USER for staff, EDIT_CUSTOMER for customers). The route only knows "either". */
  private async assertMayManage(type: InvitationPrincipal, principal: AuthenticatedUser): Promise<void> {
    const needed = type === INVITATION_PRINCIPAL.STAFF ? this.staffCode(principal, ACTION_CODES.EDIT_USER) : ACTION_CODES.EDIT_CUSTOMER;
    if (!(await this.grantedCodes(principal)).has(needed)) throw new ForbiddenException(INVITATION_MESSAGE.MAY_NOT_MANAGE);
  }

  /**
   * What it takes to send (or re-send) the link that lets someone choose an EXISTING staff account's first password. That is what a password
   * reset does — whoever holds the mailbox gets a working login — and EDIT_USER can change the account's e-mail address, so EDIT_USER alone
   * must not be enough: it also takes RESET_USER_PASSWORD, a super administrator's account is only ever handled by a super administrator, and
   * the assignment boundary applies (the same three rules as AuthService.adminResetPassword). Creating a NEW staff account with an invitation
   * is covered by CREATE_USER, exactly as creating one with a temporary password is.
   */
  private async assertMayIssueStaffLink(principal: AuthenticatedUser, userId: number, action: string): Promise<void> {
    const granted = await this.grantedCodes(principal);
    if (!granted.has(this.staffCode(principal, ACTION_CODES.EDIT_USER)) || !granted.has(this.staffCode(principal, ACTION_CODES.RESET_USER_PASSWORD))) {
      throw new ForbiddenException(INVITATION_MESSAGE.MAY_NOT_ISSUE_STAFF_LINK);
    }
    const actor = actorFrom(principal);
    // The business accounts the PLATFORM sends a link to: the INITIAL business administrator's activation, and that of a business administrator a platform administrator added (the handover of
    // the installation — the e-mailed link may have expired). It is the platform's invitation, so only a super administrator handles it (assertPlatformAdministrator — the rule the Initial setup
    // page's routes hold too): a business administrator or any other business role, whatever Users permissions it holds, is refused here. The link goes to the address the account ALREADY has;
    // nothing else of that account is within the platform's reach (it cannot edit its e-mail, reset its password or change its roles — UserRoleService.assertActorMayModifyUser), so this hands it no
    // way into the business.
    if (await this.isPlatformHandover(userId)) {
      this.assertPlatformAdministrator(principal);
      return;
    }
    await this.userRoles.assertActorMayModifyUser(actor, userId, undefined, { invitation: true });
    await this.userRoles.assertActorMayTakeOverAccount(actor, userId, action);
  }

  /** The send limits of one invitation: not twice in a minute, and not past the cap of a live invitation. Runs inside issue()'s transaction, after
   *  the account row is locked, so parallel requests for one account take turns. Whether the ACCOUNT may be invited again (it is still waiting to
   *  be set up) is decided there too. */
  private async assertMayResend(invitation: AccountInvitation, manager: EntityManager): Promise<void> {
    // The cap stops a LIVE invitation from being re-sent without end. One that was accepted, cancelled or ran out starts a new round when it is
    // re-opened (issue() resets the count), so "cancel it and invite the person again" works.
    if (invitation.status === INVITATION_STATUS.PENDING && invitation.sentCount >= INVITATION_MAX_SENDS) {
      throw new HttpException(INVITATION_MESSAGE.TOO_MANY_SENDS, HttpStatus.TOO_MANY_REQUESTS);
    }

    const row = await manager
      .getRepository(AccountInvitation)
      .createQueryBuilder('i')
      .select('TIMESTAMPDIFF(SECOND, i.last_sent_at, NOW(6))', 'seconds')
      .where('i.id = :id', { id: invitation.id })
      .getRawOne<{ seconds: string | number | null }>();
    const rawSeconds = row?.seconds;
    const seconds = rawSeconds === null || rawSeconds === undefined ? null : Number(rawSeconds);
    if (seconds !== null && seconds < INVITATION_RESEND_COOLDOWN_SECONDS) {
      throw new HttpException(INVITATION_MESSAGE.RESEND_TOO_SOON, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  private async assertCreationRate(actorId: number): Promise<void> {
    const recent = await this.invitations
      .createQueryBuilder('i')
      .where('i.created_by = :actorId', { actorId })
      .andWhere('i.created_at > DATE_SUB(NOW(6), INTERVAL 1 HOUR)')
      .getCount();
    if (recent >= INVITATION_MAX_CREATED_PER_ACTOR_PER_HOUR) {
      throw new HttpException(INVITATION_MESSAGE.TOO_MANY_CREATED, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  // ── Helpers ───────────────────────────────────────────────────────────────────────────────────

  private async findOrFail(id: number): Promise<AccountInvitation> {
    const invitation = await this.invitations.findOne({ where: { id } });
    if (!invitation) throw new NotFoundException(INVITATION_MESSAGE.NOT_FOUND);
    return invitation;
  }

  /** A link that is still good, judged by the database clock. */
  private findUsable(tokenHash: string): Promise<AccountInvitation | null> {
    return this.invitations
      .createQueryBuilder('i')
      .where('i.token_hash = :tokenHash', { tokenHash })
      .andWhere("i.status = 'PENDING'")
      .andWhere('i.expires_at > NOW(6)')
      .getOne();
  }

  /** The account behind an invitation, read the same way for both kinds. `lock` takes a write lock (inside a transaction). */
  private async loadAccount(manager: EntityManager, type: InvitationPrincipal, id: number, lock: boolean): Promise<AccountSnapshot | null> {
    if (type === INVITATION_PRINCIPAL.STAFF) {
      const qb = manager.getRepository(User).createQueryBuilder('user').addSelect('user.passwordHash').where('user.id = :id', { id });
      if (lock) qb.setLock('pessimistic_write');
      const user = await qb.getOne();
      if (!user) return null;
      return {
        type,
        id: user.id,
        email: user.email ?? null,
        firstName: user.firstName,
        lastName: user.lastName,
        locale: emailLocaleOf(user.preferredLanguageCode),
        // Pending = inactive with no password; an account that was activated, given a password or deactivated is no longer "waiting".
        awaitingSetup: user.active === false && !user.passwordHash,
      };
    }

    // The password hash is a hidden column (select: false); it is read here only to tell "never set a password" from "has one".
    const qb = manager.getRepository(Customer).createQueryBuilder('customer').addSelect('customer.passwordHash').where('customer.id = :id', { id });
    if (lock) qb.setLock('pessimistic_write');
    const customer = await qb.getOne();
    if (!customer) return null;
    const [firstWord = '', ...otherWords] = customer.fullName.trim().split(/\s+/);
    return {
      type,
      id: customer.id,
      email: customer.email ?? null,
      firstName: (customer.firstName ?? firstWord).trim(),
      lastName: (customer.lastName ?? otherWords.join(' ')).trim(),
      locale: emailLocaleOf(customer.preferredLanguage),
      // Waiting for setup = INACTIVE (not activated yet — which also covers a customer who set a password and is waiting on a deposit, or forgot
      // it: the activation e-mail has always been how they get a new one), or ACTIVE but never given a password (a verified deposit activates
      // an account whether or not its owner ever opened the link, and nobody can sign in without one). OVERDUE is a billing suspension that
      // setting up an account must never lift, so it is never "waiting": such customers keep the activation e-mail CustomerService has always sent.
      awaitingSetup:
        customer.accountStatus === CustomerAccountStatus.INACTIVE ||
        (customer.accountStatus === CustomerAccountStatus.ACTIVE && !customer.passwordHash),
    };
  }

  /** The web address invitation links point at, or why there is none. Never taken from the request, and https is required in production. */
  private portalBase(type: InvitationPrincipal): PortalBase {
    const staffUrl = type === INVITATION_PRINCIPAL.STAFF ? this.config.get<string>(INVITATION_ENV.STAFF_PORTAL_URL)?.trim() : undefined;
    const configured = staffUrl || this.config.get<string>(INVITATION_ENV.CUSTOMER_PORTAL_URL)?.trim() || '';
    if (!configured) return { error: INVITATION_MESSAGE.PORTAL_URL_MISSING };

    let parsed: URL;
    try {
      parsed = new URL(configured);
    } catch {
      return { error: INVITATION_MESSAGE.PORTAL_URL_INVALID };
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return { error: INVITATION_MESSAGE.PORTAL_URL_INVALID };
    if (parsed.protocol !== 'https:' && resolveAppEnvironment(process.env.NODE_ENV) === APP_ENVIRONMENT.PRODUCTION) {
      return { error: INVITATION_MESSAGE.PORTAL_URL_NOT_HTTPS };
    }
    return { url: configured.replace(/\/+$/, '') };
  }

  /** The name shown as "invited by": the administrator who issued it, else the company name (an approval has no person behind it). */
  private async inviterName(actorId: number | null): Promise<string> {
    const names = await this.namesFor([actorId]);
    return (actorId !== null ? names.get(actorId) : undefined) ?? (await this.templates.getCompanyName());
  }

  /** The full names of these staff users (deleted ones too), by id. */
  private async namesFor(ids: Array<number | null>): Promise<Map<number, string>> {
    const unique = [...new Set(ids.filter((id): id is number => id !== null))];
    if (unique.length === 0) return new Map();
    const rows = await this.userRows.find({ where: { id: In(unique) }, select: { id: true, firstName: true, lastName: true }, withDeleted: true });
    return new Map(rows.map((row) => [row.id, `${row.firstName} ${row.lastName}`.trim()]));
  }

  private toView(invitation: AccountInvitation, names: Map<number, string>, kind?: InvitationKind): InvitationView {
    const expired = invitation.status === INVITATION_STATUS.PENDING && invitation.expiresAt.getTime() <= Date.now();
    // From what DELIVERY recorded, not from the attempt time (issue() stamps that before the e-mail is sent): a message counts as sent only once
    // deliver() has counted it, so an invitation whose delivery never finished (a restart mid-send) reads NOT_SENT rather than SENT.
    const sendStatus: InvitationSendStatus = invitation.lastSendError ? 'FAILED' : invitation.sentCount > 0 ? 'SENT' : 'NOT_SENT';
    return {
      id: invitation.id,
      principalType: invitation.principalType,
      principalId: invitation.principalId,
      recipientName: invitation.recipientName,
      email: invitation.email,
      status: expired ? INVITATION_STATUS.EXPIRED : invitation.status,
      expiresAt: invitation.expiresAt,
      createdAt: invitation.createdAt,
      lastSentAt: invitation.lastSentAt,
      sentCount: invitation.sentCount,
      sendStatus,
      lastSendError: invitation.lastSendError,
      invitedBy: invitation.createdBy !== null ? (names.get(invitation.createdBy) ?? null) : null,
      acceptedAt: invitation.acceptedAt,
      cancelledAt: invitation.cancelledAt,
      cancelReason: invitation.cancelReason,
      ...(kind !== undefined ? { kind, owner: PLATFORM_OWNED_INVITATION_KINDS.has(kind) ? RBAC_SCOPE.SYSTEM : RBAC_SCOPE.BUSINESS } : {}),
    };
  }
}
