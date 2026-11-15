import { createHmac, randomBytes, timingSafeEqual } from 'crypto';

/**
 * TOTP (RFC 6238, over HOTP — RFC 4226): the same algorithm every authenticator app (Google Authenticator, Authy,
 * 1Password, Microsoft Authenticator, ...) implements, so a secret issued here works in any of them without this
 * project depending on one. Implemented directly against Node's own `crypto` (HMAC-SHA1 is the RFC's own choice of
 * hash, not a weakness introduced here — TOTP's security comes from the shared secret and the short validity
 * window, not from the hash being SHA-256) rather than adding a third-party dependency for an algorithm this short.
 */
const SECRET_BYTES = 20; // 160 bits — RFC 4226 §4's recommendation, and what every authenticator app expects
const STEP_SECONDS = 30; // RFC 6238's default and the value every authenticator app assumes
const DIGITS = 6;
/** Accepts the previous, current and next 30-second step — ±30s of clock drift between this server and the
 *  phone generating the code, which is normal and expected (neither side runs NTP-perfect). Wider would start
 *  trading security for convenience; RFC 6238 §5.2 recommends exactly this ("no more than 1 step in each
 *  direction"). */
const WINDOW_STEPS = 1;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buffer: Buffer): string {
  let bits = '';
  for (const byte of buffer) bits += byte.toString(2).padStart(8, '0');
  let out = '';
  for (let i = 0; i + 5 <= bits.length; i += 5) out += BASE32_ALPHABET[parseInt(bits.slice(i, i + 5), 2)];
  const remainder = bits.length % 5;
  if (remainder > 0) out += BASE32_ALPHABET[parseInt(bits.slice(-remainder).padEnd(5, '0'), 2)];
  return out;
}

function base32Decode(encoded: string): Buffer {
  const clean = encoded.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = '';
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) throw new Error('Invalid base32 character in TOTP secret.');
    bits += index.toString(2).padStart(5, '0');
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

/** A fresh random TOTP seed, base32-encoded (the form every authenticator app's manual-entry field expects). */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(SECRET_BYTES));
}

function hotp(secretBytes: Buffer, counter: number): string {
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac('sha1', secretBytes).update(counterBuf).digest();
  // Dynamic truncation (RFC 4226 §5.3): the low nibble of the last byte picks a 4-byte window, whose top bit
  // is cleared (keeps the result a positive 31-bit int regardless of platform signedness) before reducing mod 10^DIGITS.
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code = ((hmac[offset] & 0x7f) << 24) | ((hmac[offset + 1] & 0xff) << 16) | ((hmac[offset + 2] & 0xff) << 8) | (hmac[offset + 3] & 0xff);
  return String(code % 10 ** DIGITS).padStart(DIGITS, '0');
}

/** Constant-time digit-string comparison — a code is short-lived and single-use already, but comparing it with
 *  `===` costs nothing extra to avoid, and every other secret comparison in this codebase already is one. */
function codesMatch(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** True when `code` is a valid TOTP for `base32Secret` at `atMs` (default: now), allowing the step window above. */
export function verifyTotp(base32Secret: string, code: string, atMs: number = Date.now()): boolean {
  const trimmed = code.trim();
  if (!/^\d{6}$/.test(trimmed)) return false;
  const secretBytes = base32Decode(base32Secret);
  const counter = Math.floor(atMs / 1000 / STEP_SECONDS);
  for (let offset = -WINDOW_STEPS; offset <= WINDOW_STEPS; offset += 1) {
    const step = counter + offset;
    if (step < 0) continue; // no step before the Unix epoch; never reached outside a test with atMs near 0
    if (codesMatch(hotp(secretBytes, step), trimmed)) return true;
  }
  return false;
}

/** The `otpauth://` URI an authenticator app's QR scanner (or manual-entry flow) expects — rendered as a QR code
 *  by the CLIENT (the web app), never on the server: this string alone is everything a client-side QR library
 *  needs, and it carries the same secret the server already returned once at enrollment, so there is nothing a
 *  server-rendered image would add. `accountLabel` is normally the user's e-mail — what shows under the entry in
 *  the authenticator app, so they can tell accounts apart. */
export function buildOtpauthUrl(secret: string, accountLabel: string, issuer: string): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(accountLabel)}`;
  const params = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: String(DIGITS), period: String(STEP_SECONDS) });
  return `otpauth://totp/${label}?${params.toString()}`;
}
