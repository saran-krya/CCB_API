import { ReadingRiskLevel } from './entities/meter-reading.entity';
import { approvalTierOf, assessRisk, DEFAULT_READING_RISK_SETTINGS, MEDIUM_RISK_MIN_SCORE, riskLevelOf, riskScore, riskSettingsFrom } from './reading-risk';

describe('riskScore — the worst finding plus a third of the rest, never above 100', () => {
  it('is 0 for a reading with no finding and the finding\'s own points for one', () => {
    expect(riskScore([])).toBe(0);
    expect(riskScore([{ points: 40, blocking: false }])).toBe(40);
  });

  it('adds a third of everything but the worst, rounded down, whatever the order', () => {
    expect(riskScore([{ points: 30, blocking: false }, { points: 70, blocking: true }])).toBe(80); // 70 + floor(30 / 3)
    expect(riskScore([{ points: 40, blocking: false }, { points: 40, blocking: false }, { points: 40, blocking: false }])).toBe(66); // 40 + floor(80 / 3)
  });

  it('never exceeds 100', () => {
    expect(riskScore([{ points: 90, blocking: true }, { points: 85, blocking: true }, { points: 80, blocking: true }, { points: 70, blocking: true }])).toBe(100);
  });
});

describe('riskLevelOf — low below 30, medium to 69, high from 70, critical from 90', () => {
  it.each([
    [0, ReadingRiskLevel.LOW],
    [MEDIUM_RISK_MIN_SCORE - 1, ReadingRiskLevel.LOW],
    [MEDIUM_RISK_MIN_SCORE, ReadingRiskLevel.MEDIUM],
    [69, ReadingRiskLevel.MEDIUM],
    [70, ReadingRiskLevel.HIGH],
    [89, ReadingRiskLevel.HIGH],
    [90, ReadingRiskLevel.CRITICAL],
    [100, ReadingRiskLevel.CRITICAL],
  ])('a score of %i is %s', (score, level) => {
    expect(riskLevelOf(score)).toBe(level);
  });

  it('follows the thresholds an administrator configured', () => {
    const strict = { ...DEFAULT_READING_RISK_SETTINGS, highMinScore: 50, criticalMinScore: 60 };
    expect(riskLevelOf(55, strict)).toBe(ReadingRiskLevel.HIGH);
    expect(riskLevelOf(60, strict)).toBe(ReadingRiskLevel.CRITICAL);
  });
});

describe('assessRisk — when the system may approve a reading itself', () => {
  it('approves a reading with no finding', () => {
    expect(assessRisk([])).toEqual({ score: 0, level: ReadingRiskLevel.LOW, autoApprove: true });
  });

  it('by default approves nothing that has any finding (the maximum risk it may take on is 0)', () => {
    expect(assessRisk([{ points: 10, blocking: false }]).autoApprove).toBe(false);
  });

  it('may approve a low-risk, non-blocking finding when the administrator raised the limit — but NEVER a blocking one, whatever its score', () => {
    const lenient = { ...DEFAULT_READING_RISK_SETTINGS, autoApproveMaxScore: 30 };
    expect(assessRisk([{ points: 20, blocking: false }], lenient).autoApprove).toBe(true);
    expect(assessRisk([{ points: 31, blocking: false }], lenient).autoApprove).toBe(false);
    expect(assessRisk([{ points: 10, blocking: true }], lenient).autoApprove).toBe(false);
  });
});

describe('approvalTierOf — who may approve', () => {
  it('a HIGH or CRITICAL reading needs the senior permission and a note; everything else any reviewer who may approve readings', () => {
    expect(approvalTierOf(ReadingRiskLevel.HIGH)).toBe('senior');
    expect(approvalTierOf(ReadingRiskLevel.CRITICAL)).toBe('senior');
    expect(approvalTierOf(ReadingRiskLevel.MEDIUM)).toBe('standard');
    expect(approvalTierOf(ReadingRiskLevel.LOW)).toBe('standard');
    expect(approvalTierOf(null)).toBe('standard');
    expect(approvalTierOf(undefined)).toBe('standard');
  });
});

describe('riskSettingsFrom — the attributes, clamped to something safe', () => {
  it('uses the defaults for nothing, text that is not a number, or an out-of-range value', () => {
    expect(riskSettingsFrom({})).toEqual(DEFAULT_READING_RISK_SETTINGS);
    expect(riskSettingsFrom({ autoApprove: 'abc', high: '', critical: null })).toEqual(DEFAULT_READING_RISK_SETTINGS);
  });

  it('reads valid values and never lets the critical level sit below the high one', () => {
    const s = riskSettingsFrom({ autoApprove: '10', high: '60', critical: '95' });
    expect(s).toEqual({ autoApproveMaxScore: 10, highMinScore: 60, criticalMinScore: 95 });
    const inverted = riskSettingsFrom({ high: '80', critical: '50' });
    expect(inverted.criticalMinScore).toBeGreaterThanOrEqual(inverted.highMinScore);
  });
});
