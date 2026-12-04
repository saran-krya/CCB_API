import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';
import { SearchTerm } from '../../../common/dto/search-term.decorator';
import { IntegrationAlertSeverity, IntegrationAlertType } from '../entities/integration-alert.entity';
import { ExceptionCategory } from '../entities/integration-exception.entity';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const blankToUndefined = ({ value }: { value: unknown }) => (value === '' ? undefined : value);

/** Paging shared by every list. */
export class PageQueryDto {
  @ApiPropertyOptional({ default: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  page = 1;

  @ApiPropertyOptional({ default: 25 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  @IsOptional()
  limit = 25;
}

export const ALERT_STATUS_FILTERS = ['active', 'open', 'acknowledged', 'resolved', 'all'] as const;
export type AlertStatusFilter = (typeof ALERT_STATUS_FILTERS)[number];

export class AlertQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ enum: ALERT_STATUS_FILTERS, default: 'active', description: '`active` = open + acknowledged.' })
  @IsOptional()
  @Transform(blankToUndefined)
  @IsIn(ALERT_STATUS_FILTERS as unknown as string[])
  status?: AlertStatusFilter;

  @ApiPropertyOptional({ enum: IntegrationAlertSeverity })
  @IsOptional()
  @Transform(blankToUndefined)
  @IsIn(Object.values(IntegrationAlertSeverity))
  severity?: IntegrationAlertSeverity;

  @ApiPropertyOptional({ enum: IntegrationAlertType })
  @IsOptional()
  @Transform(blankToUndefined)
  @IsIn(Object.values(IntegrationAlertType))
  type?: IntegrationAlertType;

  @ApiPropertyOptional({ description: 'The reading source or integration source the alert is about.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  sourceId?: number;

  @SearchTerm()
  search?: string;
}

export class AcknowledgeAlertDto {
  @ApiPropertyOptional({ description: 'What you are doing about it (kept with the alert and in the audit trail).' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class ResolveAlertDto {
  @ApiProperty({ description: 'How it was resolved (at least 5 characters). If the condition still holds the next check opens a new alert — acknowledge a live problem instead.' })
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  note!: string;
}

export const EXCEPTION_STATUS_FILTERS = ['active', 'open', 'in_progress', 'resolved', 'dismissed', 'all'] as const;
export type ExceptionStatusFilter = (typeof EXCEPTION_STATUS_FILTERS)[number];

export class ExceptionQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ enum: Object.values(ExceptionCategory) })
  @IsOptional()
  @Transform(blankToUndefined)
  @IsIn(Object.values(ExceptionCategory))
  category?: ExceptionCategory;

  @ApiPropertyOptional({ enum: EXCEPTION_STATUS_FILTERS, default: 'active', description: '`active` = open + in progress.' })
  @IsOptional()
  @Transform(blankToUndefined)
  @IsIn(EXCEPTION_STATUS_FILTERS as unknown as string[])
  status?: ExceptionStatusFilter;

  @ApiPropertyOptional({ enum: ['critical', 'high', 'medium', 'low'] })
  @IsOptional()
  @Transform(blankToUndefined)
  @IsIn(['critical', 'high', 'medium', 'low'])
  severity?: 'critical' | 'high' | 'medium' | 'low';

  @ApiPropertyOptional({ description: 'The reading source or integration source it came from.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  sourceId?: number;

  @ApiPropertyOptional({ description: '`me`, `unassigned`, or a user id.' })
  @IsOptional()
  @Transform(blankToUndefined)
  @Matches(/^(me|unassigned|\d+)$/, { message: 'assignee must be me, unassigned or a user id' })
  assignee?: string;

  @SearchTerm()
  search?: string;

  @ApiPropertyOptional({ example: '2026-11-01', description: 'The date the exception is about, from (inclusive).' })
  @IsOptional()
  @Matches(ISO_DATE, { message: 'from must be a date written YYYY-MM-DD' })
  from?: string;

  @ApiPropertyOptional({ example: '2026-11-30', description: 'The date the exception is about, to (inclusive).' })
  @IsOptional()
  @Matches(ISO_DATE, { message: 'to must be a date written YYYY-MM-DD' })
  to?: string;
}

export class AssignExceptionDto {
  @ApiProperty({ nullable: true, description: 'The user who takes it; null hands it back to the queue.' })
  @ValidateIf((o: AssignExceptionDto) => o.assigneeId !== null)
  @Type(() => Number)
  @IsInt()
  assigneeId!: number | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class DismissExceptionDto {
  @ApiProperty({ description: 'Why this is a known and accepted situation (at least 10 characters): kept with the exception and in the audit trail.' })
  @IsString()
  @MinLength(10)
  @MaxLength(500)
  reason!: string;
}

export class ReopenExceptionDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class RetryExceptionDto {
  @ApiProperty({ description: 'Why it is being run again — what was corrected (at least 5 characters; 10 for a reprocess): kept in the audit trail.' })
  @IsString()
  @MinLength(5)
  @MaxLength(255)
  reason!: string;

  @ApiPropertyOptional({ description: 'A reading: compute what would happen and write nothing.' })
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;
}

export class BatchQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ enum: ['received', 'processed', 'partial', 'failed'] })
  @IsOptional()
  @Transform(blankToUndefined)
  @IsIn(['received', 'processed', 'partial', 'failed'])
  status?: 'received' | 'processed' | 'partial' | 'failed';

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  sourceId?: number;

  @ApiPropertyOptional({ example: '2026-11-01' })
  @IsOptional()
  @Matches(ISO_DATE, { message: 'from must be a date written YYYY-MM-DD' })
  from?: string;

  @ApiPropertyOptional({ example: '2026-11-30' })
  @IsOptional()
  @Matches(ISO_DATE, { message: 'to must be a date written YYYY-MM-DD' })
  to?: string;

  @SearchTerm()
  search?: string;
}
