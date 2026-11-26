import { ObjectLiteral, SelectQueryBuilder } from 'typeorm';
import { UnitStatus } from './entities/unit.entity';

/**
 * THE single definition of "is this unit billable": its own status is ACTIVE (the status the master-data sync owns). Billing readiness,
 * the unit readiness view and bill generation all filter through this one function, so they can never disagree about which units a
 * bill run covers. A plain function, not a service — callers pass their own query builder and the alias they gave the `units` table.
 */
export function whereUnitIsBillable<T extends ObjectLiteral>(qb: SelectQueryBuilder<T>, unitAlias: string): SelectQueryBuilder<T> {
  return qb.andWhere(`${unitAlias}.unit_status = :billableUnitStatus`, { billableUnitStatus: UnitStatus.ACTIVE });
}
