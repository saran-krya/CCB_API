import { Column, CreateDateColumn, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/** The fixed id of the one row this table is ever allowed to hold — see the migration's doc comment. */
export const SMTP_CONFIG_SINGLETON_ID = 1;

/**
 * Optional DB-backed override of the SMTP settings `MailService` otherwise reads from the environment
 * (`SMTP_HOST`/`SMTP_PORT`/`SMTP_USER`/`SMTP_PASSWORD`/`SMTP_FROM` — see `../mail.service.ts`). Added for
 * Phase 5 ("Add SMTP/mail server configuration in Platform Settings") so a SUPER_ADMIN can change mail
 * delivery settings from the UI without editing the environment and restarting.
 *
 * At most one row, always `id = SMTP_CONFIG_SINGLETON_ID` — `SmtpConfigService` never reads or writes any
 * other id, the same "one fixed id" discipline the migration's own doc comment explains. No row at all
 * means no override has ever been saved.
 *
 * Every column is nullable, and each is an INDEPENDENT override: a field left null falls back to its own
 * environment variable, so an installation can override just the host while still using the env var
 * password, for example. An installation that never writes a row here (or updates to this feature on an
 * existing database before any admin touches the new screen) sends mail exactly as it did before this
 * entity existed — `SmtpConfigService.getEffectiveConfig()` then returns pure env values.
 *
 * `passwordEncrypted` is AES-256-GCM at rest (`common/utils/encryption.util.ts` — the same recipe as
 * `User.mfaSecretEncrypted`) and `select: false` for the same reason as `User.passwordHash`/
 * `User.mfaSecretEncrypted` and `Customer.passwordHash`: `SmtpConfigService` explicitly `addSelect`s it on
 * the one read that needs the real value (building the transporter, or sending a test email); every other
 * read — including the masked config the Platform Settings screen displays — gets `passwordSet` instead,
 * never the value itself.
 */
@Entity('smtp_config')
export class SmtpConfig {
  @PrimaryColumn({ type: 'tinyint' })
  id!: number;

  @Column({ type: 'varchar', length: 255, nullable: true })
  host!: string | null;

  @Column({ type: 'int', nullable: true })
  port!: number | null;

  // Mapped to `smtp_user` (not `user`) purely for schema clarity next to `password_encrypted`/`from_address`
  // — `user` as a bare column name reads ambiguously next to the unrelated `users` table.
  @Column({ name: 'smtp_user', type: 'varchar', length: 255, nullable: true })
  user!: string | null;

  @Column({ name: 'password_encrypted', type: 'text', nullable: true, select: false })
  passwordEncrypted!: string | null;

  @Column({ name: 'from_address', type: 'varchar', length: 255, nullable: true })
  from!: string | null;

  /** Who last changed this row (a `users.id`) — shown next to the config, never trusted for anything else. */
  @Column({ name: 'updated_by', type: 'int', nullable: true })
  updatedBy!: number | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
