import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Matches, MaxLength, Max, Min } from 'class-validator';
import { DEFAULT_PAGE, MIN_PAGE, DEFAULT_LIMIT, MIN_LIMIT, MAX_LIMIT } from '../constants/pagination.constants';
import { SORT_ORDER_VALUES, SORT_ORDER, SortOrder } from '../constants/sort.constants';
import { SearchTerm } from './search-term.decorator';

/** A sort field name is a plain identifier — letters, digits, underscore. No spaces, dots, quotes, brackets or operators can ride in on it. */
export const SORT_FIELD_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;
export const MAX_SORT_FIELD_LENGTH = 64;

export class BasePaginationDto {
  @ApiPropertyOptional({ default: DEFAULT_PAGE, minimum: MIN_PAGE })
  @Type(() => Number)
  @IsInt()
  @Min(MIN_PAGE)
  @IsOptional()
  page = DEFAULT_PAGE;

  @ApiPropertyOptional({ default: DEFAULT_LIMIT, minimum: MIN_LIMIT, maximum: MAX_LIMIT })
  @Type(() => Number)
  @IsInt()
  @Min(MIN_LIMIT)
  @Max(MAX_LIMIT)
  @IsOptional()
  limit = DEFAULT_LIMIT;

  @SearchTerm('Global search keyword. Every word must match somewhere in the row; `%` and `_` are searched literally.')
  search?: string;

  /**
   * Field to sort by. Each list narrows this to the fields it really sorts on with `@SortableBy(...)` on its own `sortBy` — the services order only
   * through an allowlist (utils/sort.util.ts), never by pasting this text into SQL. Even where a list forgot to narrow it, only a plain identifier
   * gets through, so no SQL syntax can ride in on it.
   */
  @ApiPropertyOptional({ example: 'createdAt', description: 'Field to sort by' })
  @IsOptional()
  @IsString()
  @MaxLength(MAX_SORT_FIELD_LENGTH)
  @Matches(SORT_FIELD_PATTERN, { message: 'sortBy must be a plain field name' })
  sortBy?: string;

  @ApiPropertyOptional({ enum: SORT_ORDER_VALUES, default: SORT_ORDER.DESC })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.toUpperCase() : value))
  @IsIn(SORT_ORDER_VALUES)
  sortOrder?: SortOrder = SORT_ORDER.DESC;
}
