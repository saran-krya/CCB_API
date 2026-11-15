import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AppBrandingController } from './app-branding.controller';
import { AppBrandingService } from './app-branding.service';
import { AppBrandingSettings } from './entities/app-branding-settings.entity';

/**
 * Application-wide UI branding (company/product display name, logo, favicon) — Phase 5, "Add company branding, logo, and favicon
 * configuration". A SEPARATE module from `EmailTemplateModule` (outgoing e-mail branding) — no imports between the two, no shared
 * storage.
 *
 * `TypeOrmModule.forFeature([...])` below registers the AppBrandingSettings entity; its table is created by migration 1797200000000
 * (src/migrations). `AuditService` is injected via `AuditModule` (`@Global()`, already imported once by AppModule — not re-imported here).
 *
 * NOT YET registered in `src/app.module.ts` — add `AppBrandingModule` to its `imports` array (see docs/AUDIT_REMEDIATION_TRACKER.md for
 * the exact line) to activate these routes.
 */
@Module({
  imports: [TypeOrmModule.forFeature([AppBrandingSettings])],
  controllers: [AppBrandingController],
  providers: [AppBrandingService],
  exports: [AppBrandingService],
})
export class AppBrandingModule {}
