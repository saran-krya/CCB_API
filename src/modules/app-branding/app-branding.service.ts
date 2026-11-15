import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { AuditService } from '../../audit/audit.service';
import { APP_BRANDING_AUDIT_ACTION, APP_BRANDING_AUDIT_MODULE } from './app-branding.constants';
import { resolveAppBranding, ResolvedAppBranding, validateAppBrandingInput } from './app-branding';
import { AppBrandingSettingsView, UpdateAppBrandingDto } from './dto/app-branding.dto';
import { AppBrandingSettings } from './entities/app-branding-settings.entity';

/** The one row this table ever holds. */
const SETTINGS_ROW_ID = 1;

/**
 * Application-wide UI branding (company/product display name, logo, favicon) — the sign-in page, the browser tab, the admin console.
 * A SEPARATE concern from `EmailTemplateService`'s outgoing-e-mail branding: different table, different settings, never shared.
 *
 * Reachability of this service, or the database it sits in front of, must never be able to break the page that calls it — every read
 * path here resolves to a safe, fully-defaulted value and never throws for "not configured yet" (there being no row at all is the
 * normal, untouched-installation state, not an error).
 */
@Injectable()
export class AppBrandingService {
  constructor(
    @InjectRepository(AppBrandingSettings)
    private readonly settingsRepository: Repository<AppBrandingSettings>,
    private readonly audit: AuditService,
  ) {}

  private async readRow(): Promise<AppBrandingSettings | null> {
    return this.settingsRepository.findOneBy({ id: SETTINGS_ROW_ID });
  }

  private async readResolved(): Promise<{ row: AppBrandingSettings | null; resolved: ResolvedAppBranding }> {
    const row = await this.readRow();
    const resolved = resolveAppBranding(row ? { companyName: row.companyName, logoUrl: row.logoUrl, faviconUrl: row.faviconUrl } : null);
    return { row, resolved };
  }

  /** The public view: safe to call unauthenticated (the sign-in page, the application shell, before any sign-in token exists). Holds no
   *  secrets — only the display name and two asset addresses, the same three values `getSettings()` also returns. */
  async getPublicBranding(): Promise<ResolvedAppBranding> {
    const { resolved } = await this.readResolved();
    return resolved;
  }

  /** The administrator's view (Platform Settings): the resolved values in use, each flagged as a stored override or the built-in default. */
  async getSettings(): Promise<AppBrandingSettingsView> {
    const { row, resolved } = await this.readResolved();
    return {
      companyName: resolved.companyName,
      logoUrl: resolved.logoUrl,
      faviconUrl: resolved.faviconUrl,
      companyNameIsCustom: !!row?.companyName?.trim(),
      logoUrlIsCustom: !!row?.logoUrl?.trim(),
      faviconUrlIsCustom: !!row?.faviconUrl?.trim(),
    };
  }

  /**
   * Saves the branding (creates the single row on first save — no seed, nothing written before an administrator does this). A field
   * left out (`undefined`) is unchanged; an empty string or `null` clears it back to the built-in default. The format rules are checked
   * first, as one 400 with a message per field, and nothing is saved if any fails.
   */
  async updateSettings(dto: UpdateAppBrandingDto, principal: AuthenticatedUser): Promise<AppBrandingSettingsView> {
    const problems = validateAppBrandingInput(dto);
    if (Object.keys(problems).length > 0) throw new BadRequestException(Object.values(problems));

    const before = await this.getSettings();
    const existing = await this.readRow();
    const next = existing ?? this.settingsRepository.create({ id: SETTINGS_ROW_ID, companyName: null, logoUrl: null, faviconUrl: null, updatedBy: null });

    const normalize = (value: string | null | undefined): string | null | undefined => {
      if (value === undefined) return undefined;
      const trimmed = value?.trim() ?? '';
      return trimmed === '' ? null : trimmed;
    };
    const companyName = normalize(dto.companyName);
    const logoUrl = normalize(dto.logoUrl);
    const faviconUrl = normalize(dto.faviconUrl);

    if (companyName !== undefined) next.companyName = companyName;
    if (logoUrl !== undefined) next.logoUrl = logoUrl;
    if (faviconUrl !== undefined) next.faviconUrl = faviconUrl;
    next.updatedBy = principal.sub;

    await this.settingsRepository.save(next);
    const after = await this.getSettings();

    const changedFields = (['companyName', 'logoUrl', 'faviconUrl'] as const).filter(
      (field) => before[field] !== after[field],
    );
    if (changedFields.length > 0) {
      await this.audit.record({
        moduleName: APP_BRANDING_AUDIT_MODULE,
        entityId: SETTINGS_ROW_ID,
        action: APP_BRANDING_AUDIT_ACTION.SETTINGS_CHANGED,
        oldValue: before,
        newValue: { ...after, changedFields },
        performedBy: principal.sub,
      });
    }
    return after;
  }
}
