import { decryptSecret, encryptSecret, isEncryptionKeyConfigured } from './encryption.util';

const KEY = Buffer.alloc(32, 7).toString('base64'); // a well-formed, deterministic 256-bit key for the suite
const env = (overrides: Record<string, string | undefined> = {}) => ({ ENCRYPTION_KEY: KEY, ...overrides });

describe('encryption.util — AES-256-GCM at-rest encryption for a secret that must be read back (an MFA seed)', () => {
  it('round-trips a secret', () => {
    const encoded = encryptSecret('JBSWY3DPEHPK3PXP', env());
    expect(decryptSecret(encoded, env())).toBe('JBSWY3DPEHPK3PXP');
  });

  it('never stores the plaintext inside the encoded value', () => {
    const encoded = encryptSecret('JBSWY3DPEHPK3PXP', env());
    expect(encoded).not.toContain('JBSWY3DPEHPK3PXP');
  });

  it('two encryptions of the SAME plaintext produce DIFFERENT ciphertext (a fresh random IV each time)', () => {
    const a = encryptSecret('same-secret', env());
    const b = encryptSecret('same-secret', env());
    expect(a).not.toBe(b);
    expect(decryptSecret(a, env())).toBe('same-secret');
    expect(decryptSecret(b, env())).toBe('same-secret');
  });

  it('refuses to decrypt with the WRONG key (the auth tag fails) rather than returning garbage', () => {
    const encoded = encryptSecret('top-secret', env());
    const wrongKey = Buffer.alloc(32, 9).toString('base64');
    expect(() => decryptSecret(encoded, env({ ENCRYPTION_KEY: wrongKey }))).toThrow();
  });

  it('refuses a single flipped byte of ciphertext rather than returning corrupted data silently', () => {
    const encoded = encryptSecret('top-secret', env());
    const [iv, tag, data] = encoded.split('.');
    const bytes = Buffer.from(data, 'base64');
    bytes[0] ^= 0xff;
    const tampered = [iv, tag, bytes.toString('base64')].join('.');
    expect(() => decryptSecret(tampered, env())).toThrow();
  });

  it('refuses a malformed encoded value', () => {
    expect(() => decryptSecret('not-three-parts', env())).toThrow(/malformed/i);
  });

  describe('ENCRYPTION_KEY configuration', () => {
    it('is reported as configured only when present and exactly 32 bytes after base64 decoding', () => {
      expect(isEncryptionKeyConfigured(env())).toBe(true);
      expect(isEncryptionKeyConfigured({})).toBe(false);
      expect(isEncryptionKeyConfigured({ ENCRYPTION_KEY: '   ' })).toBe(false);
      expect(isEncryptionKeyConfigured({ ENCRYPTION_KEY: Buffer.alloc(16, 1).toString('base64') })).toBe(false); // wrong length (128-bit)
    });

    it('throws a clear, actionable error when ENCRYPTION_KEY is missing — never a raw crypto error', () => {
      expect(() => encryptSecret('x', {})).toThrow(/ENCRYPTION_KEY is not set/);
    });

    it('throws a clear error when ENCRYPTION_KEY is the wrong length', () => {
      expect(() => encryptSecret('x', { ENCRYPTION_KEY: Buffer.alloc(16, 1).toString('base64') })).toThrow(/must decode to exactly 32 bytes/);
    });
  });
});
