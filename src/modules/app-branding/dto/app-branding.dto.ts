import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { Trim } from '../../../common/validators/person-fields.validator';
import { APP_COMPANY_NAME_MAX_LENGTH, APP_FAVICON_URL_MAX_LENGTH, APP_LOGO_URL_MAX_LENGTH } from '../app-branding';

/** The public view: everything a page needs before sign-in (the sign-in page, the browser tab) — holds no secrets. */
export class AppBrandingPublicView {
  @ApiProperty({ description: 'The company/product display name' })
  companyName!: string;

  @ApiProperty({ nullable: true, description: 'The https address of the application logo, or null for the bundled default' })
  logoUrl!: string | null;

  @ApiProperty({ nullable: true, description: 'The https address of the favicon, or null for the bundled default' })
  faviconUrl!: string | null;
}

/** The administrator's view (Platform Settings): the resolved values in use, plus whether each one is a stored override or the default. */
export class AppBrandingSettingsView extends AppBrandingPublicView {
  @ApiProperty({ description: 'Whether the company name is a stored override (true) or the built-in default (false)' })
  companyNameIsCustom!: boolean;

  @ApiProperty({ description: 'Whether the logo is a stored override (true) or the bundled default (false)' })
  logoUrlIsCustom!: boolean;

  @ApiProperty({ description: 'Whether the favicon is a stored override (true) or the bundled default (false)' })
  faviconUrlIsCustom!: boolean;
}

/**
 * Saves the application branding. A field left out (`undefined`) is unchanged; an empty string or `null` clears it back to the built-in
 * default — the same convention `UpdateEmailSettingsDto` already uses for the e-mail branding settings.
 */
export class UpdateAppBrandingDto {
  @ApiPropertyOptional({ nullable: true, maxLength: APP_COMPANY_NAME_MAX_LENGTH, description: 'The company/product display name. Empty or null: the built-in default.' })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(APP_COMPANY_NAME_MAX_LENGTH)
  companyName?: string | null;

  @ApiPropertyOptional({ nullable: true, maxLength: APP_LOGO_URL_MAX_LENGTH, description: 'The https address of the application logo. Empty or null: the bundled default.' })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(APP_LOGO_URL_MAX_LENGTH)
  logoUrl?: string | null;

  @ApiPropertyOptional({ nullable: true, maxLength: APP_FAVICON_URL_MAX_LENGTH, description: 'The https address of the favicon. Empty or null: the bundled default.' })
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(APP_FAVICON_URL_MAX_LENGTH)
  faviconUrl?: string | null;
}
