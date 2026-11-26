import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Matches, Min } from 'class-validator';
import { DASHBOARD_MONTH_PATTERN } from '../dashboard.constants';

/** The scope of a business dashboard figure: a billing month and/or one community. Both are optional; left out, a figure covers everything. */
export class DashboardQueryDto {
  @ApiPropertyOptional({ example: '2026-06', description: 'Month to scope the widget to, format YYYY-MM' })
  @IsOptional()
  @Matches(DASHBOARD_MONTH_PATTERN, { message: 'month must be in the format YYYY-MM' })
  month?: string;

  @ApiPropertyOptional({ example: 3, description: 'Limit the figures to one community (its id); left out, every community is counted' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  communityId?: number;
}
