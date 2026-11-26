import { SelectQueryBuilder } from 'typeorm';
import { ObjectLiteral } from 'typeorm';
import { BasePaginationDto } from '../dto/base-pagination.dto';
import { PaginatedResult } from '../interfaces/paginated-result.interface';

export async function paginate<T extends ObjectLiteral>(
  query: SelectQueryBuilder<T>,
  pagination: BasePaginationDto,
): Promise<PaginatedResult<T>> {
  const page = pagination.page;
  const limit = pagination.limit;

  const [items, total] = await query
    .skip((page - 1) * limit)
    .take(limit)
    .getManyAndCount();

  return {
    items,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
}

/**
 * One page of rows that are already searched and sorted in memory — for the small lists the database does not hold as rows
 * (a user's or role's permissions, a policy's statements: a handful to a few dozen entries assembled from several sources). The
 * response has the same `pagination` shape as `paginate`, except that a page past the end is brought back to the last page
 * (and there is always at least one page), so a list that shrank under the viewer never shows an empty page 4 of 3.
 */
export function paginateArray<T>(rows: readonly T[], pagination: { page: number; limit: number }): PaginatedResult<T> {
  const { page, limit } = pagination;
  const totalPages = Math.max(1, Math.ceil(rows.length / limit));
  const current = Math.min(Math.max(page, 1), totalPages);
  return {
    items: rows.slice((current - 1) * limit, current * limit),
    pagination: { page: current, limit, total: rows.length, totalPages },
  };
}
