import * as bcrypt from 'bcryptjs';
import { PASSWORD_HISTORY_RETAINED_COUNT, PasswordHistoryService } from './password-history.service';

// USR-1: PasswordHistoryService backs AuthService.assertPasswordIsNew's reuse check and is the one place every
// staff password-set call site records what a change replaced. Repository mocked by hand, same convention as
// this exact area's other repository-backed services (e.g. MfaService's `challenges` mock in mfa.service.spec.ts).
describe('PasswordHistoryService — USR-1 password-history / reuse-prevention (staff accounts only)', () => {
  let history: { find: jest.Mock; save: jest.Mock; create: jest.Mock; delete: jest.Mock };
  let service: PasswordHistoryService;

  beforeEach(() => {
    history = {
      find: jest.fn().mockResolvedValue([]),
      save: jest.fn().mockResolvedValue(undefined),
      create: jest.fn((value) => value),
      delete: jest.fn().mockResolvedValue(undefined),
    };
    service = new PasswordHistoryService(history as never);
  });

  describe('isReused', () => {
    it('returns false with no history at all', async () => {
      await expect(service.isReused(7, 'Whatever-Passw0rd!')).resolves.toBe(false);
    });

    it('returns true when the candidate bcrypt-matches one of the historical hashes', async () => {
      const oldHash = await bcrypt.hash('Old-Passw0rd!', 4); // low cost — only correctness is under test here
      history.find.mockResolvedValue([{ id: 1, passwordHash: oldHash }]);

      await expect(service.isReused(7, 'Old-Passw0rd!')).resolves.toBe(true);
    });

    it('returns false when the candidate matches none of the historical hashes', async () => {
      const oldHash = await bcrypt.hash('Old-Passw0rd!', 4);
      history.find.mockResolvedValue([{ id: 1, passwordHash: oldHash }]);

      await expect(service.isReused(7, 'Totally-Different-Passw0rd!')).resolves.toBe(false);
    });

    it('only ever looks at this account\'s newest PASSWORD_HISTORY_RETAINED_COUNT rows', async () => {
      await service.isReused(7, 'whatever');

      expect(history.find).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: 7 }, take: PASSWORD_HISTORY_RETAINED_COUNT }),
      );
    });
  });

  describe('record', () => {
    it('does nothing when there is no previous hash to record (a brand-new account\'s very first password)', async () => {
      await service.record(7, undefined);
      expect(history.save).not.toHaveBeenCalled();
      expect(history.delete).not.toHaveBeenCalled();
    });

    it('does nothing for a null old hash either (an account whose sign-in was disabled)', async () => {
      await service.record(7, null);
      expect(history.save).not.toHaveBeenCalled();
    });

    it('inserts the OLD hash being replaced — never a new one', async () => {
      history.find.mockResolvedValue([{ id: 1 }]); // the post-insert lookup used for pruning; nothing to prune here
      await service.record(7, 'old-hash-being-replaced');

      expect(history.save).toHaveBeenCalledWith(expect.objectContaining({ userId: 7, passwordHash: 'old-hash-being-replaced' }));
    });

    it('prunes everything beyond the newest 5 rows for that account', async () => {
      const rows = Array.from({ length: 7 }, (_, i) => ({ id: i + 1 })); // newest-first, per the query's own ordering
      history.find.mockResolvedValue(rows);

      await service.record(7, 'old-hash');

      expect(history.delete).toHaveBeenCalledWith([6, 7]);
    });

    it('prunes nothing while at or below the retained count', async () => {
      history.find.mockResolvedValue([{ id: 1 }, { id: 2 }]);

      await service.record(7, 'old-hash');

      expect(history.delete).not.toHaveBeenCalled();
    });
  });
});
