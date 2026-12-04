import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { SearchTerm } from '../../../common/dto/search-term.decorator';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export class GapQueryDto {
  @ApiPropertyOptional({ default: 1 }) @Type(() => Number) @IsInt() @Min(1) @IsOptional() page = 1;
  @ApiPropertyOptional({ default: 25 }) @Type(() => Number) @IsInt() @Min(1) @Max(100) @IsOptional() limit = 25;
  @SearchTerm() search?: string;

  @ApiPropertyOptional({ enum: ['open', 'resolved', 'waived', 'all'], default: 'open' })
  @IsOptional()
  @Transform(({ value }) => (value === '' ? undefined : value))
  @IsIn(['open', 'resolved', 'waived', 'all'])
  status?: 'open' | 'resolved' | 'waived' | 'all';

  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() sourceId?: number;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() propertyId?: number;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() subMeterId?: number;
  @ApiPropertyOptional({ example: '2026-11-01' }) @IsOptional() @Matches(ISO_DATE, { message: 'from must be a date written YYYY-MM-DD' }) from?: string;
  @ApiPropertyOptional({ example: '2026-11-30' }) @IsOptional() @Matches(ISO_DATE, { message: 'to must be a date written YYYY-MM-DD' }) to?: string;
}

export class ScanGapsDto {
  @ApiProperty({ description: 'The reading source to scan now.' })
  @Type(() => Number)
  @IsInt()
  sourceId!: number;

  @ApiPropertyOptional({ example: '2026-11-01', description: 'Judge these days instead of "what has ended since the last scan" (inclusive).' })
  @IsOptional()
  @Matches(ISO_DATE, { message: 'from must be a date written YYYY-MM-DD' })
  from?: string;

  @ApiPropertyOptional({ example: '2026-11-07' })
  @IsOptional()
  @Matches(ISO_DATE, { message: 'to must be a date written YYYY-MM-DD' })
  to?: string;
}

export class WaiveGapsDto {
  @ApiProperty({ description: 'The gaps to waive (up to 500).' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @IsInt({ each: true })
  ids!: number[];

  @ApiProperty({ description: 'Why no reading will come for these days (at least 10 characters). Kept with every day waived.' })
  @IsString()
  @MaxLength(500)
  reason!: string;
}
