import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { PERMISSION_KEY } from '../../common/decorators/permission.decorator';
import { OccupancyStatus } from './entities/unit.entity';
import { UnitController } from './unit.controller';
import { UnitService } from './unit.service';

/** The Units list's statistics cards: plain counts of the rows the list shows, and a route of the Units module's own. */
describe('Unit statistics', () => {
  const serviceWith = (row: { total: string; occupied: string | null; vacant: string | null; unknown?: string | null } | undefined) => {
    const qb = {
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      setParameters: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue(row),
    };
    const units = { createQueryBuilder: jest.fn().mockReturnValue(qb) };
    return { service: new UnitService(units as never, {} as never, {} as never, {} as never, {} as never, {} as never), qb };
  };

  it('counts every unit, and the occupied, vacant and unknown ones, from one query with the statuses as bound parameters', async () => {
    const { service, qb } = serviceWith({ total: '1828', occupied: '1368', vacant: '300', unknown: '160' });

    await expect(service.getStats()).resolves.toEqual({ totalUnits: 1828, occupiedUnits: 1368, vacantUnits: 300, unknownUnits: 160 });
    expect(qb.setParameters).toHaveBeenCalledWith({ occupied: OccupancyStatus.OCCUPIED, vacant: OccupancyStatus.VACANT, unknown: OccupancyStatus.UNKNOWN });
  });

  it('is all zeros when there are no units (SUM over no rows is NULL)', async () => {
    await expect(serviceWith({ total: '0', occupied: null, vacant: null, unknown: null }).service.getStats()).resolves.toEqual({ totalUnits: 0, occupiedUnits: 0, vacantUnits: 0, unknownUnits: 0 });
    await expect(serviceWith(undefined).service.getStats()).resolves.toEqual({ totalUnits: 0, occupiedUnits: 0, vacantUnits: 0, unknownUnits: 0 });
  });

  it('is opened by VIEW_UNIT alone — not by the cross-module reference-data codes the list accepts', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, UnitController.prototype.getStats)).toEqual([ACTION_CODES.VIEW_UNIT]);
  });
});
