import { Bill } from '../billing-management/entities/bill.entity';
import { BillCoverage, findBilledReadings, loadBillsCovering, matchBilledReadings } from './meter-reading-billing';

const bill = (over: Partial<BillCoverage> = {}): BillCoverage => ({
  billId: 9, billReference: 'BILL-0009', billStatus: 'issued', unitId: 5, periodStart: '2026-09-01', periodEnd: '2026-09-30', ...over,
});

describe('matchBilledReadings — which readings a generated bill covers', () => {
  it('a reading belongs to a bill when its unit AND its date fall inside the bill (both ends of the period included)', () => {
    const map = matchBilledReadings(
      [
        { id: 1, unitId: 5, readingDate: '2026-09-01' },
        { id: 2, unitId: 5, readingDate: '2026-09-30' },
        { id: 3, unitId: 5, readingDate: '2026-09-15' },
      ],
      [bill()],
    );

    expect([...map.keys()].sort()).toEqual([1, 2, 3]);
    expect(map.get(1)).toEqual({ billId: 9, billReference: 'BILL-0009', billStatus: 'issued', periodStart: '2026-09-01', periodEnd: '2026-09-30' });
  });

  it('a reading just outside the period, or on another unit, is not billed', () => {
    const map = matchBilledReadings(
      [
        { id: 1, unitId: 5, readingDate: '2026-08-31' },
        { id: 2, unitId: 5, readingDate: '2026-10-01' },
        { id: 3, unitId: 6, readingDate: '2026-09-15' },
      ],
      [bill()],
    );

    expect(map.size).toBe(0);
  });

  it('a reading linked to no unit can never be billed', () => {
    expect(matchBilledReadings([{ id: 1, unitId: null, readingDate: '2026-09-15' }], [bill()]).size).toBe(0);
  });

  it('when two bills cover a reading the earlier period is reported (a stable answer)', () => {
    const map = matchBilledReadings(
      [{ id: 1, unitId: 5, readingDate: '2026-09-15' }],
      [bill({ billId: 12, periodStart: '2026-09-10', periodEnd: '2026-09-20', billReference: 'BILL-0012' }), bill()],
    );

    expect(map.get(1)?.billReference).toBe('BILL-0009');
  });
});

describe('loadBillsCovering / findBilledReadings', () => {
  const makeManager = (rows: unknown[]) => {
    const calls: Array<[string, unknown[]]> = [];
    const proxy: Record<string, unknown> = new Proxy(
      {},
      { get: (_t, prop: string) => (prop === 'getRawMany' ? async () => rows : (...args: unknown[]) => { calls.push([prop, args]); return proxy; }) },
    );
    const manager = { createQueryBuilder: jest.fn(() => proxy) };
    return { manager, calls };
  };

  it('asks the bills of the readings\' units, never a cancelled bill, within the readings\' date range', async () => {
    const { manager, calls } = makeManager([{ billId: '9', billReference: 'BILL-0009', billStatus: 'issued', unitId: '5', periodStart: '2026-09-01', periodEnd: '2026-09-30' }]);

    const bills = await loadBillsCovering(manager as never, [
      { id: 1, unitId: 5, readingDate: '2026-09-20' },
      { id: 2, unitId: 5, readingDate: '2026-09-02' },
      { id: 3, unitId: null, readingDate: '2026-01-01' },
    ]);

    expect(manager.createQueryBuilder).toHaveBeenCalledWith(Bill, 'b');
    expect(bills).toEqual([bill()]); // ids and dates come back typed
    const where = calls.filter(([m]) => m === 'where' || m === 'andWhere');
    expect(where).toContainEqual(['where', ['b.unit_id IN (:...unitIds)', { unitIds: [5] }]]);
    expect(where).toContainEqual(['andWhere', ['b.status <> :cancelled', { cancelled: 'cancelled' }]]);
    expect(where).toContainEqual(['andWhere', ['b.billing_period_start <= :lastDate', { lastDate: '2026-09-20' }]]);
    expect(where).toContainEqual(['andWhere', ['b.billing_period_end >= :firstDate', { firstDate: '2026-09-02' }]]);
  });

  it('does not touch the bills table when no reading is linked to a unit', async () => {
    const { manager } = makeManager([]);

    expect(await findBilledReadings(manager as never, [{ id: 1, unitId: null, readingDate: '2026-09-20' }])).toEqual(new Map());
    expect(manager.createQueryBuilder).not.toHaveBeenCalled();
  });
});
