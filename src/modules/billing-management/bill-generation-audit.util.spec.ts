import {
  MAX_AUDITED_FAILURES,
  MAX_AUDITED_REASON_LENGTH,
  MAX_AUDIT_VALUE_BYTES,
  generationAuditValue,
  parseGenerationAudit,
} from './bill-generation-audit.util';

const numbers = new Map([[1, 'A-01'], [2, 'A-02']]);

describe('generationAuditValue — what a generation run writes to the audit trail', () => {
  it('keeps the exact counts and every failed unit with its number and reason', () => {
    const value = generationAuditValue({
      trigger: 'approval',
      generatedCount: 22,
      failed: [{ unitId: 1, reason: 'meter A7 was taken off the unit but its final reading was not recorded' }, { unitId: 2, reason: 'No active tariff resolves for unit 2' }],
      skippedAlreadyBilled: 0,
      unitNumbers: numbers,
    });
    expect(value).toEqual({
      trigger: 'approval',
      generatedCount: 22,
      failedCount: 2,
      skippedAlreadyBilled: 0,
      failed: [
        { unitId: 1, unitNumber: 'A-01', reason: 'meter A7 was taken off the unit but its final reading was not recorded' },
        { unitId: 2, unitNumber: 'A-02', reason: 'No active tariff resolves for unit 2' },
      ],
    });
    expect(value.failedTruncated).toBeUndefined();
  });

  it('a unit whose number is unknown is still listed (number null)', () => {
    expect(generationAuditValue({ trigger: 'generate_missing', generatedCount: 0, failed: [{ unitId: 9, reason: 'x' }], skippedAlreadyBilled: 3, unitNumbers: numbers }).failed[0]).toEqual({
      unitId: 9,
      unitNumber: null,
      reason: 'x',
    });
  });

  it('a run with no failure carries an empty list', () => {
    expect(generationAuditValue({ trigger: 'approval', generatedCount: 24, failed: [], skippedAlreadyBilled: 0, unitNumbers: numbers })).toMatchObject({ failedCount: 0, failed: [] });
  });

  it('cuts a very long reason, and lists at most MAX_AUDITED_FAILURES units while the count stays exact', () => {
    const failed = Array.from({ length: 150 }, (_, i) => ({ unitId: i + 1, reason: 'r'.repeat(5000) }));
    const value = generationAuditValue({ trigger: 'approval', generatedCount: 0, failed, skippedAlreadyBilled: 0, unitNumbers: numbers });
    expect(value.failedCount).toBe(150);
    expect(value.failed.length).toBeLessThanOrEqual(MAX_AUDITED_FAILURES);
    expect(value.failed.every((f) => f.reason.length <= MAX_AUDITED_REASON_LENGTH)).toBe(true);
    expect(value.failedTruncated).toBe(true);
  });

  it('whatever the reasons look like, the stored value fits the column (multi-byte reasons included)', () => {
    const failed = Array.from({ length: 100 }, (_, i) => ({ unitId: i + 1, reason: 'é—'.repeat(300) }));
    const value = generationAuditValue({ trigger: 'approval', generatedCount: 0, failed, skippedAlreadyBilled: 0, unitNumbers: new Map() });
    expect(Buffer.byteLength(JSON.stringify(value), 'utf8')).toBeLessThanOrEqual(MAX_AUDIT_VALUE_BYTES);
    expect(Buffer.byteLength(JSON.stringify(value), 'utf8')).toBeLessThan(65_535);
    expect(value.failedTruncated).toBe(true); // 100 such reasons do not fit, so the list was shortened and says so
    expect(value.failedCount).toBe(100);
  });
});

describe('parseGenerationAudit — reading the entry back', () => {
  it('round-trips what generationAuditValue wrote', () => {
    const written = generationAuditValue({ trigger: 'generate_missing', generatedCount: 1, failed: [{ unitId: 2, reason: 'No active tariff resolves for unit 2' }], skippedAlreadyBilled: 5, unitNumbers: numbers });
    expect(parseGenerationAudit(JSON.stringify(written))).toEqual(written);
  });

  it('an old entry with counts only (written before the list existed) reads as "no failed list"', () => {
    expect(parseGenerationAudit(JSON.stringify({ generatedCount: 22, failedCount: 2, skippedAlreadyBilled: 0 }))).toEqual({
      trigger: 'approval',
      generatedCount: 22,
      failedCount: 2,
      skippedAlreadyBilled: 0,
      failed: [],
    });
  });

  it.each([null, undefined, '', 'not json', '[]', '"text"', JSON.stringify({ unrelated: true }), JSON.stringify({ generatedCount: 'x', failedCount: 1 })])('is null for %p', (raw) => {
    expect(parseGenerationAudit(raw as string | null | undefined)).toBeNull();
  });

  it('drops malformed failure entries instead of trusting them', () => {
    const parsed = parseGenerationAudit(JSON.stringify({ generatedCount: 1, failedCount: 3, failed: [{ unitId: 1, reason: 'ok' }, { unitId: 'x', reason: 'bad' }, null, { unitId: 2 }] }));
    expect(parsed?.failed).toEqual([{ unitId: 1, unitNumber: null, reason: 'ok' }]);
  });
});
