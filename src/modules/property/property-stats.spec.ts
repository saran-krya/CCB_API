import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { PERMISSION_KEY } from '../../common/decorators/permission.decorator';
import { PropertyController } from './property.controller';
import { PropertyService } from './property.service';
import { PropertyType } from './entities/property.entity';

/** The Properties list's statistics cards: plain counts of the rows the list shows, and a route of the Properties module's own. */
describe('Property statistics', () => {
  const serviceWith = (rows: Array<{ propertyType: string; count: string }>) => {
    const qb = { select: jest.fn().mockReturnThis(), addSelect: jest.fn().mockReturnThis(), groupBy: jest.fn().mockReturnThis(), getRawMany: jest.fn().mockResolvedValue(rows) };
    const properties = { createQueryBuilder: jest.fn().mockReturnValue(qb) };
    return { service: new PropertyService(properties as never, {} as never, {} as never, {} as never, {} as never), qb };
  };

  it('counts every property, and each type, from one grouped query (counts arrive as strings from the driver)', async () => {
    const { service, qb } = serviceWith([
      { propertyType: PropertyType.RESIDENTIAL, count: '52' },
      { propertyType: PropertyType.COMMERCIAL, count: '9' },
      { propertyType: PropertyType.MIXED, count: '7' },
    ]);

    await expect(service.getStats()).resolves.toEqual({ totalProperties: 68, residentialProperties: 52, commercialProperties: 9, mixedProperties: 7 });
    expect(qb.groupBy).toHaveBeenCalledWith('p.propertyType');
  });

  it('is all zeros when there are no properties, and a type with none is 0 (the total still counts the others)', async () => {
    await expect(serviceWith([]).service.getStats()).resolves.toEqual({ totalProperties: 0, residentialProperties: 0, commercialProperties: 0, mixedProperties: 0 });
    await expect(serviceWith([{ propertyType: PropertyType.COMMERCIAL, count: '4' }]).service.getStats()).resolves.toEqual({
      totalProperties: 4,
      residentialProperties: 0,
      commercialProperties: 4,
      mixedProperties: 0,
    });
  });

  it('is opened by VIEW_PROPERTY alone — not by the cross-module reference-data codes the list accepts', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, PropertyController.prototype.getStats)).toEqual([ACTION_CODES.VIEW_PROPERTY]);
  });
});
