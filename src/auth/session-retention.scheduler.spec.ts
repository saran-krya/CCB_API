import { Logger } from '@nestjs/common';
import { MfaService } from './mfa.service';
import { PasswordRecoveryToken } from './entities/password-recovery-token.entity';
import { RefreshToken } from './entities/refresh-token.entity';
import { UserLoginHistory } from './entities/user-login-history.entity';
import { SessionRetentionScheduler } from './session-retention.scheduler';
import { TaskRunLogService } from '../task-run-log/task-run-log.service';

const NOW = new Date('2026-11-14T10:00:00Z');
const MS_PER_DAY = 24 * 60 * 60 * 1000;

describe('SessionRetentionScheduler', () => {
  let mfa: { deleteExpiredChallenges: jest.Mock };
  let recoveryTokens: { delete: jest.Mock };
  let refreshTokens: { delete: jest.Mock };
  let loginHistory: { delete: jest.Mock };
  let taskRunLog: { record: jest.Mock };
  let scheduler: SessionRetentionScheduler;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
    originalEnv = { ...process.env };
    delete process.env.REFRESH_TOKEN_RETENTION_DAYS;
    delete process.env.LOGIN_HISTORY_RETENTION_DAYS;

    mfa = { deleteExpiredChallenges: jest.fn().mockResolvedValue(0) };
    recoveryTokens = { delete: jest.fn().mockResolvedValue({ affected: 0 }) };
    refreshTokens = { delete: jest.fn().mockResolvedValue({ affected: 0 }) };
    loginHistory = { delete: jest.fn().mockResolvedValue({ affected: 0 }) };
    // A pass-through stand-in: it runs `fn` immediately and resolves/rejects with whatever `fn` does,
    // so every existing assertion below keeps observing sweep()'s real, unwrapped behavior.
    taskRunLog = { record: jest.fn((_name: string, fn: () => Promise<unknown>) => fn()) };

    scheduler = new SessionRetentionScheduler(
      mfa as unknown as MfaService,
      recoveryTokens as unknown as import('typeorm').Repository<PasswordRecoveryToken>,
      refreshTokens as unknown as import('typeorm').Repository<RefreshToken>,
      loginHistory as unknown as import('typeorm').Repository<UserLoginHistory>,
      taskRunLog as unknown as TaskRunLogService,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    process.env = originalEnv;
  });

  it('delegates mfa_login_challenges cleanup to MfaService.deleteExpiredChallenges()', async () => {
    mfa.deleteExpiredChallenges.mockResolvedValue(3);

    await scheduler.sweep();

    expect(mfa.deleteExpiredChallenges).toHaveBeenCalledTimes(1);
    expect(mfa.deleteExpiredChallenges).toHaveBeenCalledWith();
  });

  it('deletes password_recovery_tokens rows whose expires_at has already passed', async () => {
    await scheduler.sweep();

    expect(recoveryTokens.delete).toHaveBeenCalledTimes(1);
    const criteria = recoveryTokens.delete.mock.calls[0][0];
    expect(criteria.expiresAt.type).toBe('lessThan');
    expect(new Date(criteria.expiresAt.value).getTime()).toBe(NOW.getTime());
  });

  it('deletes refresh_tokens rows past expiry + the default 30-day grace period when REFRESH_TOKEN_RETENTION_DAYS is unset', async () => {
    await scheduler.sweep();

    expect(refreshTokens.delete).toHaveBeenCalledTimes(1);
    const criteria = refreshTokens.delete.mock.calls[0][0];
    expect(criteria.expiresAt.type).toBe('lessThan');
    expect(new Date(criteria.expiresAt.value).getTime()).toBe(NOW.getTime() - 30 * MS_PER_DAY);
  });

  it('honours a configured REFRESH_TOKEN_RETENTION_DAYS', async () => {
    process.env.REFRESH_TOKEN_RETENTION_DAYS = '7';

    await scheduler.sweep();

    const criteria = refreshTokens.delete.mock.calls[0][0];
    expect(new Date(criteria.expiresAt.value).getTime()).toBe(NOW.getTime() - 7 * MS_PER_DAY);
  });

  it('falls back to the default REFRESH_TOKEN_RETENTION_DAYS when the env var is not a valid non-negative integer', async () => {
    process.env.REFRESH_TOKEN_RETENTION_DAYS = 'not-a-number';

    await scheduler.sweep();

    const criteria = refreshTokens.delete.mock.calls[0][0];
    expect(new Date(criteria.expiresAt.value).getTime()).toBe(NOW.getTime() - 30 * MS_PER_DAY);
  });

  it('deletes user_login_history rows older than the default 180-day retention window when LOGIN_HISTORY_RETENTION_DAYS is unset', async () => {
    await scheduler.sweep();

    expect(loginHistory.delete).toHaveBeenCalledTimes(1);
    const criteria = loginHistory.delete.mock.calls[0][0];
    expect(criteria.loginAt.type).toBe('lessThan');
    expect(new Date(criteria.loginAt.value).getTime()).toBe(NOW.getTime() - 180 * MS_PER_DAY);
  });

  it('honours a configured LOGIN_HISTORY_RETENTION_DAYS', async () => {
    process.env.LOGIN_HISTORY_RETENTION_DAYS = '365';

    await scheduler.sweep();

    const criteria = loginHistory.delete.mock.calls[0][0];
    expect(new Date(criteria.loginAt.value).getTime()).toBe(NOW.getTime() - 365 * MS_PER_DAY);
  });

  it('is a no-op re-entrancy guard: a sweep already in flight is never started twice', async () => {
    let resolveFirstDelete: (() => void) | undefined;
    mfa.deleteExpiredChallenges.mockImplementationOnce(
      () =>
        new Promise<number>((resolve) => {
          resolveFirstDelete = () => resolve(0);
        }),
    );

    const first = scheduler.sweep();
    const second = scheduler.sweep(); // should see `running === true` and return immediately

    await second;
    expect(mfa.deleteExpiredChallenges).toHaveBeenCalledTimes(1);
    expect(recoveryTokens.delete).not.toHaveBeenCalled(); // first sweep hasn't reached this step yet

    resolveFirstDelete?.();
    await first;
    expect(recoveryTokens.delete).toHaveBeenCalledTimes(1); // the first (and only) in-flight sweep continued and finished normally
  });

  it('wraps the sweep in TaskRunLogService.record under the "session-retention:sweep" task name', async () => {
    await scheduler.sweep();

    expect(taskRunLog.record).toHaveBeenCalledTimes(1);
    expect(taskRunLog.record).toHaveBeenCalledWith('session-retention:sweep', expect.any(Function));
  });

  it('allows a later sweep once the previous one has finished', async () => {
    await scheduler.sweep();
    await scheduler.sweep();

    expect(mfa.deleteExpiredChallenges).toHaveBeenCalledTimes(2);
  });

  it('logs and swallows a thrown error from the mfa_login_challenges delete without stopping the other three sweeps', async () => {
    const errorLogSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    mfa.deleteExpiredChallenges.mockRejectedValue(new Error('mfa boom'));

    await scheduler.sweep();

    expect(errorLogSpy).toHaveBeenCalledWith(expect.stringContaining('mfa boom'));
    expect(recoveryTokens.delete).toHaveBeenCalledTimes(1);
    expect(refreshTokens.delete).toHaveBeenCalledTimes(1);
    expect(loginHistory.delete).toHaveBeenCalledTimes(1);
  });

  it('logs and swallows a thrown error from the password_recovery_tokens delete without stopping the other three sweeps', async () => {
    const errorLogSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    recoveryTokens.delete.mockRejectedValue(new Error('recovery boom'));

    await scheduler.sweep();

    expect(errorLogSpy).toHaveBeenCalledWith(expect.stringContaining('recovery boom'));
    expect(mfa.deleteExpiredChallenges).toHaveBeenCalledTimes(1);
    expect(refreshTokens.delete).toHaveBeenCalledTimes(1);
    expect(loginHistory.delete).toHaveBeenCalledTimes(1);
  });

  it('logs and swallows a thrown error from the refresh_tokens delete without stopping the other sweeps', async () => {
    const errorLogSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    refreshTokens.delete.mockRejectedValue(new Error('refresh boom'));

    await scheduler.sweep();

    expect(errorLogSpy).toHaveBeenCalledWith(expect.stringContaining('refresh boom'));
    expect(mfa.deleteExpiredChallenges).toHaveBeenCalledTimes(1);
    expect(recoveryTokens.delete).toHaveBeenCalledTimes(1);
    expect(loginHistory.delete).toHaveBeenCalledTimes(1);
  });

  it('logs and swallows a thrown error from the user_login_history delete', async () => {
    const errorLogSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    loginHistory.delete.mockRejectedValue(new Error('history boom'));

    await scheduler.sweep();

    expect(errorLogSpy).toHaveBeenCalledWith(expect.stringContaining('history boom'));
    expect(mfa.deleteExpiredChallenges).toHaveBeenCalledTimes(1);
    expect(recoveryTokens.delete).toHaveBeenCalledTimes(1);
    expect(refreshTokens.delete).toHaveBeenCalledTimes(1);
  });

  it('logs a non-Error rejection by coercing it to a string rather than swallowing it silently', async () => {
    const errorLogSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    mfa.deleteExpiredChallenges.mockRejectedValue('a plain string rejection');

    await scheduler.sweep();

    expect(errorLogSpy).toHaveBeenCalledWith(expect.stringContaining('a plain string rejection'));
  });
});
