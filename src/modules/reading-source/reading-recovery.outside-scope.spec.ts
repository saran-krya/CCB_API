import { ReadingRecoveryService } from './reading-recovery.service';

/**
 * The readings a source holds back for being outside its scope are unlinked readings with a reason of their own — "outside_scope", told apart from "unknown_meter" — so the list, its filter
 * and the count on the dashboard can say why, and a person can reprocess just those once the scope is corrected.
 */
describe('ReadingRecoveryService — unlinked readings held outside a source scope', () => {
  const build = (rows: Array<Record<string, unknown>> = []) => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const dataSource = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (/COUNT\(\*\) AS n/.test(sql) && !/GROUP BY/.test(sql)) return [{ n: rows.length }];
        return rows;
      }),
    };
    const service = new ReadingRecoveryService(dataSource as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    return { service, calls };
  };

  it('names a reading with no meter whose finding is the scope one "outside_scope", before "unknown_meter" (a held reading is not an unknown meter)', async () => {
    const { service, calls } = build();
    await service.listOrphans({ page: 1, limit: 20 } as never);
    const sql = calls.map((c) => c.sql).join('\n');
    expect(sql).toMatch(/CASE WHEN r\.sub_meter_id IS NULL AND r\.anomaly_code = 'VAL-016' THEN 'outside_scope' WHEN r\.sub_meter_id IS NULL THEN 'unknown_meter'/);
  });

  it('filters the list by that reason', async () => {
    const { service, calls } = build();
    await service.listOrphans({ page: 1, limit: 20, reason: 'outside_scope' } as never);
    const filtered = calls.find((c) => /= \?/.test(c.sql) && c.params.includes('outside_scope'));
    expect(filtered).toBeDefined();
    expect(filtered?.sql).toMatch(/'outside_scope'.*= \?|= \?/);
  });

  it('counts them under their own reason', async () => {
    const { service } = build([
      { reason: 'outside_scope', n: 4 },
      { reason: 'unknown_meter', n: 2 },
    ]);
    const summary = await service.orphanSummary();
    expect(summary.byReason).toEqual({ outside_scope: 4, unknown_meter: 2 });
    expect(summary.total).toBe(6);
  });
});
