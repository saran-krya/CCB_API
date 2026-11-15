import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { User } from '../../modules/user/entities/user.entity';

/**
 * One row per password a staff `users` account used to have — written the moment it STOPS being current (the
 * hash recorded is always the OLD one a change is replacing, never the new one being set), by every place a
 * staff password is set: AuthService.changePassword (self-service), AuthService.adminResetPassword
 * (admin-forced) and PasswordRecoveryService.resetPassword (forgot-password) — see PasswordHistoryService
 * (./password-history.service.ts or ../password-history.service.ts depending on where it lands), the one place
 * these inserts and the pruning below happen. AuthService.assertPasswordIsNew then rejects a candidate new
 * password that bcrypt-matches any of an account's RETAINED_COUNT (5) most recent rows here, in addition to its
 * existing check against the CURRENT hash — the actual reuse-prevention (USR-1).
 *
 * Append/prune-only, deliberately NOT a BaseEntity (no soft-delete): PasswordHistoryService deletes anything
 * beyond the newest 5 rows for an account right after inserting a new one, so this table never grows unbounded
 * and never needs a "deleted" row to still satisfy a reuse check. Same non-BaseEntity shape as RefreshToken /
 * UserLoginHistory (../entities/refresh-token.entity.ts, ./user-login-history.entity.ts) — a log/history row,
 * not a soft-deletable business record.
 *
 * FKs to `users(id)` ON DELETE CASCADE (see the migration, same convention as AddUserRolesTable1790840061000's
 * own FKs to `users`) — unlike refresh_tokens/user_login_history, `userId` here is never a customer id (this
 * feature is staff-only; Customer accounts have no equivalent table), so a real FK is safe and correct, and a
 * hard-deleted user's history is removed automatically with it. The relation is declared explicitly (`user` +
 * `@JoinColumn`, alongside the plain `userId` column every query actually uses — same two-column shape as
 * UserRole's own FKs to `users`/`roles`) so `synchronize` (dev) and the migration (every environment) agree on
 * the same constraint; a `userId`-only int column, the way RefreshToken/UserLoginHistory declare theirs, would
 * leave `synchronize` unaware a FK should exist at all.
 */
@Entity('password_history')
export class PasswordHistory {
  @PrimaryGeneratedColumn()
  id!: number;

  @ManyToOne(() => User, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_id' })
  user!: User;

  @Index()
  @Column({ name: 'user_id', type: 'int' })
  userId!: number;

  /** Same width as User.passwordHash (varchar(255), bcrypt's own fixed 60-char output with headroom). */
  @Column({ name: 'password_hash', type: 'varchar', length: 255 })
  passwordHash!: string;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;
}
