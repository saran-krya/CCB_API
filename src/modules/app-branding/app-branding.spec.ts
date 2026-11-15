import {
  APP_BRANDING_MESSAGE,
  DEFAULT_APP_COMPANY_NAME,
  DEFAULT_APP_FAVICON_URL,
  DEFAULT_APP_LOGO_URL,
  isValidAssetUrl,
  resolveAppBranding,
  validateAppBrandingInput,
} from './app-branding';

describe('isValidAssetUrl', () => {
  it('accepts an https address with a host and no credentials', () => {
    expect(isValidAssetUrl('https://cdn.example.com/logo.png', 500)).toBe(true);
  });

  it('refuses non-https, missing host, embedded credentials, unsafe characters, and anything too long', () => {
    expect(isValidAssetUrl('http://cdn.example.com/logo.png', 500)).toBe(false);
    expect(isValidAssetUrl('https://user:pass@cdn.example.com/logo.png', 500)).toBe(false);
    expect(isValidAssetUrl('not a url', 500)).toBe(false);
    expect(isValidAssetUrl('https://cdn.example.com/"onerror', 500)).toBe(false);
    expect(isValidAssetUrl(`https://x.test/${'a'.repeat(500)}`, 20)).toBe(false);
    expect(isValidAssetUrl(123, 500)).toBe(false);
    expect(isValidAssetUrl(undefined, 500)).toBe(false);
  });
});

describe('resolveAppBranding', () => {
  it('falls back to today\'s hardcoded values when there is no stored configuration at all (an untouched installation)', () => {
    expect(resolveAppBranding(null)).toEqual({
      companyName: DEFAULT_APP_COMPANY_NAME,
      logoUrl: DEFAULT_APP_LOGO_URL,
      faviconUrl: DEFAULT_APP_FAVICON_URL,
    });
    expect(resolveAppBranding(undefined)).toEqual({
      companyName: DEFAULT_APP_COMPANY_NAME,
      logoUrl: DEFAULT_APP_LOGO_URL,
      faviconUrl: DEFAULT_APP_FAVICON_URL,
    });
    expect(resolveAppBranding({})).toEqual({
      companyName: DEFAULT_APP_COMPANY_NAME,
      logoUrl: DEFAULT_APP_LOGO_URL,
      faviconUrl: DEFAULT_APP_FAVICON_URL,
    });
  });

  it('falls back field-by-field when a stored value is missing, blank, or (edited outside the API) invalid', () => {
    expect(resolveAppBranding({ companyName: '  ', logoUrl: 'not a url', faviconUrl: 'http://insecure.test/x.png' })).toEqual({
      companyName: DEFAULT_APP_COMPANY_NAME,
      logoUrl: DEFAULT_APP_LOGO_URL,
      faviconUrl: DEFAULT_APP_FAVICON_URL,
    });
  });

  it('uses a valid stored override', () => {
    expect(
      resolveAppBranding({
        companyName: 'Acme Metering',
        logoUrl: 'https://cdn.example.com/logo.png',
        faviconUrl: 'https://cdn.example.com/favicon.png',
      }),
    ).toEqual({
      companyName: 'Acme Metering',
      logoUrl: 'https://cdn.example.com/logo.png',
      faviconUrl: 'https://cdn.example.com/favicon.png',
    });
  });
});

describe('validateAppBrandingInput', () => {
  it('accepts empty/null input (every field means "use the default")', () => {
    expect(validateAppBrandingInput({})).toEqual({});
    expect(validateAppBrandingInput({ companyName: null, logoUrl: null, faviconUrl: null })).toEqual({});
    expect(validateAppBrandingInput({ companyName: '', logoUrl: '', faviconUrl: '' })).toEqual({});
  });

  it('accepts a fully valid input', () => {
    expect(
      validateAppBrandingInput({ companyName: 'Acme', logoUrl: 'https://cdn.example.com/logo.png', faviconUrl: 'https://cdn.example.com/favicon.png' }),
    ).toEqual({});
  });

  it('refuses an invalid logo or favicon address, and a too-long company name', () => {
    expect(validateAppBrandingInput({ logoUrl: 'http://insecure.test/logo.png' })).toEqual({ logoUrl: APP_BRANDING_MESSAGE.LOGO_INVALID });
    expect(validateAppBrandingInput({ faviconUrl: 'ftp://cdn.example.com/x.ico' })).toEqual({ faviconUrl: APP_BRANDING_MESSAGE.FAVICON_INVALID });
    expect(validateAppBrandingInput({ companyName: 'x'.repeat(121) })).toEqual({ companyName: APP_BRANDING_MESSAGE.COMPANY_NAME_INVALID });
  });
});
