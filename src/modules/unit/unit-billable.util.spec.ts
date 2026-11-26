import { ObjectLiteral, SelectQueryBuilder } from 'typeorm';
import { UnitStatus } from './entities/unit.entity';
import { whereUnitIsBillable } from './unit-billable.util';

/** The one definition of a billable unit, tested on its own: the services that use it stub the whole query builder and never exercise its SQL. */
describe('whereUnitIsBillable', () => {
  const fakeQb = () => ({ andWhere: jest.fn().mockReturnThis() }) as unknown as SelectQueryBuilder<ObjectLiteral>;

  it('keeps only units whose own status is ACTIVE, on the alias it is given', () => {
    const qb = fakeQb();
    const result = whereUnitIsBillable(qb, 'u');
    expect(qb.andWhere).toHaveBeenCalledWith('u.unit_status = :billableUnitStatus', { billableUnitStatus: UnitStatus.ACTIVE });
    expect(result).toBe(qb);
  });

  it('is not hard-wired to the alias "u"', () => {
    const qb = fakeQb();
    whereUnitIsBillable(qb, 'property_units');
    expect(qb.andWhere).toHaveBeenCalledWith('property_units.unit_status = :billableUnitStatus', expect.anything());
  });

  it('never parameterises on any status but active', () => {
    const qb = fakeQb();
    whereUnitIsBillable(qb, 'u');
    const [, params] = (qb.andWhere as jest.Mock).mock.calls[0];
    expect(params.billableUnitStatus).toBe('active');
  });
});
