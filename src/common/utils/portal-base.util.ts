import { ConfigService } from '@nestjs/config';
import { resolveAppEnvironment } from '../../config/runtime-config';
import { APP_ENVIRONMENT } from '../constants/env.constants';
import { PRINCIPAL_TYPE, PrincipalType } from '../constants/auth.constants';

/** `STAFF_PORTAL_URL` (falling back to `CUSTOMER_PORTAL_URL` — one web application commonly serves both) for a
 *  staff principal, `CUSTOMER_PORTAL_URL` for a customer — the same resolution AccountInvitationService.portalBase
 *  used before this was pulled out, now shared with password recovery (X2), which builds a link the same way. */
export const PORTAL_URL_ENV = {
  STAFF_PORTAL_URL: 'STAFF_PORTAL_URL',
  CUSTOMER_PORTAL_URL: 'CUSTOMER_PORTAL_URL',
} as const;

export const PORTAL_URL_MESSAGE = {
  MISSING: (purpose: string) => `The web address for ${purpose} links is not configured (set STAFF_PORTAL_URL or CUSTOMER_PORTAL_URL), so the e-mail could not be sent.`,
  INVALID: (purpose: string) => `The web address configured for ${purpose} links is not a valid http(s) address, so the e-mail could not be sent.`,
  NOT_HTTPS: (purpose: string) => `${purpose[0].toUpperCase()}${purpose.slice(1)} links must use https in production; the configured web address does not, so the e-mail could not be sent.`,
} as const;

export type PortalBase = { url: string } | { error: string };

/** The web application's own origin, validated the same way for every link this project e-mails to someone
 *  (an invitation link, a password-recovery link, …): a real http(s) URL, and https specifically once the
 *  environment is production-like (a plain-http link would carry a single-use token over an unencrypted
 *  connection). `purpose` only shapes the wording of a refusal ("invitation", "password-recovery", …). */
export function resolvePortalBase(config: ConfigService, principalType: PrincipalType, purpose: string): PortalBase {
  const staffUrl = principalType === PRINCIPAL_TYPE.STAFF ? config.get<string>(PORTAL_URL_ENV.STAFF_PORTAL_URL)?.trim() : undefined;
  const configured = staffUrl || config.get<string>(PORTAL_URL_ENV.CUSTOMER_PORTAL_URL)?.trim() || '';
  if (!configured) return { error: PORTAL_URL_MESSAGE.MISSING(purpose) };

  let parsed: URL;
  try {
    parsed = new URL(configured);
  } catch {
    return { error: PORTAL_URL_MESSAGE.INVALID(purpose) };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return { error: PORTAL_URL_MESSAGE.INVALID(purpose) };
  if (parsed.protocol !== 'https:' && resolveAppEnvironment(process.env.NODE_ENV) === APP_ENVIRONMENT.PRODUCTION) {
    return { error: PORTAL_URL_MESSAGE.NOT_HTTPS(purpose) };
  }
  return { url: configured.replace(/\/+$/, '') };
}
