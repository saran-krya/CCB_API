import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import * as bcrypt from 'bcryptjs';
import { Repository } from 'typeorm';
import { PasswordHistory } from './entities/password-history.entity';

/** How many past password hashes are checked against a candidate new one, and kept per staff account — USR-1. */
export const PASSWORD_HISTORY_RETAINED_COUNT = 5;

/**
 * Password-history / reuse-prevention for staff accounts (USR-1). Backs AuthService.assertPasswordIsNew's check
 * against PAST passwords (on top of its own, older check against the CURRENT one) and is the one place every
 * staff password-set call site (AuthService.changePassword/adminResetPassword, PasswordRecoveryService.
 * resetPassword) records what a change replaced.
 *
 * Staff accounts only — `password_history` FKs to `users(id)`; Customer accounts have no equivalent table (see
 * the entity's own doc comment and the migration that creates this table).
 */
@Injectable()
export class PasswordHistoryService {
  constructor(
    @InjectRepository(PasswordHistory)
    private readonly history: Repository<PasswordHistory>,
  ) {}

  /** True when `candidatePassword` bcrypt-matches any of this user's last PASSWORD_HISTORY_RETAINED_COUNT
   *  historical password hashes — checked newest-first, same cost-per-comparison as the CURRENT-hash check
   *  AuthService.assertPasswordIsNew already made before this one. */
  async isReused(userId: number, candidatePassword: string): Promise<boolean> {
    const rows = await this.history.find({
      where: { userId },
      order: { createdAt: 'DESC', id: 'DESC' },
      take: PASSWORD_HISTORY_RETAINED_COUNT,
    });
    for (const row of rows) {
      if (await bcrypt.compare(candidatePassword, row.passwordHash)) return true;
    }
    return false;
  }

  /** Records the hash a password change is REPLACING — never the new one being set — then prunes anything
   *  beyond the newest PASSWORD_HISTORY_RETAINED_COUNT rows for that account, so the table never grows
   *  unbounded. A no-op when there was no previous password to record (a brand-new account's very first one —
   *  nothing here for a candidate to ever collide with anyway). Called AFTER the new hash has already been
   *  written, from every staff password-set call site — see this class's own doc comment for the list. */
  async record(userId: number, oldPasswordHash: string | null | undefined): Promise<void> {
    if (!oldPasswordHash) return;
    await this.history.save(this.history.create({ userId, passwordHash: oldPasswordHash }));

    const rows = await this.history.find({
      where: { userId },
      order: { createdAt: 'DESC', id: 'DESC' },
      select: ['id'],
    });
    const staleIds = rows.slice(PASSWORD_HISTORY_RETAINED_COUNT).map((row) => row.id);
    if (staleIds.length > 0) await this.history.delete(staleIds);
  }
}
