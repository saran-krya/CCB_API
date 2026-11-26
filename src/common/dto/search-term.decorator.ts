import { applyDecorators } from '@nestjs/common';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { cleanSearchInput, MAX_SEARCH_TERM_LENGTH } from '../utils/search-text.util';

/**
 * The one declaration of a list's free-text `search` query parameter, so every list takes it the same way:
 *  - surrounding space is cut off and runs of whitespace inside it collapse to one (`"  Marina   Community "` → `"Marina Community"`);
 *  - an empty or blank value is no search at all (the property is left `undefined`), never an empty string;
 *  - at most MAX_SEARCH_TERM_LENGTH characters, otherwise a 400 — a longer text cannot be a meaningful search and only costs database time;
 *  - a repeated parameter (`?search=a&search=b`) is a 400, not a silently joined string.
 *
 * The service then hands the value to `applySearch` (common/utils/search-text.util.ts), which requires every word and escapes `%` and `_`.
 */
export function SearchTerm(description = 'Free-text search. Every word must match somewhere in the row; `%` and `_` are searched literally.') {
  return applyDecorators(
    ApiPropertyOptional({ description, maxLength: MAX_SEARCH_TERM_LENGTH, example: 'Marina Community' }),
    IsOptional(),
    Transform(({ value }: { value: unknown }) => cleanSearchInput(value)),
    IsString(),
    MaxLength(MAX_SEARCH_TERM_LENGTH),
  );
}
