import { isOlderVersion } from './source-version.util';

const at = (iso: string): Date => new Date(iso);

describe('isOlderVersion — a source version is read to the millisecond', () => {
  it('is false when either version is unknown', () => {
    expect(isOlderVersion(null, at('2026-11-30T05:41:24.000Z'))).toBe(false);
    expect(isOlderVersion(at('2026-11-30T05:41:24.000Z'), null)).toBe(false);
    expect(isOlderVersion(undefined, undefined)).toBe(false);
  });

  it('is false for the same instant and for a newer one', () => {
    expect(isOlderVersion(at('2026-11-30T05:41:23.532Z'), at('2026-11-30T05:41:23.532Z'))).toBe(false);
    expect(isOlderVersion(at('2026-11-30T05:41:24.001Z'), at('2026-11-30T05:41:23.532Z'))).toBe(false);
  });

  it('compares sub-second versions exactly: a record 1 ms older than what CCB holds IS older', () => {
    expect(isOlderVersion(at('2026-11-30T05:41:23.531Z'), at('2026-11-30T05:41:23.532Z'))).toBe(true);
    expect(isOlderVersion(at('2026-11-30T05:41:23.000Z'), at('2026-11-30T05:41:23.532Z'))).toBe(true);
  });

  describe('a stored version that lies exactly on a second (a row from before the datetime(6) migration)', () => {
    const stored = at('2026-11-30T05:41:24.000Z'); // what MySQL made of 05:41:23.532 when it rounded

    it('does not call the record that produced it "older": 23.532 is inside the second that rounded up to 24.000', () => {
      expect(isOlderVersion(at('2026-11-30T05:41:23.532Z'), stored)).toBe(false);
      expect(isOlderVersion(at('2026-11-30T05:41:23.001Z'), stored)).toBe(false);
    });

    it('still calls a record from an earlier second older', () => {
      expect(isOlderVersion(at('2026-11-30T05:41:22.999Z'), stored)).toBe(true);
      expect(isOlderVersion(at('2026-11-30T05:40:00.000Z'), stored)).toBe(true);
    });
  });
});
