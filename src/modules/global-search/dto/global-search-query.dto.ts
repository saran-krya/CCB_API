import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, Min, MinLength } from 'class-validator';
import { MAX_SEARCH_TERM_LENGTH } from '../../../common/utils/search-text.util';

export class GlobalSearchQueryDto {
  @ApiPropertyOptional({ description: 'Search text, matched against each module\'s own identifying fields. Every word must match; a text over 100 characters returns no results.' })
  @IsString()
  @MinLength(1)
  // trimmed and single-spaced like every search box's text (cleanSearchInput); a blank one stays '' so MinLength rejects it
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value))
  q!: string;

  @ApiPropertyOptional({ description: 'Maximum results PER module/entity type, not a total cap.', default: 10 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(25)
  limit?: number = 10;
}

// Re-exported so DTO consumers never need to import the raw util constant directly for display/error text.
export { MAX_SEARCH_TERM_LENGTH };
