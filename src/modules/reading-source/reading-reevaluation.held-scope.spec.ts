import { DEFAULT_READING_CHECK_SETTINGS } from '../sftp/reading-checks';
import { billCoverageQueryBuilder, neutralCheckContext } from '../reading-ingestion/reading-ingestion-testspec';
import { ReadingReevaluationService } from './reading-reevaluation.service';

/**
 * A reading held UNLINKED because its meter lies outside its source's scope is released only when the scope (or the identifier) is corrected: "Reprocess" must not link it to the meter
 * while that meter is still outside the scope — and must link it as any other unlinked reading once it is inside.
 */
describe('ReadingReevaluationService — a reading held outside its source scope', () => {
  const HIERARCHY = { subMeterId: 7, unitId: 70, propertyId: 5, communityId: 2, assignments: [{ unitId: 70, effectiveFrom: '2026-01-01', effectiveTo: null }] };
  const heldReading = { id: 11, meterId: 'SMT-1', readingDate: '2026-11-18', readingValue: '1012.5000', unit: 'kWh', anomalyCode: 'VAL-016', anomalySeverity: 'medium', validationStatus: 'anomaly', approvalStatus: 'pending', subMeterId: null, unitId: null, propertyId: null, communityId: null, sourceId: 9 };

  const build = (scope: { communityIds: number[]; propertyIds: number[] } | null, reading: Record<string, unknown> = heldReading) => {
    const statements: string[] = [];
    const manager = {
      find: jest.fn(async () => []),
      query: jest.fn(async (sql: string) => {
        statements.push(sql);
        if (/FROM meter_readings WHERE id IN/.test(sql)) return [reading];
        if (/^\s*UPDATE meter_readings/.test(sql)) return { affectedRows: 1 };
        return [];
      }),
      getRepository: jest.fn(() => ({ insert: jest.fn(async () => undefined) })),
      createQueryBuilder: jest.fn(() => billCoverageQueryBuilder()),
    };
    const sources = { find: jest.fn(async () => [{ id: 9, mapping: { meterKey: { strategy: 'sub_meter_code' } }, expectation: scope ? { type: 'none', ...scope } : null }]) };
    const keys = { resolve: jest.fn() };
    const hierarchy = { resolveBatch: jest.fn(async (ids: string[]) => new Map(ids.filter((id) => id === 'SMT-1').map((id) => [id, HIERARCHY]))) };
    const checks = { loadSettings: jest.fn().mockResolvedValue(DEFAULT_READING_CHECK_SETTINGS), loadHistories: jest.fn().mockResolvedValue(new Map()), ...neutralCheckContext() };
    const audit = { record: jest.fn().mockResolvedValue(undefined) };
    const service = new ReadingReevaluationService({} as never, keys as never, hierarchy as never, checks as never, audit as never, sources as never);
    return { service, manager: manager as never, statements, audit };
  };
  const options = { reason: 'The scope was corrected', relink: true };

  it('leaves it held while its meter is still outside the scope: nothing is linked, nothing is written, and it says why', async () => {
    const { service, manager, statements, audit } = build({ communityIds: [99], propertyIds: [] });
    const [outcome] = await service.reevaluateInside(manager, [11], options);

    expect(outcome).toMatchObject({ readingId: 11, action: 'skipped', after: { subMeterId: null, unitId: null, approvalStatus: 'pending' } });
    expect(outcome.message).toMatch(/Still outside the communities and properties of its source/);
    expect(statements.some((sql) => /^\s*UPDATE meter_readings/.test(sql))).toBe(false);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('links it once the scope reaches the meter\'s community — or its property', async () => {
    for (const scope of [{ communityIds: [2], propertyIds: [] as number[] }, { communityIds: [], propertyIds: [5] }]) {
      const { service, manager, statements } = build(scope);
      const [outcome] = await service.reevaluateInside(manager, [11], options);
      expect(outcome).toMatchObject({ action: 'relinked', after: { subMeterId: 7, unitId: 70 } });
      expect(statements.some((sql) => /^\s*UPDATE meter_readings/.test(sql))).toBe(true);
    }
  });

  it('links it when the source has no scope at all (the held reading was held for a scope that has since been removed)', async () => {
    const { service, manager } = build(null);
    const [outcome] = await service.reevaluateInside(manager, [11], options);
    expect(outcome).toMatchObject({ action: 'relinked', after: { subMeterId: 7 } });
  });

  it('does not touch a reading that is ALREADY linked (one flagged by an older release): the scope only decides what may be linked', async () => {
    const { service, manager } = build({ communityIds: [99], propertyIds: [] }, { ...heldReading, subMeterId: 7, unitId: 70, propertyId: 5, communityId: 2 });
    const [outcome] = await service.reevaluateInside(manager, [11], { ...options, relink: false });
    expect(outcome.action).not.toBe('skipped');
  });
});
