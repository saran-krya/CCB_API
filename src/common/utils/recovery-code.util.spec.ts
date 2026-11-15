import { generateRecoveryCode, normalizeRecoveryCode } from './recovery-code.util';

describe('recovery-code.util', () => {
  it('generates a code in the GGGG-GGGG-GGGG shape, from the unambiguous alphabet only (no 0/O/1/I/L)', () => {
    const code = generateRecoveryCode();
    expect(code).toMatch(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/);
  });

  it('never generates the same code twice in a reasonable sample', () => {
    const codes = new Set(Array.from({ length: 200 }, () => generateRecoveryCode()));
    expect(codes.size).toBe(200);
  });

  describe('normalizeRecoveryCode', () => {
    it('is case-insensitive and ignores the hyphens', () => {
      expect(normalizeRecoveryCode('7F3K-9XQP-2MN4')).toBe('7F3K9XQP2MN4');
      expect(normalizeRecoveryCode('7f3k9xqp2mn4')).toBe('7F3K9XQP2MN4');
      expect(normalizeRecoveryCode('  7f3k-9xqp-2mn4  ')).toBe('7F3K9XQP2MN4');
    });

    it('strips anything that is not alphanumeric', () => {
      expect(normalizeRecoveryCode('7F3K 9XQP_2MN4!')).toBe('7F3K9XQP2MN4');
    });
  });
});
