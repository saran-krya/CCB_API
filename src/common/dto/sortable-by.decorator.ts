import { applyDecorators } from '@nestjs/common';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional } from 'class-validator';
import type { SortColumns } from '../utils/sort.util';

/**
 * Restricts a list endpoint's `sortBy` to the fields that endpoint can really sort on — the keys of its sort allowlist (see sort.util.ts).
 *
 * `BasePaginationDto.sortBy` is a free string, and a list service that pasted it into its ORDER BY clause handed any signed-in user who
 * may view the list an injection point: TypeORM passes whatever it cannot map to a column through as raw SQL. With this decorator an unknown
 * value is a plain 400 from the validation pipe, before any query is built; the service's own `applySort` is the second layer behind it.
 *
 * Takes the allowlist itself (its keys are the allowed values, so the DTO and the query cannot drift apart) or a plain list of names.
 * `options.default` is only what Swagger documents as the sort used when none is chosen; the service owns the real default.
 */
export function SortableBy(columns: SortColumns | readonly string[], options: { default?: string } = {}) {
  const names: readonly string[] = Array.isArray(columns) ? columns : Object.keys(columns);
  return applyDecorators(
    ApiPropertyOptional({ enum: names, example: names[0], default: options.default, description: `Field to sort by (one of: ${names.join(', ')})` }),
    IsOptional(),
    // A blank `sortBy=` is "no sort chosen", not an invalid field.
    Transform(({ value }: { value: unknown }) => (typeof value === 'string' && value.trim() === '' ? undefined : value)),
    IsIn(names),
  );
}
