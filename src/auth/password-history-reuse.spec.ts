import { BadRequestException } from '@nestjs/common';
import { AuthService } from './auth.service';
import { PRINCIPAL_TYPE } from '../common/constants/auth.constants';

// changePassword/assertPasswordIsNew are about WHICH password is rejected, not about hashing cost — bcryptjs is
// mocked to a deterministic lookup (hash string -> the one plaintext that "is" it) so each test controls exactly
// which comparison succeeds, the same convention admin-credential-actions.spec.ts already uses for this file.
const HASH_OF: Record<string, string> = {
  'current-hash': 'Current-Passw0rd!',
  'historical-hash': 'Old-Passw0rd!',
};
jest.mock('bcryptjs', () => ({
  hash: jest.fn().mockResolvedValue('new-hashed-password'),
  compare: jest.fn(async (candidate: string, hash: string) => HASH_OF[hash] === candidate),
}));

// USR-1: AuthService.assertPasswordIsNew (self-service changePassword) rejects a candidate matching either the
// CURRENT hash (pre-existing behavior) or one of the account's historical hashes (PasswordHistoryService, new),
// and a successful change records the hash it just replaced. PasswordHistoryService's own pruning logic is
// exercised directly in password-history.service.spec.ts; here passwordHistory is mocked, like every other
// collaborator in this suite.
describe('AuthService.changePassword — USR-1 password-history / reuse-prevention (staff accounts)', () => {
  const PRINCIPAL = { sub: 7, type: PRINCIPAL_TYPE.STAFF, email: 'admin@example.test' } as any;
  let users: Record<string, jest.Mock>;
  let audit: { record: jest.Mock };
  let passwordHistory: { isReused: jest.Mock; record: jest.Mock };
  let service: AuthService;

  beforeEach(() => {
    users = {
      findByIdWithPasswordHash: jest.fn().mockResolvedValue({ email: 'admin@example.test', passwordHash: 'current-hash', mustChangePassword: false }),
      setPasswordHash: jest.fn().mockResolvedValue(undefined),
    };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    passwordHistory = { isReused: jest.fn().mockResolvedValue(false), record: jest.fn().mockResolvedValue(undefined) };

    service = new AuthService(
      users as any,
      {} as any, // UserRoleService
      {} as any, // CustomerService
      {} as any, // JwtService
      {} as any, // ConfigService
      {} as any, // AttributeService
      {} as any, // LovService
      {} as any, // RegistrationRequestService
      audit as any,
      {} as any, // RefreshToken repository
      {} as any, // UserDevice repository
      {} as any, // UserLoginHistory repository
      undefined, // LoginAttemptsService
      undefined, // SessionLivenessService
      undefined, // SecurityEventService
      undefined, // MfaService
      passwordHistory as any,
    );
    jest.spyOn(service as any, 'logoutOtherSessions').mockResolvedValue(undefined);
  });

  it('rejects a new password matching the CURRENT hash — pre-existing behavior, unchanged by this fix', async () => {
    await expect(
      service.changePassword(PRINCIPAL, { currentPassword: 'Current-Passw0rd!', newPassword: 'Current-Passw0rd!' }),
    ).rejects.toThrow(/different from your current password/);

    expect(passwordHistory.isReused).not.toHaveBeenCalled(); // the cheaper check short-circuits first
    expect(users.setPasswordHash).not.toHaveBeenCalled();
  });

  it('rejects a new password matching one of the account\'s historical hashes (USR-1)', async () => {
    passwordHistory.isReused.mockResolvedValue(true);

    await expect(
      service.changePassword(PRINCIPAL, { currentPassword: 'Current-Passw0rd!', newPassword: 'Old-Passw0rd!' }),
    ).rejects.toThrow(/recently used passwords/);

    expect(passwordHistory.isReused).toHaveBeenCalledWith(7, 'Old-Passw0rd!');
    expect(users.setPasswordHash).not.toHaveBeenCalled();
  });

  it('a genuinely new password succeeds, and records the OLD hash it replaces in password history', async () => {
    await service.changePassword(PRINCIPAL, { currentPassword: 'Current-Passw0rd!', newPassword: 'Brand-New-Passw0rd!' });

    expect(users.setPasswordHash).toHaveBeenCalledWith(7, 'new-hashed-password');
    expect(passwordHistory.record).toHaveBeenCalledWith(7, 'current-hash');
  });

  it('a CUSTOMER principal never consults password history at all — USR-1 is staff-only', async () => {
    const customers = { setPasswordHash: jest.fn().mockResolvedValue(undefined), findByIdWithPasswordHash: jest.fn() };
    const customerService = new AuthService(
      {} as any,
      {} as any,
      customers as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      audit as any,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      undefined,
      undefined,
      undefined,
      passwordHistory as any,
    );
    jest.spyOn(customerService as any, 'logoutOtherSessions').mockResolvedValue(undefined);
    customers.findByIdWithPasswordHash.mockResolvedValue({ email: 'tenant@example.test', passwordHash: 'current-hash' });

    await customerService.changePassword(
      { sub: 42, type: PRINCIPAL_TYPE.CUSTOMER, email: 'tenant@example.test' } as any,
      { currentPassword: 'Current-Passw0rd!', newPassword: 'Brand-New-Passw0rd!' },
    );

    expect(passwordHistory.isReused).not.toHaveBeenCalled();
    expect(passwordHistory.record).not.toHaveBeenCalled();
    expect(customers.setPasswordHash).toHaveBeenCalledWith(42, 'new-hashed-password');
  });
});
