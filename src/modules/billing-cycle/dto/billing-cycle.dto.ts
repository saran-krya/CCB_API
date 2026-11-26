import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';
import { BasePaginationDto } from '../../../common/dto/base-pagination.dto';
import { SearchTerm } from '../../../common/dto/search-term.decorator';
import { SortableBy } from '../../../common/dto/sortable-by.decorator';
import { aliasColumns } from '../../../common/utils/sort.util';
import { BillingCycleStatus } from '../entities/billing-cycle-version.entity';
import { DEFAULT_LIMIT, MIN_LIMIT } from '../../../common/constants/pagination.constants';
import { MAX_DAY_OF_MONTH, MAX_OFFSET_DAYS } from '../billing-cycle.constants';

/**
 * The fields the Billing Cycles list (and the approval queue built on it) can be sorted by (`sortBy`) → the column each sorts on. The list's query contract:
 * anything else is a 400. Besides the version's own columns these are the two tables' own column ids: `billCycleId` is the version id (that is what the
 * displayed id is made of), `cycleStatus` / `readingStart` / `readingWindow` are the status and reading-start columns, and the joined `communityName` /
 * `propertyName` / `submittedBy` / `approvedBy` sort on the joined row.
 */
export const BILLING_CYCLE_SORT_COLUMNS = {
  ...aliasColumns('bc', ['createdAt', 'updatedAt', 'status', 'frequency', 'readingStartDay', 'readingEndDay', 'effectiveFrom', 'submittedOn', 'approvalDate', 'rejectionNotes']),
  billCycleId: 'bc.id',
  cycleStatus: 'bc.status',
  readingStart: 'bc.readingStartDay',
  readingWindow: 'bc.readingStartDay',
  changeReason: 'bc.lastChangeReason',
  communityName: 'community.name',
  propertyName: 'property.name',
  submittedBy: 'submittedBy.firstName',
  approvedBy: 'approvedBy.firstName',
} as const;
/** What the Billing Cycles `search` looks in — every word must match one of these. */
export const BILLING_CYCLE_SEARCH_COLUMNS = ['community.name', 'property.property_name', 'property.property_code', 'master.businessCode'] as const;

export class CreateBillingCycleDto {
  @ApiProperty()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  propertyId!: number;

  @ApiProperty()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  communityId!: number;

  @ApiProperty({ description: 'Billing frequency code from LOV (e.g. monthly, quarterly, annually)' })
  @IsString()
  frequency!: string;

  @ApiProperty({ minimum: 1, maximum: MAX_DAY_OF_MONTH })
  @IsInt()
  @Min(1)
  @Max(MAX_DAY_OF_MONTH)
  @Type(() => Number)
  readingStartDay!: number;

  @ApiProperty({ minimum: 1, maximum: MAX_DAY_OF_MONTH })
  @IsInt()
  @Min(1)
  @Max(MAX_DAY_OF_MONTH)
  @Type(() => Number)
  readingEndDay!: number;

  @ApiProperty({ minimum: 0, maximum: MAX_OFFSET_DAYS })
  @IsInt()
  @Min(0)
  @Max(MAX_OFFSET_DAYS)
  @Type(() => Number)
  billGenerationDays!: number;

  @ApiProperty({ minimum: 0, maximum: MAX_OFFSET_DAYS })
  @IsInt()
  @Min(0)
  @Max(MAX_OFFSET_DAYS)
  @Type(() => Number)
  billIssueDays!: number;

  @ApiProperty({ minimum: 1, maximum: MAX_OFFSET_DAYS })
  @IsInt()
  @Min(1)
  @Max(MAX_OFFSET_DAYS)
  @Type(() => Number)
  billDueDays!: number;

  @ApiPropertyOptional({ enum: BillingCycleStatus })
  @IsOptional()
  @IsEnum(BillingCycleStatus)
  status?: BillingCycleStatus;
}

export class NewVersionBillingCycleDto {
  @ApiProperty({ minimum: 1, maximum: MAX_DAY_OF_MONTH })
  @IsInt()
  @Min(1)
  @Max(MAX_DAY_OF_MONTH)
  @Type(() => Number)
  readingStartDay!: number;

  @ApiProperty({ minimum: 1, maximum: MAX_DAY_OF_MONTH })
  @IsInt()
  @Min(1)
  @Max(MAX_DAY_OF_MONTH)
  @Type(() => Number)
  readingEndDay!: number;

  @ApiProperty({ description: 'Date this version takes over as the governing cycle — must be in the future' })
  @IsDateString()
  effectiveFrom!: string;

  @ApiProperty({ description: 'Change reason code from LOV category BILLING_CYCLE_CHANGE_REASON' })
  @IsString()
  @IsNotEmpty()
  reasonCode!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  notes?: string;
}

export class RejectBillingCycleDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  notes!: string;
}

export class DeprecateBillingCycleDto {
  @ApiProperty({ description: 'Deprecation reason code from LOV category BILLING_CYCLE_DEPRECATION_REASON' })
  @IsString()
  @IsNotEmpty()
  reasonCode!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  notes?: string;

  @ApiPropertyOptional({ description: 'Date the deprecation takes effect — defaults to today if omitted. Cannot be in the past.' })
  @IsOptional()
  @IsDateString()
  effectiveDeprecationDate?: string;

  @ApiProperty({ description: 'Confirms the user understands billing will stop for this property' })
  @IsBoolean()
  acknowledged!: boolean;
}

export class BillingCycleQueryDto extends BasePaginationDto {
  @SortableBy(BILLING_CYCLE_SORT_COLUMNS)
  override sortBy?: string;

  @ApiPropertyOptional({ default: DEFAULT_LIMIT, minimum: MIN_LIMIT, maximum: 1000 })
  @IsOptional()
  @IsInt()
  @Min(MIN_LIMIT)
  @Max(1000)
  @Type(() => Number)
  override limit = DEFAULT_LIMIT;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  communityId?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  propertyId?: number;

  @SearchTerm('Property name filter — every word must appear in the property name.')
  property?: string;

  @ApiPropertyOptional({ description: 'Billing frequency code from LOV' })
  @IsOptional()
  @IsString()
  frequency?: string;

  @ApiPropertyOptional({ enum: BillingCycleStatus })
  @IsOptional()
  @IsEnum(BillingCycleStatus)
  status?: BillingCycleStatus;

  @ApiPropertyOptional({ minimum: 1, maximum: MAX_DAY_OF_MONTH })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_DAY_OF_MONTH)
  @Type(() => Number)
  readingStartDay?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: MAX_DAY_OF_MONTH })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_DAY_OF_MONTH)
  @Type(() => Number)
  readingEndDay?: number;
}
