import { ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsEnum, IsInt, IsOptional, IsString } from 'class-validator';
import { BasePaginationDto } from '../../../common/dto/base-pagination.dto';
import { SortableBy } from '../../../common/dto/sortable-by.decorator';
import { aliasColumns } from '../../../common/utils/sort.util';
import { BillStatus } from '../entities/bill.entity';

/**
 * The fields the Bills list can be sorted by (`sortBy`) → the column each sorts on. The list's query contract: anything else is a 400. The three joined
 * ones (`propertyName`, `unitNumber`, `billRunBusinessCode`) are the Invoices table's own column ids, so clicking those headers sorts instead of failing.
 */
export const BILL_SORT_COLUMNS = {
  ...aliasColumns('b', ['generatedAt', 'businessCode', 'billingPeriodStart', 'billingPeriodEnd', 'billIssueDate', 'billDueDate', 'totalDue', 'subtotal', 'vatAmount', 'consumptionKwh', 'status', 'issuedAt']),
  propertyName: 'property.name',
  unitNumber: 'unit.unitNumber',
  billRunBusinessCode: 'billRun.businessCode',
} as const;
/** What the Bills `search` looks in — every word must match one of these. */
export const BILL_SEARCH_COLUMNS = ['b.businessCode', 'property.name', 'unit.unitNumber'] as const;

export class BillQueryDto extends BasePaginationDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  billRunId?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  propertyId?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  unitId?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  customerId?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  communityId?: number;

  @ApiPropertyOptional({ enum: BillStatus })
  @IsOptional()
  @IsEnum(BillStatus)
  status?: BillStatus;

  @ApiPropertyOptional({ description: 'Billing period end date (YYYY-MM-DD)' })
  @IsOptional()
  @IsString()
  cycleEndDate?: string;

  @SortableBy(BILL_SORT_COLUMNS)
  override sortBy?: string;
}

/**
 * The query of a customer's OWN invoice list: the staff bill query without `customerId` (the service always forces that to the signed-in customer).
 * A real class on purpose — the controller used to type this parameter as `Omit<BillQueryDto, 'customerId'>`, a type alias that leaves no runtime type,
 * so the ValidationPipe skipped it and a portal user's `sortBy` / `limit` reached the query unchecked.
 */
export class MyInvoicesQueryDto extends OmitType(BillQueryDto, ['customerId'] as const) {}

export class CancelBillDto {
  @ApiPropertyOptional({ description: 'Required — reason for cancellation' })
  @IsString()
  reason!: string;
}
