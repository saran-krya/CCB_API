import { BadRequestException, ForbiddenException, Injectable, Logger, Optional, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, Repository } from 'typeorm';
import { UserService } from '../modules/user/user.service';
import { UserRoleService } from '../modules/user-role/user-role.service';
import { Actor, actorUserId } from '../common/security/actor';
import { AuditService } from '../audit/audit.service';
import { SecurityEventService } from '../audit/security-event.service';
import { AUDIT_MODULE, SECURITY_EVENT } from '../audit/audit.constants';
import { LoginAttemptsService } from './login-attempts.service';
import { ERROR_MESSAGES } from '../common/constants/error-messages.constants';
import { decryptSecret, encryptSecret, isEncryptionKeyConfigured } from '../common/utils/encryption.util';
import { buildOtpauthUrl, generateTotpSecret, verifyTotp } from '../common/utils/totp.util';
import { generateRecoveryCode, normalizeRecoveryCode } from '../common/utils/recovery-code.util';
import { generateSecureToken, hashSecureToken } from '../common/utils/secure-token.util';
import { MfaChallenge } from './entities/mfa-challenge.entity';
import { MFA_CHALLENGE_MAX_ATTEMPTS, MFA_CHALLENGE_TTL_MS, MFA_ISSUER, MFA_RECOVERY_CODE_COUNT } from './mfa.constants';

type RecoveryCodeEntry = { hash: string; usedAt: string | null };

export interface BeginEnrollmentResult {
  secret: string;
  otpauthUrl: string;
  recoveryCodes: string[];
}

export interface MfaStatus {
  enabled: boolean;
  enrolledAt: Date | null;
  recoveryCodesRemaining: number;
}

/**
 * MFA/2FA for staff accounts (X1) — TOTP (RFC 6238) plus single-use recovery codes. The math and the at-rest
 * encryption live in common/utils/{totp,encryption,recovery-code}.util.ts; this service is the enrollment,
 * self-service management and login-challenge FLOW around them, plus every audit event and rate shape.
 *
 * Deliberately no "re-enroll while already enabled" path: beginEnrollment refuses outright if MFA is already
 * on. A lost device is either `disable` (self-service, proves control with a current code) followed by a fresh
 * `beginEnrollment`, or `adminReset` (an administrator clears it, same initial-administrator protection as a
 * password reset — M10). This keeps there from ever being a window where mfaEnabled is true but the stored
 * secret is one the user has not yet proven they can produce a code for.
 */
@Injectable()
export class MfaService {
  private readonly logger = new Logger(MfaService.name);

  constructor(
    private readonly users: UserService,
    private readonly userRoles: UserRoleService,
    private readonly audit: AuditService,
    private readonly security: SecurityEventService,
    @InjectRepository(MfaChallenge)
    private readonly challenges: Repository<MfaChallenge>,
    // Brute-force protection for the login-challenge step itself (scope 'mfa') — same account+IP counters as
    // AuthService.login's own 'login' scope, just a separate bucket, so a password lock-out and an MFA lock-out
    // never interfere with each other. Optional only so a test can build this service without it, same
    // convention as AuthService/PasswordRecoveryService's own optional LoginAttemptsService dependency; the
    // running app always provides it (see AuthModule).
    @Optional()
    private readonly attempts?: LoginAttemptsService,
  ) {}

  // ── Enrollment ────────────────────────────────────────────────────────────────────────────────

  async beginEnrollment(userId: number, email: string): Promise<BeginEnrollmentResult> {
    if (!isEncryptionKeyConfigured()) throw new BadRequestException(ERROR_MESSAGES.MFA_NOT_CONFIGURED);
    if (await this.users.isMfaEnabled(userId)) throw new BadRequestException(ERROR_MESSAGES.MFA_ALREADY_ENABLED);

    const secret = generateTotpSecret();
    const recoveryCodes = Array.from({ length: MFA_RECOVERY_CODE_COUNT }, generateRecoveryCode);
    const recoveryCodeHashes = recoveryCodes.map((code) => hashSecureToken(normalizeRecoveryCode(code)));

    await this.users.setMfaPending(userId, encryptSecret(secret), recoveryCodeHashes);

    return { secret, otpauthUrl: buildOtpauthUrl(secret, email, MFA_ISSUER), recoveryCodes };
  }

  /** Proves the user captured the secret above — the ONE place mfaEnabled flips true. */
  async confirmEnrollment(userId: number, code: string): Promise<void> {
    const user = await this.users.findByIdWithMfaSecret(userId);
    if (!user?.mfaSecretEncrypted) throw new BadRequestException('No MFA enrollment is in progress — start one first.');

    if (!verifyTotp(decryptSecret(user.mfaSecretEncrypted), code)) {
      await this.security.record({ action: SECURITY_EVENT.MFA_VERIFY_FAILED, entityId: userId, actorId: userId, details: { stage: 'enrollment' } });
      throw new BadRequestException(ERROR_MESSAGES.MFA_INVALID_CODE);
    }

    await this.users.confirmMfaEnrollment(userId);
    await this.audit.record({ moduleName: AUDIT_MODULE.USERS, entityId: userId, action: SECURITY_EVENT.MFA_ENROLLED, performedBy: userId });
    await this.security.record({ action: SECURITY_EVENT.MFA_ENROLLED, entityId: userId, actorId: userId });
  }

  // ── Self-service management (always requires proving a CURRENT code first) ──────────────────────

  async disable(userId: number, code: string): Promise<void> {
    await this.assertCurrentCodeValid(userId, code, 'disable');
    await this.users.clearMfa(userId);
    await this.audit.record({ moduleName: AUDIT_MODULE.USERS, entityId: userId, action: SECURITY_EVENT.MFA_DISABLED, performedBy: userId });
    await this.security.record({ action: SECURITY_EVENT.MFA_DISABLED, entityId: userId, actorId: userId });
  }

  async regenerateRecoveryCodes(userId: number, code: string): Promise<string[]> {
    await this.assertCurrentCodeValid(userId, code, 'regenerate recovery codes for');
    const recoveryCodes = Array.from({ length: MFA_RECOVERY_CODE_COUNT }, generateRecoveryCode);
    await this.users.replaceMfaRecoveryCodes(userId, recoveryCodes.map((c) => hashSecureToken(normalizeRecoveryCode(c))));
    await this.audit.record({ moduleName: AUDIT_MODULE.USERS, entityId: userId, action: SECURITY_EVENT.MFA_RECOVERY_CODES_REGENERATED, performedBy: userId });
    await this.security.record({ action: SECURITY_EVENT.MFA_RECOVERY_CODES_REGENERATED, entityId: userId, actorId: userId });
    return recoveryCodes;
  }

  /** TOTP only (never a recovery code) — spending a single-use recovery code just to re-authenticate for a
   *  management action, rather than to recover a lost device, would burn it for nothing. A user who only has
   *  recovery codes left (device lost) cannot self-service `disable`/regenerate — that is `adminReset`'s job. */
  private async assertCurrentCodeValid(userId: number, code: string, action: string): Promise<void> {
    const user = await this.users.findByIdWithMfaSecret(userId);
    if (!user?.mfaEnabled || !user.mfaSecretEncrypted) throw new BadRequestException(ERROR_MESSAGES.MFA_NOT_ENABLED);
    if (!verifyTotp(decryptSecret(user.mfaSecretEncrypted), code)) {
      await this.security.record({ action: SECURITY_EVENT.MFA_VERIFY_FAILED, entityId: userId, actorId: userId, details: { stage: action } });
      throw new ForbiddenException(ERROR_MESSAGES.MFA_REAUTH_REQUIRED);
    }
  }

  async getStatus(userId: number): Promise<MfaStatus> {
    const user = await this.users.findByIdWithMfaSecret(userId);
    const codes = (user?.mfaRecoveryCodes ?? []) as RecoveryCodeEntry[];
    return {
      enabled: user?.mfaEnabled ?? false,
      enrolledAt: user?.mfaEnrolledAt ?? null,
      recoveryCodesRemaining: codes.filter((entry) => !entry.usedAt).length,
    };
  }

  // ── Administrator reset (a lost device, nothing left to re-authenticate with) ───────────────────

  /** Same shape as AuthService.adminResetPassword (M10): a delegated administrator may only reset MFA on an
   *  account whose permissions it holds itself (resetting MFA removes a security control on the target, which
   *  is a takeover-adjacent action the same way a password reset is), and the installation's INITIAL
   *  administrator can never have its MFA reset by anyone else — including a peer SUPER_ADMIN, who would
   *  otherwise pass the SUPER_ADMIN-account check below without a lookup. */
  async adminReset(targetUserId: number, actor: Actor): Promise<void> {
    await this.userRoles.assertActorMayModifyUser(actor, targetUserId);
    await this.userRoles.assertNotInitialAdministrator(targetUserId, 'reset the MFA of');
    await this.userRoles.assertActorMayTakeOverAccount(actor, targetUserId, 'reset the MFA of');

    await this.users.clearMfa(targetUserId);
    const performedBy = actorUserId(actor);
    await this.audit.record({ moduleName: AUDIT_MODULE.USERS, entityId: targetUserId, action: SECURITY_EVENT.MFA_RESET_BY_ADMINISTRATOR, performedBy });
    await this.security.record({ action: SECURITY_EVENT.MFA_RESET_BY_ADMINISTRATOR, entityId: targetUserId, actorId: performedBy ?? null });
  }

  // ── Login challenge (AuthService.login's second step) ───────────────────────────────────────────

  /** Issues the second-step challenge once a password has already been verified for an MFA-enabled account.
   *  Returns the RAW token — stored only as its hash, exactly like every other opaque token in this codebase
   *  (account-invitation, refresh token). `rememberMe` is carried from the password step to whichever token
   *  gets issued once the code is verified (completeLoginChallenge).
   *
   *  Refused (429) BEFORE a fresh challenge is created while this account/client is already locked out under
   *  the 'mfa' scope — otherwise an attacker who already holds a correct password (the only thing a fresh
   *  login attempt needs) could call this endpoint without limit to dodge completeLoginChallenge's own
   *  per-challenge attempt cap (MFA_CHALLENGE_MAX_ATTEMPTS): each new challenge would simply reset that
   *  counter to zero. This check is account-wide and survives across challenges, the per-challenge one does
   *  not. */
  async beginLoginChallenge(userId: number, rememberMe: boolean, ip?: string): Promise<string> {
    await this.attempts?.assertAllowed(String(userId), ip, 'mfa');
    await this.challenges.delete({ userId }); // at most one in-flight challenge per user — a fresh login attempt supersedes an older, abandoned one
    const token = generateSecureToken();
    const challenge = this.challenges.create({
      userId,
      tokenHash: hashSecureToken(token),
      rememberMe,
      expiresAt: new Date(Date.now() + MFA_CHALLENGE_TTL_MS),
    });
    await this.challenges.save(challenge);
    return token;
  }

  /** Verifies the code (TOTP or a recovery code — a recovery code is consumed on match) against the live
   *  challenge named by `rawToken`. Returns the userId (and the "Remember me" choice from the password step)
   *  to issue tokens for on success; the challenge row is deleted either way once it is used up (success, or
   *  its attempt cap reached) — a fresh sign-in is required after that, never a retry of the SAME challenge.
   *
   *  Also guarded (scope 'mfa', account + client IP, same shape as AuthService.login's own 'login' scope) BEFORE
   *  the code is even checked, and every wrong code counts against it — unlike the per-challenge `attempts`
   *  column above, this counter is account-wide and OUTLIVES any single challenge, so it still catches an
   *  attacker who keeps requesting fresh challenges (beginLoginChallenge) to dodge MFA_CHALLENGE_MAX_ATTEMPTS. A
   *  correct code clears it, exactly like a correct password clears the 'login' scope. */
  async completeLoginChallenge(rawToken: string, code: string, ip?: string): Promise<{ userId: number; rememberMe: boolean }> {
    const tokenHash = hashSecureToken(rawToken);
    const challenge = await this.challenges.findOne({ where: { tokenHash } });
    if (!challenge || challenge.expiresAt.getTime() <= Date.now()) {
      if (challenge) await this.challenges.delete({ id: challenge.id });
      throw new UnauthorizedException(ERROR_MESSAGES.MFA_CHALLENGE_INVALID);
    }

    const subject = String(challenge.userId);
    await this.attempts?.assertAllowed(subject, ip, 'mfa');

    const user = await this.users.findByIdWithMfaSecret(challenge.userId);
    if (!user?.mfaEnabled || !user.mfaSecretEncrypted) {
      // The account had MFA disabled (by an admin, or by itself elsewhere) between the password step and this
      // one — the challenge no longer means anything either way.
      await this.challenges.delete({ id: challenge.id });
      throw new UnauthorizedException(ERROR_MESSAGES.MFA_CHALLENGE_INVALID);
    }

    const normalizedCode = normalizeRecoveryCode(code);
    const recoveryCodes = (user.mfaRecoveryCodes ?? []) as RecoveryCodeEntry[];
    const matchedRecovery = recoveryCodes.find((entry) => !entry.usedAt && entry.hash === hashSecureToken(normalizedCode));
    const totpValid = verifyTotp(decryptSecret(user.mfaSecretEncrypted), code);

    if (!totpValid && !matchedRecovery) {
      const attempts = challenge.attempts + 1;
      // Account-wide, outlives this one challenge — see this method's own doc comment.
      await this.attempts?.recordFailure(subject, ip, 'mfa');
      await this.security.record({
        action: SECURITY_EVENT.MFA_VERIFY_FAILED,
        entityId: challenge.userId,
        details: { stage: 'login', attempts },
        dedupeKey: `mfa-verify-failed:${challenge.userId}`,
        dedupeWindowMs: 60_000,
      });
      if (attempts >= MFA_CHALLENGE_MAX_ATTEMPTS) {
        await this.challenges.delete({ id: challenge.id });
        throw new UnauthorizedException(ERROR_MESSAGES.MFA_CHALLENGE_TOO_MANY_ATTEMPTS);
      }
      await this.challenges.update({ id: challenge.id }, { attempts });
      throw new UnauthorizedException(ERROR_MESSAGES.MFA_INVALID_CODE);
    }

    // The code is correct — clear the 'mfa' lock-out counters, exactly as a correct password clears 'login'.
    await this.attempts?.recordSuccess(subject, ip, 'mfa');
    await this.challenges.delete({ id: challenge.id });
    if (matchedRecovery) {
      await this.users.markRecoveryCodeUsed(challenge.userId, recoveryCodes, matchedRecovery.hash);
      await this.security.record({ action: SECURITY_EVENT.MFA_RECOVERY_CODE_USED, entityId: challenge.userId, actorId: challenge.userId });
    }
    return { userId: challenge.userId, rememberMe: challenge.rememberMe };
  }

  /** Expired challenges a login was simply never completed for — nothing security-sensitive about keeping
   *  them around, but nothing needs them either. Intended for the same periodic cleanup job Phase 4 adds for
   *  refresh_tokens/login_history (not yet built — see that finding's own tracker entry); safe to call
   *  ad hoc (a maintenance script, a cron) in the meantime. */
  async deleteExpiredChallenges(): Promise<number> {
    const result = await this.challenges.delete({ expiresAt: LessThan(new Date()) });
    return result.affected ?? 0;
  }
}
