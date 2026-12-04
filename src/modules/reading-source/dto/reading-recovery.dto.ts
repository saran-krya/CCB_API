import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { SearchTerm } from '../../../common/dto/search-term.decorator';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** What a reprocess looks at: `orphans` — stored without a meter; `unlinked_unit` — linked to a meter that measured no unit that day; `unlinked` — either; `findings` — any pending reading with a finding (a plain re-check). */
export const REPROCESS_SCOPES = ['orphans', 'unlinked_unit', 'unlinked', 'findings'] as const;
export type ReprocessScope = (typeof REPROCESS_SCOPES)[number];

/** The most readings one request examines. */
export const REPROCESS_MAX_LIMIT = 5000;
export const REPROCESS_REASON_MIN_LENGTH = 10;

export class ReprocessReadingsDto {
  @ApiPropertyOptional({ description: 'Individual readings (up to 2000). Without it the criteria below select the readings.' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(2000)
  @IsInt({ each: true })
  readingIds?: number[];

  @ApiPropertyOptional({ enum: REPROCESS_SCOPES, default: 'orphans' })
  @IsOptional()
  @IsIn(REPROCESS_SCOPES as unknown as string[])
  scope?: ReprocessScope;

  @ApiPropertyOptional({ description: 'Only readings that came from this reading source.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  sourceId?: number;

  @ApiPropertyOptional({ description: 'Only readings linked to this sub meter.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  subMeterId?: number;

  @ApiPropertyOptional({ description: 'Only readings stored under this meter identifier (as received).' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  meterId?: string;

  @ApiPropertyOptional({ example: '2026-11-01', description: 'First reading date (inclusive).' })
  @IsOptional()
  @Matches(ISO_DATE, { message: 'from must be a date written YYYY-MM-DD' })
  from?: string;

  @ApiPropertyOptional({ example: '2026-11-30', description: 'Last reading date (inclusive).' })
  @IsOptional()
  @Matches(ISO_DATE, { message: 'to must be a date written YYYY-MM-DD' })
  to?: string;

  @ApiPropertyOptional({ default: 1000, description: `At most this many readings are examined (up to ${REPROCESS_MAX_LIMIT}); \`truncated\` says when there were more.` })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(REPROCESS_MAX_LIMIT)
  limit?: number;

  @ApiPropertyOptional({ description: 'true: compute exactly what would happen and write NOTHING (the same work, rolled back).' })
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;

  @ApiPropertyOptional({ description: 'Why (at least 10 characters; required unless dryRun): kept in the audit trail of every reading it changes.' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  reason?: string;
}

export class OrphanQueryDto {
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

  @SearchTerm()
  search?: string;

  @ApiPropertyOptional({ enum: ['unknown_meter', 'replaced_device', 'no_unit_on_date', 'outside_scope'], description: 'Why the reading is unlinked.' })
  @IsOptional()
  @Transform(({ value }) => (value === '' ? undefined : value))
  @IsIn(['unknown_meter', 'replaced_device', 'no_unit_on_date', 'outside_scope'])
  reason?: 'unknown_meter' | 'replaced_device' | 'no_unit_on_date' | 'outside_scope';

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  sourceId?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Matches(ISO_DATE, { message: 'from must be a date written YYYY-MM-DD' })
  from?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Matches(ISO_DATE, { message: 'to must be a date written YYYY-MM-DD' })
  to?: string;
}

export class RetryBatchDto {
  @ApiProperty({ description: 'Why the batch is being run again (kept in the audit trail).' })
  @IsString()
  @MinLength(5)
  @MaxLength(255)
  reason!: string;
}
