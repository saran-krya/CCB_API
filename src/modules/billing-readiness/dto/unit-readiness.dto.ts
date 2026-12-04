import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';
import { BasePaginationDto } from '../../../common/dto/base-pagination.dto';
import { SortableBy } from '../../../common/dto/sortable-by.decorator';
import { BillingReadinessItem } from '../billing-readiness.service';
import { ProblemReading, UnitMeterFacts, UnitReadinessStatus, UnitReason } from '../unit-readiness.rules';

export const UNIT_READINESS_STATUSES = ['ready', 'on_hold', 'not_ready', 'not_billable'] as const;
export const UNIT_READINESS_SORT_COLUMNS = ['unitNumber', 'status'] as const;

export class UnitReadinessQueryDto extends BasePaginationDto {
  @ApiPropertyOptional({ enum: UNIT_READINESS_STATUSES, description: 'Only units in this readiness status' })
  @IsOptional()
  @IsIn(UNIT_READINESS_STATUSES)
  status?: UnitReadinessStatus;

  @SortableBy(UNIT_READINESS_SORT_COLUMNS)
  override sortBy?: string;
}

export class UnitReadinessItemDto {
  @ApiProperty() unitId!: number;
  @ApiProperty() unitNumber!: string;
  @ApiPropertyOptional({ nullable: true }) floorNumber!: number | null;
  @ApiProperty() unitStatus!: string;
  @ApiProperty({ description: 'The unit\'s own status is active: the only definition of billable the property readiness uses.' }) billable!: boolean;
  @ApiProperty({ enum: UNIT_READINESS_STATUSES, description: 'The unit\'s share of the property judgement, by the same strict precedence (not ready > on hold > ready).' }) status!: UnitReadinessStatus;
  @ApiProperty({ description: 'Why — ordered: what stops the unit, what holds it, then advisories and facts that never change the status.' }) reasons!: UnitReason[];
  @ApiPropertyOptional({ nullable: true }) meter!: UnitMeterFacts | null;
  @ApiProperty() readings!: { total: number; accepted: number; pending: number; rejected: number };
  @ApiProperty({ description: 'Days of the period a reading was expected and has not arrived (never estimated); the first dates.' }) missingReadings!: { count: number; dates: string[] };
  @ApiProperty() tariffResolved!: boolean;
  @ApiProperty() hasCurrentCustomer!: boolean;
}

export class UnitReadinessResponseDto {
  @ApiProperty({ description: 'The property\'s own readiness, exactly as the properties list returns it (the status this page explains).' }) property!: BillingReadinessItem;
  @ApiPropertyOptional({ nullable: true }) period!: { start: string; end: string; closed: boolean } | null;
  @ApiProperty() summary!: {
    totalUnits: number;
    billableUnits: number;
    ready: number;
    onHold: number;
    notReady: number;
    notBillable: number;
    withAdvisories: number;
  };
  @ApiProperty({ type: [UnitReadinessItemDto] }) items!: UnitReadinessItemDto[];
  @ApiProperty() pagination!: { page: number; limit: number; total: number; totalPages: number };
  @ApiProperty({
    description:
      'Unresolved readings of the property in the period that no billable unit owns (a meter that is not registered, or not mapped to a unit that day, or a unit that is not billable). ' +
      'They count against the property\'s anomaly totals, so they are listed here to explain the property status completely.',
  })
  unattributed!: { count: number; critical: number; high: number; medium: number; low: number; readings: ProblemReading[] };
}
