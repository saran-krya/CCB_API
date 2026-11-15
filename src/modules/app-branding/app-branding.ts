/**
 * The application's own branding — company/product display name, logo, favicon — for the UI itself (the sign-in page, the browser tab,
 * the admin console). Pure functions only (no database, no Nest), modelled on `email-template/email-branding.ts`'s shape and validation
 * style, but this is a SEPARATE concern: that file is the look of outgoing e-mail only (its own settings, its own storage) and is never
 * touched here. `AppBrandingService` reads the stored row (if any) and passes it through `resolveAppBranding`, which is the one place
 * that decides what is safe to hand back — so a value that was never validated (a row edited directly in the database) can still never
 * break the page it is rendered into.
 */

/** Today's hardcoded values — every installation that never touches this configuration must keep seeing exactly these. */
export const DEFAULT_APP_COMPANY_NAME = 'BTU Metering Software';
/** `null` here means "no custom asset configured": the application falls back to the bundled default files
 *  (CCB_WEB `public/icon.svg` / `public/icon-light-32x32.png`, referenced by `app/layout.tsx`'s own metadata). */
export const DEFAULT_APP_LOGO_URL: string | null = null;
export const DEFAULT_APP_FAVICON_URL: string | null = null;

export const APP_COMPANY_NAME_MAX_LENGTH = 120;
export const APP_LOGO_URL_MAX_LENGTH = 500;
export const APP_FAVICON_URL_MAX_LENGTH = 500;

export const APP_BRANDING_MESSAGE = {
  COMPANY_NAME_INVALID: `The company name must be 1 to ${APP_COMPANY_NAME_MAX_LENGTH} characters`,
  LOGO_INVALID: `The logo must be an https address (at most ${APP_LOGO_URL_MAX_LENGTH} characters) that a browser can load`,
  FAVICON_INVALID: `The favicon must be an https address (at most ${APP_FAVICON_URL_MAX_LENGTH} characters) that a browser can load`,
} as const;

const clean = (value: string | null | undefined): string => (typeof value === 'string' ? value.trim() : '');

/**
 * Whether `value` may be used as a branding image address (logo or favicon): an https URL of at most `maxLength` characters with a host,
 * no user name or password, and none of the characters that could end an attribute it is written into (whitespace, quotes, angle
 * brackets, backslash, control characters). The server never fetches it — the browser does. Same recipe as
 * `email-branding.ts`'s `isValidLogoUrl`, kept as an independent copy here since the two concerns must stay free to evolve apart.
 */
export function isValidAssetUrl(value: unknown, maxLength: number): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f"'<>\\`]/.test(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && url.hostname.length > 0 && url.username === '' && url.password === '';
}

/** The stored settings as they were read: any of them may be missing, empty or (if edited directly in the database) invalid. */
export interface StoredAppBranding {
  companyName?: string | null;
  logoUrl?: string | null;
  faviconUrl?: string | null;
}

/** What the application actually uses: whatever is missing, empty or invalid falls back to the built-in default, so the page can always
 *  be rendered — this configuration being unreachable must never be able to break the page it is rendered into. */
export interface ResolvedAppBranding {
  companyName: string;
  logoUrl: string | null;
  faviconUrl: string | null;
}

export function resolveAppBranding(stored: StoredAppBranding | null | undefined): ResolvedAppBranding {
  const companyName = clean(stored?.companyName);
  const logo = clean(stored?.logoUrl);
  const favicon = clean(stored?.faviconUrl);
  return {
    companyName: companyName.length > 0 && companyName.length <= APP_COMPANY_NAME_MAX_LENGTH ? companyName : DEFAULT_APP_COMPANY_NAME,
    logoUrl: isValidAssetUrl(logo, APP_LOGO_URL_MAX_LENGTH) ? logo : DEFAULT_APP_LOGO_URL,
    faviconUrl: isValidAssetUrl(favicon, APP_FAVICON_URL_MAX_LENGTH) ? favicon : DEFAULT_APP_FAVICON_URL,
  };
}

/** What an administrator's input is refused for, in the order a form shows it; empty when it is fine. An empty or null value always
 *  means "use the default" and is never an error — only a non-empty value that fails format checking is. */
export function validateAppBrandingInput(input: {
  companyName?: string | null;
  logoUrl?: string | null;
  faviconUrl?: string | null;
}): { companyName?: string; logoUrl?: string; faviconUrl?: string } {
  const problems: { companyName?: string; logoUrl?: string; faviconUrl?: string } = {};
  const companyName = clean(input.companyName);
  if (companyName && companyName.length > APP_COMPANY_NAME_MAX_LENGTH) problems.companyName = APP_BRANDING_MESSAGE.COMPANY_NAME_INVALID;
  const logo = clean(input.logoUrl);
  if (logo && !isValidAssetUrl(logo, APP_LOGO_URL_MAX_LENGTH)) problems.logoUrl = APP_BRANDING_MESSAGE.LOGO_INVALID;
  const favicon = clean(input.faviconUrl);
  if (favicon && !isValidAssetUrl(favicon, APP_FAVICON_URL_MAX_LENGTH)) problems.faviconUrl = APP_BRANDING_MESSAGE.FAVICON_INVALID;
  return problems;
}
