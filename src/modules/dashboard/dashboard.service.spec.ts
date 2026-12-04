import { monthRange } from './dashboard-month.util';
import { PIPELINE_STAGE } from './dashboard.constants';
import { DashboardService } from './dashboard.service';

// DashboardService against stubbed repositories: the estate figures are counts (optionally of one community), the invoice figures come from the month's issued bills, and
// what cannot be known yet (payments, readiness stages, consumption) is 0 — never an estimate.
describe('monthRange', () => {
  it('spans the first to the last day of the month, leap years included', () => {
    expect(monthRange('2026-05')).toEqual({ from: '2026-05-01', to: '2026-05-31' });
    expect(monthRange('2026-02')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(monthRange('2028-02')).toEqual({ from: '2028-02-01', to: '2028-02-29' });
    expect(monthRange('2026-12')).toEqual({ from: '2026-12-01', to: '2026-12-31' });
  });
});

describe('DashboardService', () => {
  const NOW = new Date('2026-05-20T06:00:00.000Z');

  type BillQb = Record<'innerJoin' | 'andWhere' | 'select' | 'addSelect' | 'groupBy' | 'getCount' | 'getRawMany', jest.Mock> & { conditions: string[]; params: Record<string, unknown>[] };

  let communities: { count: jest.Mock; find: jest.Mock };
  let properties: { count: jest.Mock };
  let units: { count: jest.Mock };
  let bills: { createQueryBuilder: jest.Mock };
  let billQbs: BillQb[];
  let rawRows: Array<{ communityId: string; invoices: string; amount: string | null }>;
  let service: DashboardService;

  /** A stand-in for `bills.createQueryBuilder('b')`: it records the conditions chained on it and answers getCount by them, like the real table would. */
  const newBillQb = (): BillQb => {
    const qb = { conditions: [] as string[], params: [] as Record<string, unknown>[] } as BillQb;
    qb.innerJoin = jest.fn(() => qb);
    qb.andWhere = jest.fn((sql: string, params?: Record<string, unknown>) => {
      qb.conditions.push(sql);
      if (params) qb.params.push(params);
      return qb;
    });
    qb.select = jest.fn(() => qb);
    qb.addSelect = jest.fn(() => qb);
    qb.groupBy = jest.fn(() => qb);
    qb.getCount = jest.fn(async () => (qb.conditions.some((sql) => sql.includes('b.billDueDate < :today')) ? 4 : 9));
    qb.getRawMany = jest.fn(async () => rawRows);
    return qb;
  };

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
    rawRows = [];
    billQbs = [];
    communities = {
      count: jest.fn(async () => 8),
      find: jest.fn(async (options: { where: { id?: number } }) => {
        const all = [
          { id: 1, name: 'Crest' },
          { id: 2, name: 'Grand' },
        ];
        return options.where.id ? all.filter((community) => community.id === options.where.id) : all;
      }),
    };
    properties = { count: jest.fn(async () => 68) };
    units = { count: jest.fn(async () => 5) };
    bills = {
      createQueryBuilder: jest.fn(() => {
        const qb = newBillQb();
        billQbs.push(qb);
        return qb;
      }),
    };
    service = new DashboardService(communities as never, properties as never, units as never, bills as never);
  });

  afterEach(() => jest.useRealTimers());

  it('counts the whole estate and reads the invoices from the month\'s issued bills', async () => {
    units.count.mockResolvedValueOnce(1368).mockResolvedValueOnce(300).mockResolvedValueOnce(160); // occupied, vacant, unknown

    const stats = await service.getStats({ month: '2026-05' });

    expect(stats).toEqual({
      totalCommunities: 8,
      totalProperties: 68,
      totalUnits: 1828, // occupied + vacant + unknown: a unit nobody has confirmed is counted, never guessed to be vacant
      occupiedUnits: 1368,
      vacantUnits: 300,
      unknownUnits: 160,
      paidInvoices: 0, // nothing can be paid yet: there is no Payments module
      unpaidInvoices: 9, // every issued bill of the month
      overdueBills: 4, // the issued ones past their due date
    });
    expect(communities.count).toHaveBeenCalledWith({ where: {} });
    expect(properties.count).toHaveBeenCalledWith({ where: {} });

    // Two bill queries — unpaid and overdue — both of the month's cycle and both of issued bills; only the overdue one compares the due date, with today.
    expect(billQbs).toHaveLength(2);
    for (const qb of billQbs) {
      expect(qb.conditions).toContain('b.billingPeriodEnd BETWEEN :from AND :to');
      expect(qb.params).toContainEqual({ from: '2026-05-01', to: '2026-05-31' });
      expect(qb.params).toContainEqual({ status: 'issued' });
      expect(qb.conditions).not.toContain('c.id = :communityId');
    }
    const overdue = billQbs.find((qb) => qb.conditions.includes('b.billDueDate < :today'));
    expect(overdue?.params).toContainEqual({ today: '2026-05-20' });
  });

  it('limits every figure to one community when one is asked for', async () => {
    await service.getStats({ month: '2026-05', communityId: 3 });

    expect(communities.count).toHaveBeenCalledWith({ where: { id: 3 } });
    expect(properties.count).toHaveBeenCalledWith({ where: { community: { id: 3 } } });
    expect(units.count).toHaveBeenCalledWith({ where: { property: { community: { id: 3 } }, occupancyStatus: 'occupied' } });
    expect(units.count).toHaveBeenCalledWith({ where: { property: { community: { id: 3 } }, occupancyStatus: 'vacant' } });
    expect(units.count).toHaveBeenCalledWith({ where: { property: { community: { id: 3 } }, occupancyStatus: 'unknown' } });
    for (const qb of billQbs) {
      expect(qb.conditions).toContain('c.id = :communityId');
      expect(qb.params).toContainEqual({ communityId: 3 });
    }
  });

  it('takes the bills of every month when no month is given', async () => {
    await service.getStats({});
    for (const qb of billQbs) expect(qb.conditions).not.toContain('b.billingPeriodEnd BETWEEN :from AND :to');
  });

  it('splits the units into residential and commercial, occupied, vacant and unknown', async () => {
    units.count.mockResolvedValueOnce(1334).mockResolvedValueOnce(400).mockResolvedValueOnce(43).mockResolvedValueOnce(34).mockResolvedValueOnce(10).mockResolvedValueOnce(7);

    const occupancy = await service.getUnitOccupancy({});

    expect(occupancy).toEqual({ residential: { occupied: 1334, vacant: 400, unknown: 43 }, commercial: { occupied: 34, vacant: 10, unknown: 7 } });
  });

  it('lists the communities for the consumption chart with 0 — consumption is not computed yet', async () => {
    const consumption = await service.getConsumption({ month: '2026-05', communityId: 2 });

    expect(consumption).toEqual({ month: '2026-05', communities: [{ communityId: 2, community: 'Grand', residential: 0, commercial: 0 }] });
  });

  it('puts the issued bills in the billed-unpaid stage, by community and in total, and nothing in the stages it cannot know', async () => {
    rawRows = [{ communityId: '1', invoices: '3', amount: '1200.50' }];

    const pipeline = await service.getBillingPipeline({ month: '2026-05' });

    expect(pipeline.month).toBe('2026-05');
    expect(pipeline.communities).toEqual([
      { communityId: 1, community: 'Crest', billedPaid: 0, billedUnpaid: 1200.5, readyToBill: 0, onHold: 0 },
      { communityId: 2, community: 'Grand', billedPaid: 0, billedUnpaid: 0, readyToBill: 0, onHold: 0 },
    ]);
    expect(pipeline.stages.map((stage) => stage.stage)).toEqual([PIPELINE_STAGE.BILLED_PAID, PIPELINE_STAGE.BILLED_UNPAID, PIPELINE_STAGE.READY_TO_BILL, PIPELINE_STAGE.ON_HOLD]);
    expect(pipeline.stages).toEqual([
      { stage: 'billedPaid', invoices: 0, amount: 0 },
      { stage: 'billedUnpaid', invoices: 3, amount: 1200.5 },
      { stage: 'readyToBill', invoices: 0, amount: 0 },
      { stage: 'onHold', invoices: 0, amount: 0 },
    ]);
  });

  it('lists the communities for the filter, by name', async () => {
    expect(await service.getCommunityOptions()).toEqual({
      communities: [
        { id: 1, name: 'Crest' },
        { id: 2, name: 'Grand' },
      ],
    });
  });
});
