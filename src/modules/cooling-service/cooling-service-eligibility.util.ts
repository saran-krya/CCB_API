import { ObjectLiteral, SelectQueryBuilder } from 'typeorm';
import { CoolingServiceAgreementStatus } from './entities/cooling-service-agreement.entity';

/**
 * THE single definition of "is this unit eligible for billing" (replacing the three independently
 * hand-written `status: UnitStatus.ACTIVE` filters this phase removes from `billing-readiness.service.ts`
 * (×2) and `billing-management.service.ts` (×1)). A plain function, not a service -- no DI needed, consistent
 * with this codebase's existing idiom of raw SQL fragments inside `createQueryBuilder(...).where(...)`
 * already used throughout `billing-readiness.service.ts`. Callers pass their own query builder and the
 * alias they've given the `units` table; neither billing-readiness nor billing-management needs a new
 * module dependency or repository injection to use this.
 */
export function whereHasActiveCoolingServiceAgreement<T extends ObjectLiteral>(
  qb: SelectQueryBuilder<T>,
  unitAlias: string,
): SelectQueryBuilder<T> {
  return qb.andWhere(
    `EXISTS (SELECT 1 FROM cooling_service_agreements csa WHERE csa.unit_id = ${unitAlias}.id AND csa.status = :csaActiveStatus)`,
    { csaActiveStatus: CoolingServiceAgreementStatus.ACTIVE },
  );
}
