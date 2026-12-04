import { expectedParams, expectedSubMeterCondition, localToday, noReadingCondition } from './expected-sub-meters';

// The rule itself runs in SQL (one definition for every figure); these pin its shape. The behaviour — a replaced meter keeping its past, an in-stock or inactive meter
// not counting, a master meter never counted, a missing meter being the same set as the Reading List's Missing rows — is exercised against real MySQL data (the harness
// reported with this change), not against mocks.
describe('expected sub meters — the SQL conditions', () => {
  it('expected = has a sub meter code AND an assignment overlaps the range; the meter\'s status counts only while the assignment is open', () => {
    const sql = expectedSubMeterCondition('s');

    expect(sql).toContain('s.sub_meter_code IS NOT NULL');
    expect(sql).toContain('FROM meter_assignments ema');
    expect(sql).toContain('ema.sub_meter_id = s.id');
    expect(sql).toContain('ema.deleted_at IS NULL');
    expect(sql).toContain('ema.effective_from <= :expectedEnd');
    expect(sql).toContain('(ema.effective_to IS NULL OR ema.effective_to > :expectedStart)');
    expect(sql).toContain("(ema.effective_to IS NOT NULL OR s.status = 'active' OR :expectedEnd < :expectedToday)");
  });

  it('only sub meters are ever counted: a master meter has no assignment and is not in the condition', () => {
    expect(expectedSubMeterCondition('s')).not.toContain('master_meters');
  });

  it('a closed assignment is history — the condition never asks for the status of a meter whose assignment has ended', () => {
    // the only status test is guarded by "effective_to IS NOT NULL OR …": it applies to an OPEN assignment alone
    expect(expectedSubMeterCondition('s').match(/status/g)).toHaveLength(1);
    expect(expectedSubMeterCondition('s')).toMatch(/ema\.effective_to IS NOT NULL OR s\.status = 'active'/);
  });

  it('missing = no reading carrying the meter\'s code is dated inside the same range', () => {
    const sql = noReadingCondition('s');

    expect(sql).toContain('NOT EXISTS (SELECT 1 FROM meter_readings err');
    expect(sql).toContain('err.meter_id = s.sub_meter_code');
    expect(sql).toContain('err.reading_date BETWEEN :expectedStart AND :expectedEnd');
    expect(sql).toContain('err.deleted_at IS NULL');
  });

  it('the alias is the caller\'s, so the same condition serves every query (summary, property, community, trend, missing rows)', () => {
    expect(expectedSubMeterCondition('sm')).toContain('ema.sub_meter_id = sm.id');
    expect(noReadingCondition('sm')).toContain('err.meter_id = sm.sub_meter_code');
  });

  it("one day uses the same date for both ends of the range; today comes from the server's local calendar", () => {
    expect(expectedParams({ start: '2026-11-20', end: '2026-11-20' }, '2026-11-21')).toEqual({ expectedStart: '2026-11-20', expectedEnd: '2026-11-20', expectedToday: '2026-11-21' });
    expect(expectedParams({ start: '2026-11-01', end: '2026-11-30' }, '2026-11-21')).toEqual({ expectedStart: '2026-11-01', expectedEnd: '2026-11-30', expectedToday: '2026-11-21' });
    expect(localToday(new Date(2026, 10, 5, 23, 59))).toBe('2026-11-05');
    expect(expectedParams({ start: 'a', end: 'b' }).expectedToday).toBe(localToday());
  });
});
