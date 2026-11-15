import * as bcrypt from 'bcryptjs';
import { UnauthorizedException } from '@nestjs/common';
import { AuthService } from './auth.service';
import { TokenResponseDto } from './dto/token-response.dto';
import { MfaRequiredResponseDto } from './dto/mfa-required-response.dto';

// AuthService.login / completeMfaLogin — the split this project's MFA support (X1) makes: a password-correct
// login for an MFA-enabled account must NOT issue a working session (no access token, no login-history row, no
// lastLogin update) until the SECOND factor also succeeds; only completeMfaLogin's own tail does that, and it
// is the exact same tail the non-MFA path already used (issueStaffTokens — proven here by asserting on the
// SAME jwt.sign/updateLastLogin/insertLoginHistory calls both paths are expected to make).
describe('AuthService — login() defers to MFA, completeMfaLogin() finishes the session', () => {
  const PASSWORD = 'CorrectHorseBatteryStaple1';
  let passwordHash: string;
  let usersStub: any;
  let mfaStub: { beginLoginChallenge: jest.Mock; completeLoginChallenge: jest.Mock };
  let jwtStub: { sign: jest.Mock };
  let loginHistoryRepoStub: any;
  let refreshTokensRepoStub: any;
  let authService: AuthService;

  beforeAll(async () => {
    passwordHash = await bcrypt.hash(PASSWORD, 12);
  });

  function makeUser(mfaEnabled: boolean) {
    return { id: 7, email: 'admin@ccb.local', passwordHash, active: true, mustChangePassword: false, mfaEnabled };
  }

  beforeEach(() => {
    usersStub = {
      findByEmailWithPasswordHash: jest.fn().mockResolvedValue(makeUser(true)),
      findEmailAndPasswordState: jest.fn().mockResolvedValue({ email: 'admin@ccb.local', mustChangePassword: false }),
      updateLastLogin: jest.fn().mockResolvedValue(undefined),
    };
    mfaStub = {
      beginLoginChallenge: jest.fn().mockResolvedValue('raw-mfa-token'),
      completeLoginChallenge: jest.fn().mockResolvedValue({ userId: 7, rememberMe: true }),
    };
    const userRolesStub = { getPrimaryRole: jest.fn().mockResolvedValue({ roleId: 1, roleName: 'SUPER_ADMIN' }) };
    const attributesStub = { getValueByKey: jest.fn().mockResolvedValue(null) };
    const configStub = { get: jest.fn((_key: string, fallback?: string) => fallback ?? '1h'), getOrThrow: jest.fn().mockReturnValue('1h') };
    jwtStub = { sign: jest.fn().mockReturnValue('signed.jwt.token') };
    refreshTokensRepoStub = { create: jest.fn((x: any) => x), save: jest.fn().mockResolvedValue(undefined) };
    loginHistoryRepoStub = {
      createQueryBuilder: jest.fn().mockReturnValue({ update: () => ({ set: () => ({ where: () => ({ execute: async () => undefined }) }) }) }),
      save: jest.fn().mockResolvedValue(undefined),
      create: jest.fn((x: any) => x),
    };

    authService = new AuthService(
      usersStub,
      userRolesStub as any,
      {} as any, // CustomerService — never reached, staff branch matches first
      jwtStub as any,
      configStub as any,
      attributesStub as any,
      {} as any, // LovService
      {} as any, // RegistrationRequestService
      {} as any, // AuditService
      refreshTokensRepoStub as any,
      {} as any, // UserDevice repo
      loginHistoryRepoStub as any,
      undefined, // LoginAttemptsService
      undefined, // SessionLivenessService
      undefined, // SecurityEventService
      mfaStub as any,
    );
  });

  it('an MFA-enabled account gets mfaRequired + mfaToken from login() — no token, no login-history row, no lastLogin update yet', async () => {
    const result = (await authService.login({ email: 'admin@ccb.local', password: PASSWORD, rememberMe: true } as any)) as MfaRequiredResponseDto;

    expect(result).toEqual({ mfaRequired: true, mfaToken: 'raw-mfa-token' });
    expect(mfaStub.beginLoginChallenge).toHaveBeenCalledWith(7, true, undefined);
    expect(usersStub.updateLastLogin).not.toHaveBeenCalled();
    expect(loginHistoryRepoStub.save).not.toHaveBeenCalled();
    expect(jwtStub.sign).not.toHaveBeenCalled();
  });

  it('an account WITHOUT MFA enabled is unaffected — the normal direct path, mfa is never consulted', async () => {
    usersStub.findByEmailWithPasswordHash.mockResolvedValue(makeUser(false));

    const result = (await authService.login({ email: 'admin@ccb.local', password: PASSWORD } as any)) as TokenResponseDto;

    expect(result.accessToken).toBe('signed.jwt.token');
    expect(mfaStub.beginLoginChallenge).not.toHaveBeenCalled();
    expect(usersStub.updateLastLogin).toHaveBeenCalledWith(7);
  });

  it('completeMfaLogin finishes the session on a verified second factor: same tail as a direct login (token issued, lastLogin/history updated)', async () => {
    const result = await authService.completeMfaLogin('raw-mfa-token', '123456');

    expect(mfaStub.completeLoginChallenge).toHaveBeenCalledWith('raw-mfa-token', '123456', undefined);
    expect(result.accessToken).toBe('signed.jwt.token');
    expect(usersStub.updateLastLogin).toHaveBeenCalledWith(7);
    expect(loginHistoryRepoStub.save).toHaveBeenCalled();
  });

  it('completeMfaLogin carries the "remember me" choice from the password step through to the issued refresh token', async () => {
    await authService.completeMfaLogin('raw-mfa-token', '123456'); // mfaStub.completeLoginChallenge resolves { rememberMe: true, ... }

    expect(refreshTokensRepoStub.save).toHaveBeenCalledWith(expect.objectContaining({ rememberMe: true }));
  });

  it('completeMfaLogin refuses (401) if the account vanished between the password step and this one', async () => {
    usersStub.findEmailAndPasswordState.mockResolvedValue(null);
    await expect(authService.completeMfaLogin('raw-mfa-token', '123456')).rejects.toThrow(UnauthorizedException);
  });

  it('a wrong/expired/exhausted challenge (MfaService itself throws) propagates as-is — login() is not retried or swallowed', async () => {
    mfaStub.completeLoginChallenge.mockRejectedValue(new UnauthorizedException('That code is not valid.'));
    await expect(authService.completeMfaLogin('raw-mfa-token', '000000')).rejects.toThrow('That code is not valid.');
    expect(usersStub.updateLastLogin).not.toHaveBeenCalled();
  });
});
