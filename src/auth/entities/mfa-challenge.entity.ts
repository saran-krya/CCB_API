import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

/** The second step of a sign-in once a password is verified for an MFA-enabled staff account (X1). One row per
 *  in-progress challenge, deleted outright on success or once its own attempt cap is hit — see the migration
 *  that creates this table (1795800000000-AddMfaToUsers) for the full design note. Staff only: `userId` is
 *  always a `users.id` (Customer accounts have no MFA). */
@Entity('mfa_login_challenges')
export class MfaChallenge {
  @PrimaryGeneratedColumn()
  id!: number;

  @Index({ unique: true })
  @Column({ name: 'token_hash', type: 'char', length: 64 })
  tokenHash!: string;

  @Index()
  @Column({ name: 'user_id', type: 'int' })
  userId!: number;

  /** Wrong codes against this ONE challenge, independent of (and in addition to) the account-wide sign-in
   *  lock-out: MfaService refuses to even check a code once this reaches its cap, forcing a fresh sign-in
   *  (a fresh challenge) rather than letting one captured challenge be guessed against indefinitely. */
  @Column({ type: 'int', default: 0 })
  attempts!: number;

  /** The "Remember me" choice from the password step, carried across to the token issued once the code is
   *  verified — the same fact refresh_tokens.remember_me carries across a refresh. */
  @Column({ name: 'remember_me', type: 'boolean', default: false })
  rememberMe!: boolean;

  @Column({ name: 'expires_at', type: 'datetime', precision: 6 })
  expiresAt!: Date;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;
}
