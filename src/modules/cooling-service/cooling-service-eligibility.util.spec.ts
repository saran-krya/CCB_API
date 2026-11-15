import { ObjectLiteral, SelectQueryBuilder } from 'typeorm';
import { whereHasActiveCoolingServiceAgreement } from './cooling-service-eligibility.util';
import { CoolingServiceAgreementStatus } from './entities/cooling-service-agreement.entity';

/**
 * THE single definition of unit billing-eligibility, replacing three independently hand-written
 * `status: UnitStatus.ACTIVE` filters (`billing-readiness.service.ts` ×2, `billing-management.service.ts`
 * ×1). Tested directly and in isolation, not only indirectly through those services' own mocked specs
 * (which stub the whole query builder and so never actually exercise this function's own SQL/params).
 */
describe('whereHasActiveCoolingServiceAgreement', () => {
  function fakeQb() {
    return { andWhere: jest.fn().mockReturnThis() } as unknown as SelectQueryBuilder<ObjectLiteral>;
  }

  it('adds an EXISTS subquery against cooling_service_agreements, scoped to the given alias', () => {
    const qb = fakeQb();

    const result = whereHasActiveCoolingServiceAgreement(qb, 'u');

    expect(qb.andWhere).toHaveBeenCalledWith(
      expect.stringMatching(/EXISTS.*cooling_service_agreements.*csa\.unit_id = u\.id.*csa\.status = :csaActiveStatus/s),
      { csaActiveStatus: CoolingServiceAgreementStatus.ACTIVE },
    );
    expect(result).toBe(qb);
  });

  it('scopes the EXISTS subquery to whatever alias is given, not hardcoded to "u"', () => {
    const qb = fakeQb();

    whereHasActiveCoolingServiceAgreement(qb, 'property_units');

    expect(qb.andWhere).toHaveBeenCalledWith(expect.stringContaining('csa.unit_id = property_units.id'), expect.anything());
  });

  it('always parameterizes on CoolingServiceAgreementStatus.ACTIVE, never any other status', () => {
    const qb = fakeQb();

    whereHasActiveCoolingServiceAgreement(qb, 'u');

    const [, params] = (qb.andWhere as jest.Mock).mock.calls[0];
    expect(params.csaActiveStatus).toBe('active');
  });
});
