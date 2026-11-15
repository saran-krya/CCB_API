import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { PrincipalType } from '../../common/constants/auth.constants';

/** A self-service "forgot password" request (X2). One row per in-flight request, deleted on use (or when a new
 *  request for the same account replaces it) — see the migration that creates this table
 *  (1795900000000-AddPasswordRecoveryTokens) for the full design note. */
@Entity('password_recovery_tokens')
export class PasswordRecoveryToken {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ name: 'principal_type', type: 'varchar', length: 10 })
  principalType!: PrincipalType;

  @Index()
  @Column({ name: 'principal_id', type: 'int' })
  principalId!: number;

  @Index({ unique: true })
  @Column({ name: 'token_hash', type: 'char', length: 64 })
  tokenHash!: string;

  @Column({ name: 'expires_at', type: 'datetime', precision: 6 })
  expiresAt!: Date;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;
}
