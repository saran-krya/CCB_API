import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/** The one row id this table is ever written at — see the migration/service doc comments for why a fixed id
 *  (rather than an auto-increment "find or create") is how the singleton is enforced. */
export const SECURITY_POLICY_SETTINGS_ROW_ID = 1;

/**
 * Singleton row (id is always SECURITY_POLICY_SETTINGS_ROW_ID): DB-backed overrides of the security policy
 * Settings > System > Security showed read-only before this feature (audit finding "Add editable security
 * policies", Phase 5). Every column is nullable; null = "no override — the existing env/code default still
 * applies" (SecurityPolicyService / security-policy.cache.ts), so an installation that runs this migration but
 * never opens the new screen behaves exactly as it did before. See the migration
 * (1797000000000-AddSecurityPolicySettings) for the full design note and security-policy.constants.ts for the
 * floor/ceiling enforced on every column before it is ever written here.
 */
@Entity('security_policy_settings')
export class SecurityPolicySettings {
  @PrimaryColumn({ type: 'int' })
  id!: number;

  @Column({ name: 'password_min_length', type: 'int', nullable: true })
  passwordMinLength!: number | null;

  @Column({ name: 'password_required_character_classes', type: 'int', nullable: true })
  passwordRequiredCharacterClasses!: number | null;

  @Column({ name: 'lockout_max_failed_per_account', type: 'int', nullable: true })
  lockoutMaxFailedPerAccount!: number | null;

  @Column({ name: 'lockout_max_failed_per_ip', type: 'int', nullable: true })
  lockoutMaxFailedPerIp!: number | null;

  @Column({ name: 'lockout_window_minutes', type: 'int', nullable: true })
  lockoutWindowMinutes!: number | null;

  @Column({ name: 'sign_in_rate_limit_max_attempts', type: 'int', nullable: true })
  signInRateLimitMaxAttempts!: number | null;

  @Column({ name: 'sign_in_rate_limit_window_seconds', type: 'int', nullable: true })
  signInRateLimitWindowSeconds!: number | null;

  @Column({ name: 'refresh_token_lifetime_seconds', type: 'int', nullable: true })
  refreshTokenLifetimeSeconds!: number | null;

  /** Who last wrote this row (users.id — no FK, the same convention as every other audited actor column here). */
  @Column({ name: 'updated_by', type: 'int', nullable: true })
  updatedBy!: number | null;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
