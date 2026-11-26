import { BadRequestException, ForbiddenException, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as bcrypt from 'bcryptjs';
import { AuthService } from './auth.service';
import { MfaService } from './mfa.service';
import { LoginAttemptsService } from './login-attempts.service';
import { PasswordHistoryService } from './password-history.service';
import { PasswordRecoveryToken } from './entities/password-recovery-token.entity';
import { UserService } from '../modules/user/user.service';
import { CustomerService } from '../modules/customer/customer.service';
import { CustomerAccountStatus } from '../modules/customer/entities/customer.entity';
import { EmailDispatchService } from '../modules/email-template/email-dispatch.service';
import { AuditService } from '../audit/audit.service';
import { SecurityEventService } from '../audit/security-event.service';
import { AUDIT_MODULE, SECURITY_EVENT } from '../audit/audit.constants';
import { ERROR_MESSAGES } from '../common/constants/error-messages.constants';
import { PASSWORD_HASH_ROUNDS, PRINCIPAL_TYPE, PrincipalType } from '../common/constants/auth.constants';
import { generateSecureToken, hashSecureToken } from '../common/utils/secure-token.util';
import { resolvePortalBase } from '../common/utils/portal-base.util';
import { verifyTotp } from '../common/utils/totp.util';
import { decryptSecret } from '../common/utils/encryption.util';
import { normalizeRecoveryCode } from '../common/utils/recovery-code.util';
import { emailLocaleOf, formatExpiryTime } from '../modules/email-template/mail-text.util';
import { EMAIL_EVENT } from '../modules/email-template/email-events';
import { RECOVERY_WEB_PATH } from '../modules/email-template/email-template.constants';

export const PASSWORD_RECOVERY_LIFETIME_HOURS = 1;
const MAIL_PURPOSE = 'password recovery';

interface EligibleAccount {
  principalType: PrincipalType;
  id: number;
  email: string;
  firstName: string;
  locale: 'en' | 'ar';
}

@Injectable()
export class PasswordRecoveryService {
  private readonly logger = new Logger(PasswordRecoveryService.name);

  constructor(
    private readonly users: UserService,
    private readonly customers: CustomerService,
    private readonly auth: AuthService,
    private readonly mfa: MfaService,
    private readonly dispatch: EmailDispatchService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
    private readonly security: SecurityEventService,
    @InjectRepository(PasswordRecoveryToken)
    private readonly tokens: Repository<PasswordRecoveryToken>,
    @Optional() private readonly attempts?: LoginAttemptsService,
    // Password-history / reuse-prevention (USR-1), staff accounts only. Optional only so a test can build this
    // service without it; the running app always provides it (see AuthModule).
    @Optional() private readonly passwordHistory?: PasswordHistoryService,
  ) {}

  /**
   * Starts a recovery: ALWAYS answers the same way regardless of whether the e-mail belongs to a real,
   * eligible account — the one well-established defence against enumeration (the DB-write-timing difference
   * between the two paths is small next to bcrypt's own cost on the login path, and is a documented,
   * deliberate trade-off here, not an oversight — see this method's own `eligible` branch). Rate-limited by
   * the SAME counters LoginAttemptsService already exposes for this exact purpose (scope 'recovery') — a
   * request counts against them unconditionally, whether or not the account exists, so this cannot be used to
   * either spam one inbox or probe many addresses at volume.
   */
  async requestRecovery(email: string, ip: string | undefined): Promise<void> {
    await this.attempts?.assertAllowed(email, ip, 'recovery');
    await this.attempts?.recordFailure(email, ip, 'recovery');

    const eligible = await this.resolveEligibleAccount(email);
    if (!eligible) {
      this.logger.log(`Password recovery requested for an address with no eligible account`);
      return;
    }

    await this.tokens.delete({ principalType: eligible.principalType, principalId: eligible.id }); // at most one in-flight request per account
    const rawToken = generateSecureToken();
    const expiresAt = new Date(Date.now() + PASSWORD_RECOVERY_LIFETIME_HOURS * 60 * 60 * 1000);
    await this.tokens.save(this.tokens.create({ principalType: eligible.principalType, principalId: eligible.id, tokenHash: hashSecureToken(rawToken), expiresAt }));

    await this.security.record({ action: SECURITY_EVENT.PASSWORD_RECOVERY_REQUESTED, entityId: eligible.id, actorId: eligible.principalType === PRINCIPAL_TYPE.STAFF ? eligible.id : null });

    // Best-effort, not awaited into the response: an SMTP hiccup never turns this into a 500, and its latency
    // (which can be seconds) never leaks into how long the (identical, either way) response above takes.
    void this.deliver(eligible, rawToken, expiresAt).catch((error) => {
      this.logger.error(`Password-recovery e-mail could not be sent: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /** Consumes the link: sets the new password, requires a current MFA code too when the account has one enabled
   *  (recovering a forgotten password must never be a way to also bypass a second factor), revokes every
   *  existing session, and audits the change — all re-checked fresh, never trusting anything but the token.
   *  `ip` is the requester's client IP (same DeviceContext field every other lock-out check in this codebase
   *  uses) — passed through to assertMfaCodeValid's own lock-out check below; optional only so an existing
   *  caller that cannot supply one degrades to an account-wide-only check, never no check at all. */
  async resetPassword(rawToken: string, newPassword: string, mfaCode?: string, ip?: string): Promise<void> {
    const tokenHash = hashSecureToken(rawToken);
    const record = await this.tokens.findOne({ where: { tokenHash } });
    if (!record || record.expiresAt.getTime() <= Date.now()) {
      if (record) await this.tokens.delete({ id: record.id });
      throw new BadRequestException(ERROR_MESSAGES.PASSWORD_RECOVERY_LINK_INVALID);
    }

    if (record.principalType === PRINCIPAL_TYPE.STAFF) {
      const user = await this.users.findByIdWithMfaSecret(record.principalId);
      if (!user) {
        await this.tokens.delete({ id: record.id });
        throw new BadRequestException(ERROR_MESSAGES.PASSWORD_RECOVERY_LINK_INVALID);
      }
      if (user.mfaEnabled) await this.assertMfaCodeValid(record.principalId, user, mfaCode, ip);

      // The hash this change is about to REPLACE — read before it is overwritten, purely so PasswordHistoryService
      // has something to record (USR-1); never compared against here (AuthService.assertPasswordIsNew is the
      // self-service changePassword's own check, not this forgot-password flow's).
      const current = await this.users.findByIdWithPasswordHash(record.principalId);
      const newHash = await bcrypt.hash(newPassword, PASSWORD_HASH_ROUNDS);
      await this.users.setPasswordHash(record.principalId, newHash);
      await this.passwordHistory?.record(record.principalId, current?.passwordHash);
      await this.auth.logoutAll(PRINCIPAL_TYPE.STAFF, record.principalId);
    } else {
      // No MFA check for this branch: MFA (X1) is staff-only, Customer accounts have none.
      const newHash = await bcrypt.hash(newPassword, PASSWORD_HASH_ROUNDS);
      await this.customers.setPasswordHash(record.principalId, newHash);
      await this.auth.logoutAll(PRINCIPAL_TYPE.CUSTOMER, record.principalId);
    }

    await this.tokens.delete({ id: record.id });
    await this.audit.record({
      moduleName: record.principalType === PRINCIPAL_TYPE.STAFF ? AUDIT_MODULE.USERS : AUDIT_MODULE.CUSTOMERS,
      entityId: record.principalId,
      action: SECURITY_EVENT.PASSWORD_RECOVERY_COMPLETED,
      performedBy: record.principalType === PRINCIPAL_TYPE.STAFF ? record.principalId : undefined,
    });
    await this.security.record({ action: SECURITY_EVENT.PASSWORD_RECOVERY_COMPLETED, entityId: record.principalId, actorId: record.principalType === PRINCIPAL_TYPE.STAFF ? record.principalId : null });
  }

  /** TOTP or a recovery code (consumed on match) — the same two options MfaService.completeLoginChallenge
   *  accepts for a login, reused here rather than re-implemented.
   *
   *  Guarded by the SAME 'recovery' scope LoginAttemptsService already exposes for requestRecovery above —
   *  its own counter bucket, keyed by a `mfa-reauth:` subject rather than the e-mail requestRecovery uses, so
   *  the two never interfere — checked BEFORE the code is verified (refused with 429 before a guess is even
   *  confirmed, same ordering as every other lock-out check in this codebase) and every wrong/missing code
   *  counts against it. Before this, a stolen or guessed recovery link paired with repeated wrong MFA guesses
   *  had no cap at all beyond the link's own 1-hour expiry. */
  private async assertMfaCodeValid(
    userId: number,
    user: { mfaSecretEncrypted?: string | null; mfaRecoveryCodes?: Array<{ hash: string; usedAt: string | null }> | null },
    code?: string,
    ip?: string,
  ): Promise<void> {
    const subject = `mfa-reauth:${userId}`;
    await this.attempts?.assertAllowed(subject, ip, 'recovery');

    if (!code) {
      await this.attempts?.recordFailure(subject, ip, 'recovery');
      await this.security.record({ action: SECURITY_EVENT.PASSWORD_RECOVERY_FAILED, entityId: userId, details: { reason: 'mfa_code_required' } });
      throw new ForbiddenException(ERROR_MESSAGES.MFA_REAUTH_REQUIRED);
    }
    const totpValid = !!user.mfaSecretEncrypted && verifyTotp(decryptSecret(user.mfaSecretEncrypted), code);
    const recoveryCodes = user.mfaRecoveryCodes ?? [];
    const matchedRecovery = recoveryCodes.find((entry) => !entry.usedAt && entry.hash === hashSecureToken(normalizeRecoveryCode(code)));
    if (!totpValid && !matchedRecovery) {
      await this.attempts?.recordFailure(subject, ip, 'recovery');
      await this.security.record({ action: SECURITY_EVENT.PASSWORD_RECOVERY_FAILED, entityId: userId, details: { reason: 'invalid_mfa_code' } });
      throw new ForbiddenException(ERROR_MESSAGES.MFA_REAUTH_REQUIRED);
    }
    await this.attempts?.recordSuccess(subject, ip, 'recovery');
    if (matchedRecovery) {
      await this.users.markRecoveryCodeUsed(userId, recoveryCodes, matchedRecovery.hash);
      await this.security.record({ action: SECURITY_EVENT.MFA_RECOVERY_CODE_USED, entityId: userId, actorId: userId });
    }
  }

  /** The account to recover, and whether it is eligible at all — a staff account with sign-in disabled
   *  (`passwordHash: null`) or deactivated, or a customer account with no password set or overdue, has
   *  nothing to "recover": sending a link would either do nothing useful or, worse, let a recovery flow
   *  undo an administrator's deliberate disablement. */
  private async resolveEligibleAccount(email: string): Promise<EligibleAccount | null> {
    const user = await this.users.findByEmailWithPasswordHash(email);
    if (user) {
      if (!user.active || !user.passwordHash) return null;
      return { principalType: PRINCIPAL_TYPE.STAFF, id: user.id, email: user.email, firstName: user.firstName, locale: emailLocaleOf(user.preferredLanguageCode) };
    }
    const customer = await this.customers.findByEmailForLogin(email);
    if (customer && customer.passwordHash && customer.accountStatus !== CustomerAccountStatus.OVERDUE) {
      return {
        principalType: PRINCIPAL_TYPE.CUSTOMER,
        id: customer.id,
        email: customer.email ?? email,
        firstName: customer.firstName ?? customer.fullName,
        locale: emailLocaleOf(customer.preferredLanguage),
      };
    }
    return null;
  }

  /** Sends the message. Failures are caught by the caller (requestRecovery) — a delivery problem must never
   *  surface to the requester (it would reveal the account exists) and must never block the response. */
  private async deliver(account: EligibleAccount, rawToken: string, expiresAt: Date): Promise<void> {
    const base = resolvePortalBase(this.config, account.principalType, MAIL_PURPOSE);
    if ('error' in base) {
      this.logger.warn(`Password-recovery e-mail not sent: ${base.error}`);
      return;
    }
    const link = `${base.url}${RECOVERY_WEB_PATH}?token=${rawToken}`;
    // The event, not a template, is named here: which template it sends (and in which language) is the event's assignment, see EmailDispatchService.
    const result = await this.dispatch.sendForEvent(
      EMAIL_EVENT.PASSWORD_RECOVERY_REQUESTED,
      { to: account.email, locale: account.locale },
      {
        firstName: account.firstName,
        email: account.email,
        recoveryLink: link,
        expiryTime: formatExpiryTime(expiresAt, PASSWORD_RECOVERY_LIFETIME_HOURS, account.locale),
      },
    );
    // Only the outcome is logged — never the reason text (a mail gateway may quote the rejected message, link included).
    if (!result.sent) this.logger.warn(`Password-recovery e-mail not sent (${result.skipped ?? 'delivery failed'})`);
  }
}
