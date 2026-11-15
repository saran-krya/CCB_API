import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, Repository } from 'typeorm';
import { MfaService } from './mfa.service';
import { PasswordRecoveryToken } from './entities/password-recovery-token.entity';
import { RefreshToken } from './entities/refresh-token.entity';
import { UserLoginHistory } from './entities/user-login-history.entity';
import { MS_PER_DAY } from '../common/constants/time.constants';
import { TaskRunLogService } from '../task-run-log/task-run-log.service';

const DEFAULT_REFRESH_TOKEN_RETENTION_DAYS = 30;
const DEFAULT_LOGIN_HISTORY_RETENTION_DAYS = 180;

/** A non-negative integer env var, or `fallback` when unset/blank/not a valid non-negative integer — the
 *  same shape as health.service.ts's own `readMs`. */
function readRetentionDays(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Phase 4 retention sweep for the four tables that otherwise grow forever — see
 * `1795800000000-AddMfaToUsers` and `1795900000000-AddPasswordRecoveryTokens`'s own doc comments, which both
 * anticipated exactly this job:
 *
 *   - `mfa_login_challenges` — single-use, already-consumed-or-expired rows, no retention value at all.
 *     Delegated to `MfaService.deleteExpiredChallenges()` (already written, unused until now) rather than a
 *     repository query here, so the one `expires_at < NOW()` rule lives in one place.
 *   - `password_recovery_tokens` — same reasoning as the MFA challenges: deleted the moment `expires_at`
 *     passes.
 *   - `refresh_tokens` — NOT deleted the instant a token lapses: these aren't audit/compliance records, but
 *     an immediate hard-delete would remove debugging value (e.g. "was this session ever valid?") for no
 *     benefit. `REFRESH_TOKEN_RETENTION_DAYS` (default 30) is a grace period added to expiry.
 *   - `user_login_history` — genuine security/historical value (the administrator "Login history" screen and
 *     the self-service equivalent both read it), so it is kept far longer: `LOGIN_HISTORY_RETENTION_DAYS`
 *     (default 180) measured from the login itself, not some other table's shorter session lifetime.
 *
 * Runs once a day, off-peak — unlike `AccountInvitationScheduler`'s 10-minute sweep, nothing here is
 * time-critical. Same re-entrancy guard (a sweep still running is never started twice) and same
 * try/catch/log shape as every other scheduler in this project, except each table is swept independently:
 * one table's delete throwing is logged and does not stop the other three from running.
 */
@Injectable()
export class SessionRetentionScheduler {
  private readonly logger = new Logger(SessionRetentionScheduler.name);
  private running = false;

  constructor(
    private readonly mfa: MfaService,
    @InjectRepository(PasswordRecoveryToken) private readonly recoveryTokens: Repository<PasswordRecoveryToken>,
    @InjectRepository(RefreshToken) private readonly refreshTokens: Repository<RefreshToken>,
    @InjectRepository(UserLoginHistory) private readonly loginHistory: Repository<UserLoginHistory>,
    private readonly taskRunLog: TaskRunLogService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async sweep(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.taskRunLog.record('session-retention:sweep', () => this.runSweep());
    } finally {
      this.running = false;
    }
  }

  private async runSweep(): Promise<void> {
    await this.sweepMfaChallenges();
    await this.sweepPasswordRecoveryTokens();
    await this.sweepRefreshTokens();
    await this.sweepLoginHistory();
  }

  private async sweepMfaChallenges(): Promise<void> {
    try {
      const deleted = await this.mfa.deleteExpiredChallenges();
      if (deleted > 0) this.logger.log(`${deleted} expired mfa_login_challenges row(s) deleted`);
    } catch (error) {
      this.logger.error(`mfa_login_challenges retention sweep failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async sweepPasswordRecoveryTokens(): Promise<void> {
    try {
      const result = await this.recoveryTokens.delete({ expiresAt: LessThan(new Date()) });
      const deleted = result.affected ?? 0;
      if (deleted > 0) this.logger.log(`${deleted} expired password_recovery_tokens row(s) deleted`);
    } catch (error) {
      this.logger.error(`password_recovery_tokens retention sweep failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async sweepRefreshTokens(): Promise<void> {
    try {
      const graceDays = readRetentionDays(process.env.REFRESH_TOKEN_RETENTION_DAYS, DEFAULT_REFRESH_TOKEN_RETENTION_DAYS);
      const cutoff = new Date(Date.now() - graceDays * MS_PER_DAY);
      const result = await this.refreshTokens.delete({ expiresAt: LessThan(cutoff) });
      const deleted = result.affected ?? 0;
      if (deleted > 0) this.logger.log(`${deleted} refresh_tokens row(s) past their ${graceDays}-day retention grace period deleted`);
    } catch (error) {
      this.logger.error(`refresh_tokens retention sweep failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async sweepLoginHistory(): Promise<void> {
    try {
      const retentionDays = readRetentionDays(process.env.LOGIN_HISTORY_RETENTION_DAYS, DEFAULT_LOGIN_HISTORY_RETENTION_DAYS);
      const cutoff = new Date(Date.now() - retentionDays * MS_PER_DAY);
      const result = await this.loginHistory.delete({ loginAt: LessThan(cutoff) });
      const deleted = result.affected ?? 0;
      if (deleted > 0) this.logger.log(`${deleted} user_login_history row(s) past the ${retentionDays}-day retention window deleted`);
    } catch (error) {
      this.logger.error(`user_login_history retention sweep failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
