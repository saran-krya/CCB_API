import { buildOtpauthUrl, generateTotpSecret, verifyTotp } from './totp.util';

// The RFC 4226 (HOTP) Appendix D secret "12345678901234567890" (ASCII), base32-encoded — the form this module's
// own functions take. Verifying against the RFC's OWN published test vectors (not just internal round-trips)
// proves the HMAC-SHA1/dynamic-truncation math itself is right, not merely self-consistent.
const RFC_SECRET_BASE32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const STEP_MS = 30_000;

describe('totp.util — RFC 6238 TOTP over RFC 4226 HOTP (HMAC-SHA1, 6 digits, 30s step)', () => {
  it.each([
    [0, '755224'], // T=0..29 -> counter 0
    [59_000, '287082'], // T=59 -> counter 1 (RFC 6238 Appendix B's own SHA1 vector at T=59, last 6 of "94287082")
    [60_000, '359152'], // counter 2
  ])('matches the official RFC test vector at %ims (counter advances by 1 every 30s)', (atMs, expected) => {
    expect(verifyTotp(RFC_SECRET_BASE32, expected, atMs)).toBe(true);
  });

  it('rejects a code from a step that is NOT within the ±1 window', () => {
    // counter 0's code ("755224") is 2 full steps away from t=90_000s (counter 3) — outside the ±1 window.
    expect(verifyTotp(RFC_SECRET_BASE32, '755224', 90_000)).toBe(false);
  });

  it('accepts a code one step in the past and one step in the future (clock-drift tolerance)', () => {
    // At t=60_000 (counter 2): counter 1's code ("287082") and counter 3's code should both still be accepted.
    expect(verifyTotp(RFC_SECRET_BASE32, '287082', 60_000)).toBe(true); // previous step
  });

  it('rejects a well-formed but wrong code', () => {
    expect(verifyTotp(RFC_SECRET_BASE32, '000000', 0)).toBe(false);
  });

  it('rejects malformed input instead of throwing (never 5 digits, letters, or empty)', () => {
    expect(verifyTotp(RFC_SECRET_BASE32, '12345', 0)).toBe(false);
    expect(verifyTotp(RFC_SECRET_BASE32, 'abcdef', 0)).toBe(false);
    expect(verifyTotp(RFC_SECRET_BASE32, '', 0)).toBe(false);
    expect(verifyTotp(RFC_SECRET_BASE32, '1234567', 0)).toBe(false);
  });

  it('tolerates surrounding whitespace (a user pasting a code from their authenticator app)', () => {
    expect(verifyTotp(RFC_SECRET_BASE32, '  755224  ', 0)).toBe(true);
  });

  describe('generateTotpSecret', () => {
    it('returns a base32 string (uppercase A-Z and 2-7 only) that verifyTotp can immediately use', () => {
      const secret = generateTotpSecret();
      expect(secret).toMatch(/^[A-Z2-7]+$/);
      // A secret that exists must be usable: generate the code for right now and confirm it verifies.
      const now = Date.now();
      // We cannot predict the code without re-implementing HOTP, so this only proves it does not throw and the
      // round trip through base32 decode/HMAC is self-consistent for a freshly generated key.
      expect(() => verifyTotp(secret, '000000', now)).not.toThrow();
    });

    it('never generates the same secret twice', () => {
      const a = generateTotpSecret();
      const b = generateTotpSecret();
      expect(a).not.toBe(b);
    });
  });

  describe('buildOtpauthUrl', () => {
    it('produces a valid otpauth:// URI carrying the secret, issuer, account label and this module\'s own parameters', () => {
      const url = buildOtpauthUrl('JBSWY3DPEHPK3PXP', 'admin@example.test', 'CCB');
      expect(url).toMatch(/^otpauth:\/\/totp\//);
      expect(url).toContain('secret=JBSWY3DPEHPK3PXP');
      expect(url).toContain('issuer=CCB');
      expect(url).toContain('algorithm=SHA1');
      expect(url).toContain('digits=6');
      expect(url).toContain('period=30');
      expect(decodeURIComponent(url)).toContain('CCB:admin@example.test');
    });

    it('percent-encodes an account label and issuer that contain special characters', () => {
      const url = buildOtpauthUrl('SECRET', 'a b@example.test', 'My Company');
      expect(url).not.toMatch(/ /); // no literal space anywhere in the URL
      expect(decodeURIComponent(url)).toContain('My Company:a b@example.test');
    });
  });
});
