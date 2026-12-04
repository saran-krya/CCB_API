import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { BasePaginationDto } from '../../../common/dto/base-pagination.dto';
import { SortableBy } from '../../../common/dto/sortable-by.decorator';
import { BillAdjustmentStatus, BillAdjustmentTrigger } from '../entities/bill-adjustment.entity';

export const BILL_ADJUSTMENT_REASON_MIN_LENGTH = 10;

export class PreviewBillAdjustmentQueryDto {
  @ApiProperty({ description: 'The issued bill to preview an adjustment of.' })
  @Type(() => Number)
  @IsInt()
  billId!: number;
}

export class CreateBillAdjustmentDto {
  @ApiProperty({ description: 'The issued bill to adjust. The bill itself is never changed.' })
  @Type(() => Number)
  @IsInt()
  billId!: number;

  @ApiProperty({ description: 'Why the adjustment is needed (which readings arrived late, what was wrong). Kept with the adjustment and in the audit trail.' })
  @IsString()
  @IsNotEmpty()
  @MinLength(BILL_ADJUSTMENT_REASON_MIN_LENGTH)
  @MaxLength(1000)
  reason!: string;

  @ApiPropertyOptional({ enum: Object.values(BillAdjustmentTrigger), default: 'late_reading' })
  @IsOptional()
  @IsIn(Object.values(BillAdjustmentTrigger))
  triggerType?: BillAdjustmentTrigger;

  @ApiPropertyOptional({ description: 'The readings that prompted it (ids).' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsInt({ each: true })
  triggerReadingIds?: number[];
}

export class ApproveBillAdjustmentDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class RejectBillAdjustmentDto {
  @ApiProperty({ description: 'Why the adjustment is not approved.' })
  @IsString()
  @IsNotEmpty()
  @MinLength(5)
  @MaxLength(500)
  notes!: string;
}

export class CancelBillAdjustmentDto {
  @ApiProperty({ description: 'Why the adjustment is withdrawn.' })
  @IsString()
  @IsNotEmpty()
  @MinLength(5)
  @MaxLength(500)
  reason!: string;
}

export const BILL_ADJUSTMENT_SORT_COLUMNS = ['createdAt', 'status', 'totalDelta'] as const;

export class BillAdjustmentQueryDto extends BasePaginationDto {
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() billId?: number;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() unitId?: number;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() propertyId?: number;

  @ApiPropertyOptional({ enum: Object.values(BillAdjustmentStatus) })
  @IsOptional()
  @Transform(({ value }) => (value === '' ? undefined : value))
  @IsIn(Object.values(BillAdjustmentStatus))
  status?: BillAdjustmentStatus;

  @ApiPropertyOptional({ enum: Object.values(BillAdjustmentTrigger) })
  @IsOptional()
  @Transform(({ value }) => (value === '' ? undefined : value))
  @IsIn(Object.values(BillAdjustmentTrigger))
  triggerType?: BillAdjustmentTrigger;

  @SortableBy(BILL_ADJUSTMENT_SORT_COLUMNS)
  override sortBy?: string;
}

export interface BillAdjustmentResponse {
  id: number;
  businessCode: string | null;
  billId: number;
  billReference: string | null;
  unitId: number;
  unitNumber: string | null;
  propertyId: number;
  propertyName: string | null;
  customerId: number;
  triggerType: BillAdjustmentTrigger;
  triggerReadingIds: number[];
  periodStart: string;
  periodEnd: string;
  originalConsumptionKwh: number;
  recalculatedConsumptionKwh: number;
  deltaConsumptionKwh: number;
  tariffRate: number;
  vatRate: number;
  taxable: boolean;
  subtotalDelta: number;
  vatDelta: number;
  totalDelta: number;
  direction: 'debit' | 'credit' | 'none';
  status: BillAdjustmentStatus;
  reason: string;
  calcNote: string | null;
  createdById: number | null;
  createdByName: string | null;
  createdAt: Date;
  submittedAt: Date | null;
  reviewedById: number | null;
  reviewedByName: string | null;
  reviewedAt: Date | null;
  reviewNotes: string | null;
}
