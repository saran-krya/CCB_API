import { MS_PER_MINUTE } from '../common/constants/time.constants';

/** MFA/2FA (audit finding X1), staff accounts only — "especially for SUPER_ADMIN" (MFA_ENFORCE_FOR_SUPER_ADMIN,
 *  env.constants.ts). TOTP math lives in common/utils/totp.util.ts; at-rest encryption in
 *  common/utils/encryption.util.ts; recovery-code generation in common/utils/recovery-code.util.ts — this file
 *  is only the numbers specific to the login/enrollment FLOW. */

/** The recognisable name an authenticator app shows under each entry — not yet configurable per installation
 *  (Phase 5 branding has no name/logo setting today); revisit once it does. */
export const MFA_ISSUER = 'CCB';

/** How many recovery codes are issued at enrollment, and reissued on regeneration. */
export const MFA_RECOVERY_CODE_COUNT = 10;

/** How long a login MFA challenge (MfaChallenge) stays usable — short enough that a password-then-code sign-in
 *  that gets interrupted is simply retried from the start, not left as a long-lived half-open session. */
export const MFA_CHALLENGE_TTL_MS = 5 * MS_PER_MINUTE;

/** Wrong codes against ONE challenge before it is discarded outright (a fresh sign-in, a fresh challenge, is
 *  required after this) — in addition to, not instead of, MfaService's own account-wide 'mfa'-scope counters
 *  (LoginAttemptsService), which now also guard this step (see MfaService.beginLoginChallenge /
 *  completeLoginChallenge): this cap resets with every fresh challenge, the 'mfa' scope's counters do not. */
export const MFA_CHALLENGE_MAX_ATTEMPTS = 5;

export const MFA_AUDIT_ACTION_DETAIL = {
  RECOVERY_CODE: 'recovery_code',
  TOTP: 'totp',
} as const;
