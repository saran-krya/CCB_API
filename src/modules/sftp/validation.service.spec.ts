import { AnomalySeverity, ValidationService } from './validation.service';

// Row-level rules of the daily-reading import. The point of these cases is the ROW-level contract: every defect that the
// database would reject (non-numeric, out-of-range, bad date, over-long id) is reported as a named rule + severity so the
// ingestion can store the row as an anomaly instead of letting MySQL abort the whole file.
describe('ValidationService.validateRows', () => {
  const service = new ValidationService();
  const good = { meter_id: 'SMT-1', reading_date: '2026-11-01', reading_value: '1000.5', unit: '101' };

  const only = async (patch: Record<string, string>) => (await service.validateRows([{ ...good, ...patch }])).errors;

  it('accepts a clean row', async () => {
    const result = await service.validateRows([good]);
    expect(result).toMatchObject({ valid: true, totalRows: 1, validRows: 1, invalidRows: 0, errors: [] });
  });

  it.each([
    ['meter_id', { meter_id: '' }, 'REQUIRED', AnomalySeverity.CRITICAL],
    ['meter_id', { meter_id: 'x'.repeat(101) }, 'TOO_LONG', AnomalySeverity.CRITICAL],
    ['reading_date', { reading_date: '' }, 'REQUIRED', AnomalySeverity.LOW],
    ['reading_date', { reading_date: '2026-13-40' }, 'BAD_DATE', AnomalySeverity.LOW],
    ['reading_date', { reading_date: '9/28/2026' }, 'BAD_DATE', AnomalySeverity.LOW],
    ['reading_value', { reading_value: '' }, 'REQUIRED', AnomalySeverity.HIGH],
    ['reading_value', { reading_value: 'N/A' }, 'NOT_NUMERIC', AnomalySeverity.HIGH],
    ['reading_value', { reading_value: '12,5' }, 'NOT_NUMERIC', AnomalySeverity.HIGH],
    ['reading_value', { reading_value: 'Infinity' }, 'NOT_NUMERIC', AnomalySeverity.HIGH],
    ['reading_value', { reading_value: '1e30' }, 'OUT_OF_RANGE', AnomalySeverity.HIGH],
    ['reading_value', { reading_value: '-5' }, 'NEGATIVE', AnomalySeverity.MEDIUM],
    ['unit', { unit: '' }, 'REQUIRED', AnomalySeverity.LOW],
  ] as const)('flags %s: %j as %s (%s)', async (field, patch, rule, severity) => {
    const errors = await only(patch as Record<string, string>);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ row: 1, field, rule, severity });
  });

  it('counts each defective row once, at its worst severity', async () => {
    const result = await service.validateRows([good, { ...good, reading_value: 'abc', unit: '' }, { ...good, meter_id: '' }]);
    expect(result.totalRows).toBe(3);
    expect(result.invalidRows).toBe(2);
    expect(result.validRows).toBe(1);
    expect(result.severityCounts).toEqual({ critical: 1, high: 1, medium: 0, low: 0 });
    expect([...service.getWorstErrorPerRow(result.errors).entries()].map(([row, e]) => [row, e.rule])).toEqual([[2, 'NOT_NUMERIC'], [3, 'REQUIRED']]);
  });
});
