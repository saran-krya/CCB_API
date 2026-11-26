import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import * as bcrypt from 'bcryptjs';
import { DataSource, EntityManager } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AUDIT_ACTION, AUDIT_MODULE } from '../../audit/audit.constants';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { PASSWORD_HASH_ROUNDS } from '../../common/constants/auth.constants';
import { ROLES } from '../../common/constants/global';
import { actorFrom, isSuperAdminActor, SYSTEM_ACTOR } from '../../common/security/actor';
import { exactRoleName, isAdministratorRoleName } from '../../common/security/administrator-roles';
import { releaseSoftDeletedUnique } from '../../common/utils/release-soft-deleted-unique';
import { passwordPolicyViolations } from '../../common/validators/strong-password.validator';
import { MailService } from '../../mail/mail.service';
import { INVITATION_MESSAGE, INVITATION_PRINCIPAL, INVITATION_STATUS } from '../account-invitation/account-invitation.constants';
import { AccountInvitationService, InvitationView } from '../account-invitation/account-invitation.service';
import { AccountInvitation } from '../account-invitation/entities/account-invitation.entity';
import { Attribute, AttributeScope } from '../attribute/entities/attribute.entity';
import { ATTRIBUTE_KEY } from '../attribute/attribute.constants';
import { BusinessAdminProvisioningService } from '../iam/business-admin-provisioning.service';
import { SystemAdminProvisioningService } from '../iam/system-admin-provisioning.service';
import { Role } from '../role/entities/role.entity';
import { SecurityPolicySettings } from '../security-policy/entities/security-policy-settings.entity';
import { SystemHealthService } from '../system-health/system-health.service';
import { User } from '../user/entities/user.entity';
import { UserService } from '../user/user.service';
import { UserRole } from '../user-role/entities/user-role.entity';
import { UserRoleService } from '../user-role/user-role.service';
import { ChangeAdministratorEmailDto, CreateBusinessAdminDto, CreateSystemAdminDto, InitialSuperAdminDto } from './dto/setup.dto';
import { SETUP_AUDIT_ACTION, SETUP_CHECK_STATUS, SETUP_MESSAGE, SETUP_STEP, SetupCheckStatus, SetupStepKey } from './setup.constants';
import { SetupTokenService } from './setup-token.service';

export interface SetupCheck {
  /** Stable key the web app words (i18n); never user-facing text. */
  key: string;
  status: SetupCheckStatus;
  /** A required check that is not `ok` keeps the setup from completing; an optional one is only worth a look. */
  required: boolean;
  /** A fact about the check (a value, a count) — data, not wording. */
  detail?: string | null;
}

export interface SetupStep {
  key: SetupStepKey;
  /** The worst status among its checks. */
  status: SetupCheckStatus;
  checks: SetupCheck[];
}

/** An administrator account of the setup — the system administrator or the business administrator: who they are and whether they can sign in. */
export interface AdministratorSummary {
  id: number;
  firstName: string;
  lastName: string;
  email: string;
  active: boolean;
}
export type BusinessAdministratorSummary = AdministratorSummary;
export type SystemAdministratorSummary = AdministratorSummary;

/** Which of the two initial administrators a setup action is about. */
type AdministratorKind = 'system' | 'business';

/** What the Initial setup page shows of an administrator's invitation: its status and dates. Never a token or a link. */
export type SetupInvitation = Pick<
  InvitationView,
  'id' | 'status' | 'createdAt' | 'lastSentAt' | 'acceptedAt' | 'cancelledAt' | 'expiresAt' | 'sentCount' | 'sendStatus' | 'lastSendError' | 'invitedBy'
>;

export interface AdministratorOverview extends AdministratorSummary {
  /** The invitation of the account; null when it has none (it was created with a temporary password). The invitation says whether the person can come in yet: the setup counts
   *  an administrator as done only once the account is ACTIVE (the invitation accepted), so a pending, expired or cancelled invitation leaves the setup open. */
  invitation: SetupInvitation | null;
}
export type BusinessAdministratorOverview = AdministratorOverview;
export type SystemAdministratorOverview = AdministratorOverview;

const toSetupInvitation = (view: InvitationView | undefined): SetupInvitation | null =>
  view
    ? {
        id: view.id,
        status: view.status,
        createdAt: view.createdAt,
        lastSentAt: view.lastSentAt,
        acceptedAt: view.acceptedAt,
        cancelledAt: view.cancelledAt,
        expiresAt: view.expiresAt,
        sentCount: view.sentCount,
        sendStatus: view.sendStatus,
        lastSendError: view.lastSendError,
        invitedBy: view.invitedBy,
      }
    : null;

export interface SetupOverview {
  completed: boolean;
  canComplete: boolean;
  steps: SetupStep[];
  /** The platform's own administrators — the accounts that hold the predefined SYSTEM_ADMIN role. */
  systemAdministrators: SystemAdministratorOverview[];
  /** A role named SYSTEM_ADMIN exists that is not system-managed: the predefined role cannot be provisioned (nor an account created) until it is renamed. It is never adopted. */
  systemAdminRoleBlocked: { holderCount: number } | null;
  businessAdministrators: BusinessAdministratorOverview[];
  /** A role named BUSINESS_ADMIN exists that is not system-managed: creating the first business administrator needs `adoptExistingRole`. */
  businessAdminRoleNeedsAdoption: { holderCount: number } | null;
}

const worst = (checks: readonly SetupCheck[]): SetupCheckStatus =>
  checks.some((check) => check.status === SETUP_CHECK_STATUS.ACTION_REQUIRED)
    ? SETUP_CHECK_STATUS.ACTION_REQUIRED
    : checks.some((check) => check.status === SETUP_CHECK_STATUS.WARNING)
      ? SETUP_CHECK_STATUS.WARNING
      : SETUP_CHECK_STATUS.OK;

/**
 * INITIAL APPLICATION SETUP — the controlled first-launch flow of one on-premise installation.
 *
 *  1. FIRST LAUNCH: an installation with no SUPER_ADMIN (BOOTSTRAP_SEED_ADMIN=false, or every account lost) offers a public page that creates the first
 *     one. It is not open registration: the request must carry the one-time setup token the API printed to its own log (SetupTokenService), the
 *     check and the insert run in one transaction under a lock on the SUPER_ADMIN role (two requests cannot both win), the person chooses their own
 *     password under the usual policy, and once any SUPER_ADMIN exists the door is shut for good. Nothing is hard-coded: no default password exists here.
 *  2. PLATFORM SETUP (SUPER_ADMIN): an overview of what the platform needs — the application and database, security, infrastructure (SMTP, Redis),
 *     global defaults — then the creation of the first SYSTEM_ADMIN and of the first BUSINESS_ADMIN, then completion. Optional pieces (SMTP, Redis) are warnings, never blockers.
 *  2a. THE FIRST SYSTEM_ADMIN — the platform's own administrator (System Administration only): created by the SUPER_ADMIN with NO role and NO policy choice. Before any account is
 *     made the predefined, protected SYSTEM_ADMIN role is VERIFIED through SystemAdminProvisioningService — found or created (never duplicated), its system-managed policy attached,
 *     that policy really carrying the platform permissions — and only then assigned, by the API, as the account's one role. Whatever the request says about roles is ignored: the DTO has
 *     no role field, so no business role (and not SUPER_ADMIN) can ever reach the account through here. A role that already carries the name without being system-managed is refused,
 *     never adopted. Delivery, retry-safety and the completion rule are the business administrator's below: invited by e-mail or given a temporary password, the same address again returns
 *     the account, a different one is refused (further system administrators are created under System Administration → System users, POST /account-invitations/system-administrators).
 *  3. THE FIRST BUSINESS_ADMIN: created by the SUPER_ADMIN with NO role choice — the predefined BUSINESS_ADMIN role is found or created
 *     (BusinessAdminProvisioningService, idempotent) and assigned by the API, so the account can run the business at its first sign-in with no
 *     permission picked by hand and none of the platform's. The account is invited by e-mail, or — for an installation with no e-mail — created with a
 *     temporary password that must be replaced at the first sign-in. Retrying with the same address returns the account instead of making a second.
 *     The setup counts this step as done only when the account is ACTIVE — i.e. the invitation was accepted (or the account was created with a password): until
 *     then it cannot be completed, and a setup already marked complete reads as incomplete again if no active business administrator exists (see overview()).
 *     The system administrator's step follows the very same rule, so the setup is complete only when BOTH administrators can sign in.
 *
 * Existing installations are never forced through any of it: the first-launch page only exists while there is no SUPER_ADMIN, and the setup overview is
 * a page the SUPER_ADMIN may open (it never redirects anyone). Completing the setup stops nothing: SUPER_ADMIN stays the platform administrator.
 */
@Injectable()
export class SetupService {
  private readonly logger = new Logger(SetupService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly tokens: SetupTokenService,
    private readonly provisioning: BusinessAdminProvisioningService,
    private readonly systemProvisioning: SystemAdminProvisioningService,
    private readonly users: UserService,
    private readonly userRoles: UserRoleService,
    private readonly invitations: AccountInvitationService,
    private readonly mail: MailService,
    private readonly health: SystemHealthService,
    private readonly audit: AuditService,
  ) {}

  // ── Reads ───────────────────────────────────────────────────────────────────────────────────

  private async superAdminRole(manager: EntityManager = this.dataSource.manager): Promise<Role | null> {
    const candidates = await manager.getRepository(Role).find({ where: { roleName: ROLES.SUPER_ADMIN } });
    return candidates.find((role) => isAdministratorRoleName(role.roleName)) ?? null;
  }

  private holders(manager: EntityManager, roleId: number) {
    return manager
      .createQueryBuilder(User, 'u')
      .innerJoin(UserRole, 'ur', 'ur.userId = u.id AND ur.deletedAt IS NULL')
      .where('ur.roleId = :roleId', { roleId });
  }

  /** Whether any non-deleted account holds SUPER_ADMIN (active or not — a deactivated administrator is still the installation's, and is recovered with the maintenance tool). */
  private async superAdminExists(manager: EntityManager = this.dataSource.manager): Promise<boolean> {
    const role = await this.superAdminRole(manager);
    return role ? (await this.holders(manager, role.id).getCount()) > 0 : false;
  }

  private async setupCompleted(manager: EntityManager = this.dataSource.manager): Promise<boolean> {
    const row = await manager.getRepository(Attribute).findOne({ where: { key: ATTRIBUTE_KEY.INITIAL_SETUP_COMPLETED } });
    return row?.value === 'true';
  }

  /** Public: the only two facts the sign-in page needs. Asking while there is no SUPER_ADMIN also makes sure the one-time token exists and is in the log. */
  async publicStatus(): Promise<{ requiresInitialSuperAdmin: boolean; setupCompleted: boolean }> {
    const exists = await this.superAdminExists();
    if (!exists) this.tokens.announce();
    return { requiresInitialSuperAdmin: !exists, setupCompleted: await this.setupCompleted() };
  }

  private async administratorsHolding(manager: EntityManager, roleId: number): Promise<AdministratorSummary[]> {
    const rows = await this.holders(manager, roleId).orderBy('u.id', 'ASC').getMany();
    return rows.map((user) => ({ id: user.id, firstName: user.firstName, lastName: user.lastName, email: user.email, active: user.active }));
  }

  private async businessAdministrators(manager: EntityManager = this.dataSource.manager): Promise<BusinessAdministratorSummary[]> {
    const status = await this.provisioning.status(manager);
    if (!status.exists || status.roleId === null) return [];
    return this.administratorsHolding(manager, status.roleId);
  }

  /** The accounts that hold the predefined SYSTEM_ADMIN role — the platform's own administrators. Matched on the role's EXACT name (SystemAdminProvisioningService), never on a look-alike. */
  private async systemAdministrators(manager: EntityManager = this.dataSource.manager): Promise<SystemAdministratorSummary[]> {
    const status = await this.systemProvisioning.status(manager);
    if (!status.exists || status.roleId === null) return [];
    return this.administratorsHolding(manager, status.roleId);
  }

  // ── The first SUPER_ADMIN (public, token-gated) ───────────────────────────────────────────

  async createInitialSuperAdmin(dto: InitialSuperAdminDto): Promise<{ id: number; email: string }> {
    // The same answer for a wrong token and for "no setup is open" (the installation already has its SUPER_ADMIN) — nothing here says which. Nothing is recorded: an unauthenticated caller must
    // not be able to fill the audit log. The database, not any process's memory, says whether setup is open, so every API process of the installation answers alike.
    if (!this.tokens.verify(dto.setupToken) || (await this.superAdminExists())) {
      throw new ForbiddenException('The setup token is not valid.');
    }

    const weaknesses = passwordPolicyViolations(dto.password);
    if (weaknesses.length > 0) throw new ConflictException(`The password does not meet the password policy (${weaknesses.join(', ')}).`);
    const passwordHash = await bcrypt.hash(dto.password, PASSWORD_HASH_ROUNDS);

    const created = await this.dataSource.transaction(async (manager) => {
      // The lock serialises two simultaneous requests: the second one waits, then finds the first one's SUPER_ADMIN and is refused.
      // EXACT name (administrator-roles.ts, layer 2): the lock and the holder count are on the protected role, never on a look-alike the database also matches (which would wrongly close the first launch).
      const role = await manager.getRepository(Role).findOne({ where: { roleName: exactRoleName(ROLES.SUPER_ADMIN) }, lock: { mode: 'pessimistic_write' } });
      if (!role || !isAdministratorRoleName(role.roleName)) {
        throw new ConflictException('The SUPER_ADMIN role does not exist yet: start the API once on an empty database so that it is created, then try again.');
      }
      if ((await this.holders(manager, role.id).getCount()) > 0) {
        throw new ConflictException('This installation already has a SUPER_ADMIN: the first-launch setup is closed.');
      }
      if (await manager.getRepository(User).findOne({ where: { email: dto.email }, withDeleted: true })) {
        throw new ConflictException('An account with this e-mail address already exists.');
      }

      const user = await manager.getRepository(User).save(
        manager.getRepository(User).create({
          firstName: dto.firstName,
          middleName: dto.middleName,
          lastName: dto.lastName,
          designation: dto.designation,
          email: dto.email,
          mobile: dto.mobile,
          employeeCode: dto.employeeCode,
          active: true,
          passwordHash,
          passwordUpdatedAt: new Date(),
          // The person just chose this password themselves, so there is nothing to force a change of.
          mustChangePassword: false,
        }),
      );
      await this.userRoles.addRolesToUser(user.id, [role.id], manager, SYSTEM_ACTOR);
      await this.audit.record(
        { moduleName: AUDIT_MODULE.SETUP, entityId: user.id, action: SETUP_AUDIT_ACTION.INITIAL_SUPER_ADMIN_CREATED, newValue: { email: user.email, roleName: role.roleName } },
        manager,
      );
      return { id: user.id, email: user.email };
    });

    this.tokens.consume();
    this.logger.log(`The first SUPER_ADMIN of this installation was created (${created.email}); the first-launch setup is now closed.`);
    return created;
  }

  // ── Platform setup (SUPER_ADMIN) ──────────────────────────────────────────────────────────

  async overview(): Promise<SetupOverview> {
    const [markedComplete, health, securityRows, timeout, adminStatus, admins, systemStatus, systemAdmins] = await Promise.all([
      this.setupCompleted(),
      this.health.check().catch(() => null),
      this.dataSource.getRepository(SecurityPolicySettings).count().catch(() => 0),
      this.dataSource.getRepository(Attribute).findOne({ where: { key: ATTRIBUTE_KEY.SESSION_TIMEOUT_MINUTES, scope: AttributeScope.SYSTEM } }),
      this.provisioning.status(),
      this.businessAdministrators(),
      this.systemProvisioning.status(),
      this.systemAdministrators(),
    ]);
    // Each administrator's invitation (status and dates), so the page can say "invited, waiting" / "expired" / "cancelled" / "active" without a second request. One read for both kinds.
    const invitationByUser = await this.invitations.viewsForStaff([...admins, ...systemAdmins].map((admin) => admin.id));
    const withInvitation = (list: AdministratorSummary[]): AdministratorOverview[] => list.map((admin) => ({ ...admin, invitation: toSetupInvitation(invitationByUser.get(admin.id)) }));
    const administrators = withInvitation(admins);
    const systemAdministrators = withInvitation(systemAdmins);

    // The setup asks for administrators who can SIGN IN, not merely for ones to be invited: an account that is still waiting to accept its invitation (or whose
    // invitation expired or was cancelled) cannot run the business (or the platform), so it does not satisfy the setup. This is judged on the account itself — it turns active the moment
    // the invitation is accepted (or at once, for an account created with a temporary password).
    const hasActiveAdministrator = admins.some((admin) => admin.active);
    const hasActiveSystemAdministrator = systemAdmins.some((admin) => admin.active);
    // The marker is written once, by "Complete setup". The setup only READS as complete while an active system administrator AND an active business administrator exist, so a marker
    // written while an administrator was still pending (or one set before a cancellation — or before the system administrator step existed) never shows a finished setup the
    // installation cannot use — and it reads complete again, with no second click, as soon as the administrator accepts.
    const completed = markedComplete && hasActiveAdministrator && hasActiveSystemAdministrator;
    // The predefined SYSTEM_ADMIN role, as the setup must find it before it hands it to anyone: it exists, carries its protected system-managed policy, and that policy really grants permissions.
    const systemRoleReady = systemStatus.exists && systemStatus.systemManaged && systemStatus.permissionCount > 0;

    const dbUp = health?.database.status === 'up';
    const redisUp = health?.redis.status === 'up';
    const smtp = this.mail.isConfigured();

    const steps: SetupStep[] = [
      this.step(SETUP_STEP.APPLICATION, [
        { key: 'database', status: dbUp ? SETUP_CHECK_STATUS.OK : SETUP_CHECK_STATUS.ACTION_REQUIRED, required: true, detail: health?.database.serverVersion ?? null },
        { key: 'api', status: SETUP_CHECK_STATUS.OK, required: true, detail: health?.api.environment ?? null },
      ]),
      this.step(SETUP_STEP.SECURITY, [
        { key: 'sessionTimeout', status: SETUP_CHECK_STATUS.OK, required: true, detail: timeout?.value ?? null },
        // Defaults are safe: a policy nobody has customised is the built-in one, so this is a nudge, never a blocker.
        { key: 'securityPolicy', status: securityRows > 0 ? SETUP_CHECK_STATUS.OK : SETUP_CHECK_STATUS.WARNING, required: false, detail: securityRows > 0 ? 'customised' : 'defaults' },
      ]),
      this.step(SETUP_STEP.INFRASTRUCTURE, [
        { key: 'smtp', status: smtp ? SETUP_CHECK_STATUS.OK : SETUP_CHECK_STATUS.WARNING, required: false },
        { key: 'redis', status: redisUp ? SETUP_CHECK_STATUS.OK : SETUP_CHECK_STATUS.WARNING, required: false },
      ]),
      this.step(SETUP_STEP.GLOBAL_SETTINGS, [{ key: 'globalDefaults', status: SETUP_CHECK_STATUS.OK, required: false }]),
      this.step(SETUP_STEP.SYSTEM_ADMIN, [
        {
          key: 'systemAdminRole',
          status: systemRoleReady ? SETUP_CHECK_STATUS.OK : SETUP_CHECK_STATUS.ACTION_REQUIRED,
          required: true,
          // why it is not ready, when it exists: another role holds the name (it must be renamed — never adopted), or its policy grants nothing yet (the catalogue has not been synchronised into it)
          detail: systemStatus.exists && !systemStatus.systemManaged ? 'unmanaged-role' : systemStatus.exists && systemStatus.permissionCount === 0 ? 'no-permissions' : null,
        },
        {
          key: 'systemAdminAccount',
          status: hasActiveSystemAdministrator ? SETUP_CHECK_STATUS.OK : SETUP_CHECK_STATUS.ACTION_REQUIRED,
          required: true,
          // how many system administrators can sign in; `awaiting-acceptance` when there is one but none has accepted yet
          detail: systemAdmins.length > 0 && !hasActiveSystemAdministrator ? 'awaiting-acceptance' : String(systemAdmins.filter((admin) => admin.active).length),
        },
      ]),
      this.step(SETUP_STEP.BUSINESS_ADMIN, [
        {
          key: 'businessAdminRole',
          status: adminStatus.exists && adminStatus.systemManaged ? SETUP_CHECK_STATUS.OK : SETUP_CHECK_STATUS.ACTION_REQUIRED,
          required: true,
          detail: adminStatus.exists && !adminStatus.systemManaged ? 'needs-adoption' : null,
        },
        {
          key: 'businessAdminAccount',
          status: hasActiveAdministrator ? SETUP_CHECK_STATUS.OK : SETUP_CHECK_STATUS.ACTION_REQUIRED,
          required: true,
          // how many business administrators can sign in; `awaiting-acceptance` when there is one but none has accepted yet
          detail: admins.length > 0 && !hasActiveAdministrator ? 'awaiting-acceptance' : String(admins.filter((admin) => admin.active).length),
        },
      ]),
    ];
    const required = steps.flatMap((step) => step.checks).filter((check) => check.required);
    const canComplete = required.every((check) => check.status === SETUP_CHECK_STATUS.OK);
    const review = this.step(SETUP_STEP.REVIEW, [{ key: 'readyToComplete', status: completed || canComplete ? SETUP_CHECK_STATUS.OK : SETUP_CHECK_STATUS.ACTION_REQUIRED, required: true }]);

    return {
      completed,
      canComplete,
      steps: [...steps, review],
      systemAdministrators,
      systemAdminRoleBlocked: systemStatus.exists && !systemStatus.systemManaged ? { holderCount: systemStatus.holderCount } : null,
      businessAdministrators: administrators,
      businessAdminRoleNeedsAdoption: adminStatus.exists && !adminStatus.systemManaged ? { holderCount: adminStatus.holderCount } : null,
    };
  }

  private step(key: SetupStepKey, checks: SetupCheck[]): SetupStep {
    return { key, status: worst(checks), checks };
  }

  // ── The first SYSTEM_ADMIN (SUPER_ADMIN) ──────────────────────────────────────────────────

  /**
   * The INITIAL system administrator — the platform's own administrator. The route is `@Roles(SUPER_ADMIN)`: a business administrator can neither reach it nor use it, and the account is created
   * by the SYSTEM on the super administrator's behalf (the role is the API's choice, never the administrator's — the super administrator is still named on the setup audit row).
   *
   *  1. VERIFY before anything is written for the person: the predefined SYSTEM_ADMIN role is found or created together with its ONE system-managed policy (idempotent — a role, a policy,
   *     a statement or an attachment that is there is reused, never duplicated), and the result must say the policy really grants permissions. A role that already carries the exact name
   *     without being system-managed is refused (its holders would gain the platform permissions) — there is no adoption for this role.
   *  2. The same address again is a retry (nothing is created twice). Another address is refused: the INITIAL administrator is one account; further ones are the super administrator's work under
   *     System Administration → System users.
   *  3. The account holds that ONE role: invited by e-mail, or created active with a temporary password that must be replaced at the first sign-in. Email uniqueness (and mobile / employee code)
   *     is UserService.create's own check, so a second account with a taken address is a 409.
   */
  async createSystemAdmin(dto: CreateSystemAdminDto, principal: AuthenticatedUser) {
    const actor = SYSTEM_ACTOR;

    // 1. The predefined role, its system policy and the permissions behind it — verified, or provisioned, before an account exists.
    const provisioned = await this.systemProvisioning.ensureSystemAdminRole({ actorId: principal.sub });
    if (provisioned.state === 'needs-adoption') {
      throw new ConflictException({ code: 'SYSTEM_ADMIN_ROLE_UNAVAILABLE', message: INVITATION_MESSAGE.SYSTEM_ADMIN_ROLE_UNAVAILABLE, holderCount: provisioned.holderCount });
    }
    if (!provisioned.policy || provisioned.grantedCodeCount === 0) {
      throw new ConflictException({ code: 'SYSTEM_ADMIN_POLICY_INCOMPLETE', message: SETUP_MESSAGE.SYSTEM_ADMIN_POLICY_INCOMPLETE });
    }
    const role = provisioned.role;

    // 2. A retry returns the account; a different address is refused.
    const existing = await this.systemAdministrators();
    if (existing.length > 0) {
      const same = existing.find((admin) => admin.email.toLowerCase() === dto.email.toLowerCase());
      if (same) return { ...same, created: false as const, invited: false as const, role: role.roleName };
      throw new ConflictException(SETUP_MESSAGE.SYSTEM_ADMIN_EXISTS);
    }

    // 3. The account, holding the one role the API chose. `dto` has no role field, and the person's details are picked field by field (not spread from the request), so nothing else a request carries —
    //    a role, a policy, `active`, a reporting manager — can reach the account through here.
    const { password, language } = dto;
    const person = {
      firstName: dto.firstName,
      middleName: dto.middleName,
      lastName: dto.lastName,
      email: dto.email,
      mobile: dto.mobile,
      designation: dto.designation,
      employeeCode: dto.employeeCode,
    };
    let account: { id: number; firstName: string; lastName: string; email: string };
    let invited = false;
    let delivery: unknown = null;
    if (password) {
      const created = await this.users.create({ ...person, roleIds: [role.id], password, active: true, mustChangePassword: true }, actor);
      account = { id: created.id, firstName: created.firstName, lastName: created.lastName, email: created.email };
    } else {
      const result = await this.invitations.inviteStaff({ ...person, roleIds: [role.id], ...(language ? { language } : {}) }, principal, { provisioning: true });
      account = result.user;
      invited = true;
      delivery = result;
    }

    await this.audit.record({
      moduleName: AUDIT_MODULE.SETUP,
      entityId: account.id,
      action: SETUP_AUDIT_ACTION.SYSTEM_ADMIN_CREATED,
      newValue: { email: account.email, roleName: role.roleName, invited, roleState: provisioned.state, permissions: provisioned.grantedCodeCount },
      performedBy: principal.sub,
    });
    return { id: account.id, firstName: account.firstName, lastName: account.lastName, email: account.email, active: !invited, created: true as const, invited, role: role.roleName, delivery };
  }

  // ── The first BUSINESS_ADMIN (SUPER_ADMIN) ────────────────────────────────────────────────

  /** The INITIAL business administrator — the first one. A second call with another address is refused (another business administrator is added with createAdditionalBusinessAdmin). */
  async createBusinessAdmin(dto: CreateBusinessAdminDto, principal: AuthenticatedUser) {
    return this.provisionBusinessAdministrator(dto, principal, false);
  }

  /**
   * ANOTHER business administrator, added by the super administrator — the same flow as the initial one (the API chooses the role, provisions its system policy, invites by e-mail or sets a temporary
   * password), without the "one only" limit. The account is the business's own once its owner accepts the invitation: the super administrator keeps the invitation (resend, cancel, reissue —
   * a handover invitation, AccountInvitationService) and nothing else of the account (UserRoleService.assertActorMayModifyUser).
   */
  async createAdditionalBusinessAdmin(dto: CreateBusinessAdminDto, principal: AuthenticatedUser) {
    return this.provisionBusinessAdministrator(dto, principal, true);
  }

  private async provisionBusinessAdministrator(dto: CreateBusinessAdminDto, principal: AuthenticatedUser, additional: boolean) {
    // The ONE place the super administrator brings a business account into being: a business administrator, with the role the API chose below. The account is created by the SYSTEM on its behalf
    // (the role is the API's choice, never the administrator's) — the administrator is still named on the setup audit row below, and the route is @Roles(SUPER_ADMIN).
    const actor = SYSTEM_ACTOR;

    // 1. The predefined role: found or created, with its system policy — never a manual permission choice. Idempotent, so a retry reuses it.
    const provisioned = await this.provisioning.ensureBusinessAdminRole({ adoptExisting: dto.adoptExistingRole === true, actorId: principal.sub });
    if (provisioned.state === 'needs-adoption') {
      throw new ConflictException({
        code: 'BUSINESS_ADMIN_ROLE_NEEDS_ADOPTION',
        message:
          `A role named ${ROLES.BUSINESS_ADMIN} already exists and is not system-managed (${provisioned.holderCount} account(s) hold it). ` +
          'Confirm that it becomes the predefined business administrator role — every holder then gains the full business permissions — and try again.',
        holderCount: provisioned.holderCount,
      });
    }
    const role = provisioned.role;

    // 2. The same address again is a retry (nothing is created twice). For the INITIAL administrator another address is refused; an ADDITIONAL one is created.
    const existing = await this.businessAdministrators();
    if (existing.length > 0) {
      const same = existing.find((admin) => admin.email.toLowerCase() === dto.email.toLowerCase());
      if (same) return { ...same, created: false as const, invited: false as const, role: role.roleName };
      if (!additional) {
        throw new ConflictException('This installation already has a business administrator. Add another one with "Add business administrator"; further business users are created by the business administrator, under Business users.');
      }
    }

    // 3. The account, holding the role the API chose: invited by e-mail, or created active with a temporary password that must be replaced.
    const { password, language, adoptExistingRole: _adopt, ...person } = dto;
    void _adopt;
    let account: { id: number; firstName: string; lastName: string; email: string };
    let invited = false;
    let delivery: unknown = null;
    if (password) {
      const created = await this.users.create({ ...person, roleIds: [role.id], password, active: true, mustChangePassword: true }, actor);
      account = { id: created.id, firstName: created.firstName, lastName: created.lastName, email: created.email };
    } else {
      const result = await this.invitations.inviteStaff({ ...person, roleIds: [role.id], ...(language ? { language } : {}) }, principal, { provisioning: true });
      account = result.user;
      invited = true;
      delivery = result;
    }

    await this.audit.record({
      moduleName: AUDIT_MODULE.SETUP,
      entityId: account.id,
      action: SETUP_AUDIT_ACTION.BUSINESS_ADMIN_CREATED,
      newValue: { email: account.email, roleName: role.roleName, invited, adoptedExistingRole: provisioned.state === 'adopted', additional },
      performedBy: principal.sub,
    });
    return { id: account.id, firstName: account.firstName, lastName: account.lastName, email: account.email, active: !invited, created: true as const, invited, role: role.roleName, delivery };
  }

  // ── The initial administrators' invitations (SUPER_ADMIN) ────────────────────────────────

  /**
   * Resending, cancelling and re-issuing the invitation of an initial administrator — the business administrator's or the system administrator's — that is still waiting to accept. The
   * invitation itself — its token, its status rules, its e-mail and its audit — is the one AccountInvitationService owns; this only makes sure the account holds the predefined role of the
   * kind the route names (these routes reach no other account — a business administrator's id on a system route is a 404, and the other way round) and lets the service apply its own,
   * stricter rule: the caller must be a super administrator. The route says so too (`@Roles(SUPER_ADMIN)`), so a business administrator can reach none of it.
   */
  private async assertBusinessAdministrator(userId: number): Promise<void> {
    if (!(await this.businessAdministrators()).some((admin) => admin.id === userId)) {
      throw new NotFoundException(SETUP_MESSAGE.NOT_A_BUSINESS_ADMIN);
    }
  }

  private async assertSystemAdministrator(userId: number): Promise<void> {
    if (!(await this.systemAdministrators()).some((admin) => admin.id === userId)) {
      throw new NotFoundException(SETUP_MESSAGE.NOT_A_SYSTEM_ADMIN);
    }
  }

  async resendBusinessAdminInvitation(userId: number, principal: AuthenticatedUser) {
    await this.assertBusinessAdministrator(userId);
    return this.invitations.resendForInitialAdministrator(userId, principal);
  }

  async cancelBusinessAdminInvitation(userId: number, principal: AuthenticatedUser) {
    await this.assertBusinessAdministrator(userId);
    return this.invitations.cancelForInitialAdministrator(userId, principal);
  }

  async reissueBusinessAdminInvitation(userId: number, principal: AuthenticatedUser) {
    await this.assertBusinessAdministrator(userId);
    return this.invitations.reissueForInitialAdministrator(userId, principal);
  }

  async resendSystemAdminInvitation(userId: number, principal: AuthenticatedUser) {
    await this.assertSystemAdministrator(userId);
    return this.invitations.resendForInitialAdministrator(userId, principal);
  }

  async cancelSystemAdminInvitation(userId: number, principal: AuthenticatedUser) {
    await this.assertSystemAdministrator(userId);
    return this.invitations.cancelForInitialAdministrator(userId, principal);
  }

  async reissueSystemAdminInvitation(userId: number, principal: AuthenticatedUser) {
    await this.assertSystemAdministrator(userId);
    return this.invitations.reissueForInitialAdministrator(userId, principal);
  }

  async changeBusinessAdminEmail(userId: number, dto: ChangeAdministratorEmailDto, principal: AuthenticatedUser): Promise<{ id: number; email: string; changed: boolean }> {
    return this.changeAdministratorEmail('business', userId, dto, principal);
  }

  async changeSystemAdminEmail(userId: number, dto: ChangeAdministratorEmailDto, principal: AuthenticatedUser): Promise<{ id: number; email: string; changed: boolean }> {
    return this.changeAdministratorEmail('system', userId, dto, principal);
  }

  /**
   * Corrects the e-mail address of an initial administrator (business or system) whose invitation was CANCELLED — a mistyped address is the usual reason it was cancelled. Nothing else of the account
   * can be changed here, and only while the invitation is cancelled and the account is still waiting to be set up:
   *  - a pending invitation was sent to the old address — cancel it first (the new link then goes to the new address);
   *  - an account that was set up is the person's own, whose address only the administrator themselves (or, for a business account, the business administrator) changes (the e-mail is where a
   *    password recovery goes).
   * The account row is locked first — the same lock an invitation being sent or accepted takes — so a new invitation or an acceptance cannot slip in between the checks and the
   * change. The address follows the rules of every account's: it must be free (a soft-deleted holder's is released). The invitation row keeps the old address until a new
   * invitation is sent: that one is written from the account, so the link goes to the corrected address and to no other.
   */
  private async changeAdministratorEmail(
    kind: AdministratorKind,
    userId: number,
    dto: ChangeAdministratorEmailDto,
    principal: AuthenticatedUser,
  ): Promise<{ id: number; email: string; changed: boolean }> {
    if (!isSuperAdminActor(actorFrom(principal))) {
      throw new ForbiddenException(`Only the platform administrator changes the initial ${kind} administrator's e-mail address.`);
    }
    await (kind === 'system' ? this.assertSystemAdministrator(userId) : this.assertBusinessAdministrator(userId));
    const email = dto.email.trim();

    const outcome = await this.dataSource.transaction(async (manager) => {
      const user = await manager.getRepository(User).createQueryBuilder('user').addSelect('user.passwordHash').where('user.id = :id', { id: userId }).setLock('pessimistic_write').getOne();
      if (!user) throw new NotFoundException(kind === 'system' ? SETUP_MESSAGE.NOT_A_SYSTEM_ADMIN : SETUP_MESSAGE.NOT_A_BUSINESS_ADMIN);
      // Waiting for setup, by the same test the invitation uses: inactive and no password yet.
      if (user.active || user.passwordHash) {
        throw new ConflictException('This account has already been set up, so its e-mail address can no longer be changed here.');
      }
      const invitation = await manager.getRepository(AccountInvitation).findOne({ where: { principalType: INVITATION_PRINCIPAL.STAFF, principalId: userId } });
      if (invitation?.status !== INVITATION_STATUS.CANCELLED) {
        throw new ConflictException('The e-mail address can be changed only after the invitation has been cancelled. Cancel it first.');
      }
      if (user.email.trim().toLowerCase() === email.toLowerCase()) return { changed: false as const, email: user.email };

      const taken = await manager.getRepository(User).findOne({ where: { email } });
      if (taken && taken.id !== userId) throw new ConflictException('Email already exists');
      // a deleted account must not keep this address reserved (same rule as Create / Edit User)
      await releaseSoftDeletedUnique(manager, User, 'email', email, { email: true, exceptId: userId });
      await manager.getRepository(User).update(userId, { email });

      // the user's own history, and the setup's — who changed it, from what to what; no credential or token is involved
      const change = { oldValue: { email: user.email }, newValue: { email }, performedBy: principal.sub };
      await this.audit.record({ moduleName: AUDIT_MODULE.USERS, entityId: userId, action: AUDIT_ACTION.UPDATE, ...change }, manager);
      const setupAction = kind === 'system' ? SETUP_AUDIT_ACTION.SYSTEM_ADMIN_EMAIL_CHANGED : SETUP_AUDIT_ACTION.BUSINESS_ADMIN_EMAIL_CHANGED;
      await this.audit.record({ moduleName: AUDIT_MODULE.SETUP, entityId: userId, action: setupAction, ...change }, manager);
      return { changed: true as const, email };
    });
    return { id: userId, ...outcome };
  }

  // ── Completion (SUPER_ADMIN) ──────────────────────────────────────────────────────────────

  async complete(principal: AuthenticatedUser): Promise<SetupOverview> {
    const overview = await this.overview();
    if (overview.completed) return overview;
    if (!overview.canComplete) {
      throw new ConflictException('The setup cannot be completed yet: a required step is still open.');
    }
    await this.dataSource.transaction(async (manager) => {
      const marked = await manager.getRepository(Attribute).update({ key: ATTRIBUTE_KEY.INITIAL_SETUP_COMPLETED }, { value: 'true' });
      // The marker is seeded at start-up (AttributeService.ensureCriticalDefaults); a missing row means that has not run yet.
      if (!marked.affected) throw new ConflictException('The setup marker does not exist yet: restart the API once so that it is created, then try again.');
      await this.audit.record(
        {
          moduleName: AUDIT_MODULE.SETUP,
          entityId: principal.sub,
          action: SETUP_AUDIT_ACTION.SETUP_COMPLETED,
          newValue: { systemAdministrators: overview.systemAdministrators.length, businessAdministrators: overview.businessAdministrators.length },
          performedBy: principal.sub,
        },
        manager,
      );
    });
    return this.overview();
  }
}
