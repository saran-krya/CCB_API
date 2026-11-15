import { Column, CreateDateColumn, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/**
 * The application's own branding — company/product display name, logo, favicon — for the UI itself (the sign-in page, the browser tab,
 * the admin console), never the outgoing-e-mail branding (`email-branding.ts` / the `email_templates` SYSTEM attributes — a separate,
 * already-working system, out of scope here).
 *
 * Always at most one row, `id = 1`: enforced by `AppBrandingService` (it always reads/writes id 1, never creates a second row), not by a
 * database constraint — the same convention this codebase already uses for other "one row of settings" cases (e.g. the SYSTEM attributes
 * `email-template` reads by a fixed key). No row at all means "untouched installation": the service resolves every column's default
 * itself (`resolveAppBranding` in `../app-branding.ts`), so a server that has not yet had an administrator visit this screen behaves
 * identically to today's hardcoded values.
 *
 * The table is created by migration 1797200000000 (src/migrations); keep this entity and that migration identical (TypeORM's schema
 * comparison must stay at 0 pending changes).
 */
@Entity('app_branding_settings')
export class AppBrandingSettings {
  @PrimaryColumn({ type: 'int' })
  id!: number;

  /** Null = use DEFAULT_APP_COMPANY_NAME ('BTU Metering Software'). */
  @Column({ name: 'company_name', type: 'varchar', length: 120, nullable: true })
  companyName!: string | null;

  /** The https address of the logo shown in the application UI, or null for no custom logo. */
  @Column({ name: 'logo_url', type: 'varchar', length: 500, nullable: true })
  logoUrl!: string | null;

  /** The https address of the favicon, or null to use the bundled default favicon files. */
  @Column({ name: 'favicon_url', type: 'varchar', length: 500, nullable: true })
  faviconUrl!: string | null;

  @Column({ name: 'updated_by', type: 'int', nullable: true })
  updatedBy!: number | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
