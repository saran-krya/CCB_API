import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { registerDecorator, ValidationOptions } from 'class-validator';
import { getSecurityPolicyOverrides } from '../../modules/security-policy/security-policy.cache';

/** The shortest password accepted, in characters. */
export const PASSWORD_MIN_LENGTH = 12;

/** The longest password accepted, in UTF-8 BYTES — not characters. Every stored password is hashed with bcrypt
 *  (bcryptjs), which reads only the first 72 bytes of the UTF-8 encoded text and silently ignores the rest: a longer
 *  password would verify against its first 72 bytes alone, so it would only LOOK stronger. An English letter, digit or
 *  symbol is 1 byte, an Arabic or other non-Latin letter 2 or more (about 36 Arabic letters reach the limit). Existing
 *  hashes are unaffected — bcrypt has always ignored everything after byte 72 — so nobody has to change a password. */
export const PASSWORD_MAX_BYTES = 72;

/** The same value as PASSWORD_MAX_BYTES, kept only so existing importers (GET /settings/system's
 *  `passwordPolicy.maxLength`) keep compiling. It is a BYTE count, not a character count: a string of at most
 *  PASSWORD_MAX_BYTES bytes also has at most that many characters, which is why it stays a valid upper bound where a
 *  character count is expected (OpenAPI `maxLength`).
 *  @deprecated Use PASSWORD_MAX_BYTES. */
export const PASSWORD_MAX_LENGTH = PASSWORD_MAX_BYTES;

/** How many of the four character types (uppercase, lowercase, number, symbol) a password must contain. Exported so that
 *  whatever REPORTS the rule (Settings > System > Security) reads this number instead of repeating it. */
export const REQUIRED_CHARACTER_CLASSES = 3;

/** The one sentence shown to users (API error and web UI hint) so the rule is stated identically
 *  everywhere. Keep it in step with passwordPolicyViolations below. */
export const PASSWORD_POLICY_MESSAGE =
  `Password must be at least ${PASSWORD_MIN_LENGTH} characters and at most ${PASSWORD_MAX_BYTES} bytes ` +
  '(an English letter, digit or symbol is 1 byte; an Arabic or other non-Latin letter is 2 or more) ' +
  `and include at least ${REQUIRED_CHARACTER_CLASSES} of: uppercase letters, lowercase letters, numbers, symbols.`;

const CHARACTER_CLASSES = [/[A-Z]/, /[a-z]/, /[0-9]/, /[^A-Za-z0-9]/];

/** The minimum length and required-character-classes count actually in force right now: a SUPER_ADMIN's
 *  DB-stored override (security_policy_settings, via SecurityPolicyService) when one is set, otherwise these
 *  very constants — so an installation that never touches the new Security Policy screen enforces EXACTLY
 *  PASSWORD_MIN_LENGTH/REQUIRED_CHARACTER_CLASSES, unchanged. PASSWORD_MAX_BYTES is never overridable — it is
 *  bcrypt's own hard limit (see its own doc comment above), not a policy choice. Reads a plain in-memory cache
 *  (security-policy.cache.ts), never the database, so this stays safe to call from inside a synchronous
 *  class-validator decorator on every request. */
export function effectivePasswordLimits(): { minLength: number; requiredCharacterClasses: number } {
  const override = getSecurityPolicyOverrides();
  return {
    minLength: override.passwordMinLength ?? PASSWORD_MIN_LENGTH,
    requiredCharacterClasses: override.passwordRequiredCharacterClasses ?? REQUIRED_CHARACTER_CLASSES,
  };
}

/** PASSWORD_POLICY_MESSAGE, filled with whatever is effective right now (see effectivePasswordLimits) instead of
 *  always the hardcoded defaults — called fresh on every validation failure (class-validator evaluates a
 *  function `message` lazily, unlike the static string IsStrongPassword registered with historically), so an
 *  administrator's override is reflected immediately, with no restart. */
export function passwordPolicyMessage(): string {
  const { minLength, requiredCharacterClasses } = effectivePasswordLimits();
  return (
    `Password must be at least ${minLength} characters and at most ${PASSWORD_MAX_BYTES} bytes ` +
    '(an English letter, digit or symbol is 1 byte; an Arabic or other non-Latin letter is 2 or more) ' +
    `and include at least ${requiredCharacterClasses} of: uppercase letters, lowercase letters, numbers, symbols.`
  );
}

/** Every way `password` fails the policy (empty = acceptable): at least the effective minimum length (see
 *  effectivePasswordLimits), at most 72 UTF-8 bytes (never overridable), at least the effective number of the four
 *  character classes, and not a single repeated character. Pure (besides the in-memory cache read), so the same
 *  rule is reused by the DTO decorator, the server-side password generator and the bootstrap admin check.
 *
 *  The ceiling is measured on the UTF-8 encoding because that is what bcrypt consumes (see PASSWORD_MAX_BYTES).
 *  Buffer.byteLength equals the bytes bcryptjs reads for any well-formed text and is never lower for a malformed one, so
 *  nothing beyond the 72nd byte can be accepted and then ignored. */
export function passwordPolicyViolations(password: unknown): string[] {
  if (typeof password !== 'string') return ['Password must be a string.'];
  const { minLength, requiredCharacterClasses } = effectivePasswordLimits();
  const problems: string[] = [];
  if (password.length < minLength) problems.push(`at least ${minLength} characters`);
  if (Buffer.byteLength(password, 'utf8') > PASSWORD_MAX_BYTES) problems.push(`at most ${PASSWORD_MAX_BYTES} bytes`);
  if (CHARACTER_CLASSES.filter((pattern) => pattern.test(password)).length < requiredCharacterClasses) {
    problems.push(`${requiredCharacterClasses} of the 4 character types`);
  }
  if (password.length > 0 && /^(.)\1+$/.test(password)) problems.push('not one repeated character');
  return problems;
}

export const isStrongPassword = (password: unknown): boolean => passwordPolicyViolations(password).length === 0;

/** class-validator decorator applying the password policy (a 400 carrying passwordPolicyMessage()).
 *
 *  The global ValidationPipe runs with implicit conversion, which would turn a JSON object into the text
 *  "[object Object]" (15 characters, three character types: a password that passes the policy and that anyone
 *  could guess) and a JSON number into its decimal text. So the value the client really sent is handed to the
 *  validator untouched: anything that is not a string is rejected, never coerced into one. */
export function IsStrongPassword(validationOptions?: ValidationOptions) {
  return applyDecorators(
    Transform(({ obj, key }) => (obj as Record<string, unknown>)[key]),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (object: any, propertyName: string | symbol) =>
      registerDecorator({
        name: 'isStrongPassword',
        target: object.constructor,
        propertyName: propertyName as string,
        // A function, not a precomputed string: class-validator calls this lazily, at the moment a password is
        // rejected, so it always reports the limits actually in force then — never the ones baked in when this
        // decorator was first applied to the class (which would be stale the moment an override changes them).
        options: { message: () => passwordPolicyMessage(), ...validationOptions },
        validator: { validate: (value: unknown) => isStrongPassword(value) },
      }),
  );
}
